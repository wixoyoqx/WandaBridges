import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import {
  SKILL_FILENAME,
  SKILL_NAME_PATTERN,
  SkillProposalService,
  enumerateSkillSupportingFiles,
  expandPath,
  isValidSkillSupportingPath,
  listBotSkills,
  ndjsonFrames,
  readBotSkill,
  readBotSkillSource,
  readSupportingFile,
  readWandaVersion,
  scanSkillRegressionWarnings,
  scanSkillScriptWarnings,
  writeSerial,
} from "./wanda-core.js";

export const MAX_MCP_FRAME_BYTES = 1024 * 1024;
const MAX_MCP_ID_BYTES = 4096;
export const MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const SKILL_LIST_TOOL = {
  name: "skill_list",
  description:
    "List installed skills under the Bot workspace (.agents/skills/) plus any configured shared/knowledge skills, including descriptions and supporting files.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const SKILL_READ_TOOL = {
  name: "skill_read",
  description:
    "Read a skill's SKILL.md (or an optional supporting file under scripts/ or references/) directly from disk so newly created/updated skills can be used immediately without restarting the session.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["name"],
    properties: {
      name: { type: "string", description: "Lowercase hyphenated skill name." },
      file: { type: "string", description: "Optional relative supporting file path (scripts/... or references/...)." },
    },
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const SKILL_SEARCH_TOOL = {
  name: "skill_search",
  description:
    "Case-insensitive multi-term search across installed skill names, descriptions, and SKILL.md contents. Returns ranked matches with short excerpts.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["query"],
    properties: {
      query: { type: "string", minLength: 1, maxLength: 256 },
      limit: { type: "integer", minimum: 1, maximum: 20, default: 8 },
    },
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const SKILL_PROPOSE_TOOL = {
  name: "skill_propose",
  description:
    "Create a pending skill proposal (create, update, or delete) in Wanda's protected proposal store. Never writes to SKILL.md directly or self-approves. On success, include the returned directive line [[skill-proposal: <id>]] outside code fences in your final reply so Feishu displays an interactive approval card.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["name", "action", "rationale"],
    properties: {
      name: { type: "string", description: "Lowercase hyphenated skill name." },
      action: { type: "string", enum: ["create", "update", "delete"] },
      rationale: { type: "string", minLength: 1, maxLength: 1000, description: "Concise reason for this change." },
      content: { type: "string", description: "Full SKILL.md content with matching name and description YAML frontmatter (required for create; optional for update; omitted for delete)." },
      files: {
        type: "array",
        maxItems: 8,
        description: "Optional supporting file changes under scripts/ or references/.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["path", "action"],
          properties: {
            path: { type: "string" },
            action: { type: "string", enum: ["create", "update", "delete"] },
            content: { type: "string" },
            executable: { type: "boolean" },
          },
        },
      },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

const SKILL_PROPOSALS_TOOL = {
  name: "skill_proposals",
  description: "List pending skill proposals awaiting user approval.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const SKILL_HISTORY_TOOL = {
  name: "skill_history",
  description: "List recent applied or rolled-back skill changes from Wanda's skill history ledger.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      name: { type: "string", description: "Optional lowercase hyphenated skill name filter." },
      limit: { type: "integer", minimum: 1, maximum: 50, default: 15 },
    },
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const ALL_TOOLS = [
  SKILL_LIST_TOOL,
  SKILL_READ_TOOL,
  SKILL_SEARCH_TOOL,
  SKILL_PROPOSE_TOOL,
  SKILL_PROPOSALS_TOOL,
  SKILL_HISTORY_TOOL,
];

const TOOL_NAMES = new Set(ALL_TOOLS.map((t) => t.name));

function isObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function validId(v) {
  if (typeof v === "string") {
    return Buffer.byteLength(JSON.stringify(v)) <= MAX_MCP_ID_BYTES;
  }
  return typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER;
}

export function collectProposalWarnings(proposal) {
  const warnings = [];
  const beforeFiles = proposal?.before?.files ?? {};
  const afterFiles = proposal?.after?.files ?? {};
  for (const [path, afterVal] of Object.entries(afterFiles)) {
    if (!afterVal) continue;
    if (path.startsWith("scripts/")) {
      for (const code of scanSkillScriptWarnings(afterVal.content)) {
        warnings.push(`${path}:${code}`);
      }
    } else if (path === SKILL_FILENAME && beforeFiles[SKILL_FILENAME]?.content) {
      for (const code of scanSkillRegressionWarnings(beforeFiles[SKILL_FILENAME].content, afterVal.content)) {
        warnings.push(`${path}:${code}`);
      }
    }
  }
  return warnings;
}

function buildExcerpt(text, terms) {
  const clean = String(text ?? "").replace(/^---\n[\s\S]*?\n---(?:\n|$)/, "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const lower = clean.toLowerCase();
  let firstIdx = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (firstIdx === -1 || idx < firstIdx)) firstIdx = idx;
  }
  if (firstIdx < 0) return clean.slice(0, 180);
  const start = Math.max(0, firstIdx - 60);
  const snippet = clean.slice(start, start + 220);
  return `${start > 0 ? "…" : ""}${snippet}${start + 220 < clean.length ? "…" : ""}`;
}

export class SkillCuratorMcpSession {
  constructor(options) {
    this.options = options;
    this.service = options.service ?? new SkillProposalService(options);
    this.initialized = false;
    this.ready = false;
  }

  listSkills() {
    const listing = listBotSkills(this.options);
    const skills = listing.skills.map((s) => {
      let supportingFiles = [];
      if (s.source === "bot" && !s.skipped) {
        try {
          supportingFiles = enumerateSkillSupportingFiles(this.options, s.name).map((f) => ({
            path: f.path,
            executable: f.executable,
          }));
        } catch {
          supportingFiles = [];
        }
      }
      return {
        name: s.name,
        source: s.source,
        description: s.description,
        bytes: s.bytes,
        supportingFiles,
        ...(s.invalidFrontmatter ? { invalidFrontmatter: true } : {}),
        ...(s.skipped ? { skipped: true } : {}),
      };
    });
    return { kind: "ok", skills, truncatedList: listing.truncatedList };
  }

  readSkill(args) {
    if (!isObject(args) || typeof args.name !== "string") {
      return { kind: "error", error: "invalid_input", message: "skill_read requires a string name." };
    }
    const name = args.name.trim();
    if (!SKILL_NAME_PATTERN.test(name)) {
      return { kind: "error", error: "invalid_name", message: "Skill name must be lowercase hyphenated." };
    }
    if (args.file !== undefined) {
      if (typeof args.file !== "string" || !isValidSkillSupportingPath(args.file)) {
        return {
          kind: "error",
          error: "invalid_file",
          message: "file must be a valid relative path under scripts/ or references/.",
        };
      }
      try {
        const res = readSupportingFile(this.options, name, args.file);
        if (!res) return { kind: "error", error: "missing", message: `Supporting file not found: ${args.file}` };
        return {
          kind: "ok",
          name,
          file: res.path,
          executable: res.executable,
          content: res.text,
        };
      } catch {
        return { kind: "error", error: "unavailable", message: `Cannot read supporting file: ${args.file}` };
      }
    }
    const res = readBotSkill(this.options, name);
    if (res.kind !== "ok") {
      return { kind: "error", error: res.kind, message: `Skill "${name}" unavailable (${res.kind}).` };
    }
    let supportingFiles = [];
    if (res.source === "bot") {
      try {
        supportingFiles = enumerateSkillSupportingFiles(this.options, name).map((f) => ({
          path: f.path,
          executable: f.executable,
        }));
      } catch {
        supportingFiles = [];
      }
    }
    return {
      kind: "ok",
      name: res.name,
      source: res.source,
      filePath: res.filePath,
      supportingFiles,
      content: res.text,
      truncated: !!res.truncated,
    };
  }

  searchSkills(args) {
    if (!isObject(args) || typeof args.query !== "string" || !args.query.trim()) {
      return { kind: "error", error: "invalid_input", message: "skill_search requires a non-empty query string." };
    }
    const limit = Number.isInteger(args.limit) ? Math.min(20, Math.max(1, args.limit)) : 8;
    const terms = args.query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const listing = listBotSkills(this.options);
    const matches = [];
    for (const s of listing.skills) {
      if (s.skipped) continue;
      let text = "";
      if (s.source === "bot") {
        const src = readBotSkillSource(this.options, s.name);
        if (src.kind === "ok") text = src.text;
      } else {
        const r = readBotSkill(this.options, s.name);
        if (r.kind === "ok") text = r.text;
      }
      const nameLower = s.name.toLowerCase();
      const descLower = (s.description || "").toLowerCase();
      const textLower = text.toLowerCase();
      let score = 0;
      let matchedAll = true;
      for (const term of terms) {
        let hit = false;
        if (nameLower.includes(term)) {
          score += 5;
          hit = true;
        }
        if (descLower.includes(term)) {
          score += 3;
          hit = true;
        }
        if (textLower.includes(term)) {
          score += 1;
          hit = true;
        }
        if (!hit) matchedAll = false;
      }
      if (score > 0 && (matchedAll || terms.length === 1)) {
        matches.push({
          name: s.name,
          source: s.source,
          description: s.description,
          score,
          excerpt: buildExcerpt(text, terms),
        });
      }
    }
    matches.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    return { kind: "ok", query: args.query.trim(), matches: matches.slice(0, limit) };
  }

  proposeSkill(args) {
    if (!isObject(args)) {
      return { kind: "error", error: "invalid_input", message: "skill_propose expects an object argument." };
    }
    const result = this.service.propose(args);
    if (result.kind === "error") {
      return result;
    }
    const p = result.proposal;
    const warnings = collectProposalWarnings(p);
    return {
      kind: "ok",
      proposalId: p.proposalId,
      name: p.name,
      action: p.action,
      deduplicated: !!result.deduplicated,
      directive: `[[skill-proposal: ${p.proposalId}]]`,
      warnings,
      expiresAt: p.expiresAt,
      note: "Include the directive line in your reply to show an interactive Feishu approval card.",
    };
  }

  listProposals() {
    const result = this.service.list();
    if (result.kind === "error") return result;
    return {
      kind: "ok",
      proposals: result.proposals.map((p) => ({
        proposalId: p.proposalId,
        name: p.name,
        action: p.action,
        rationale: p.rationale,
        createdAt: p.createdAt,
        expiresAt: p.expiresAt,
        warnings: collectProposalWarnings(p),
      })),
    };
  }

  listHistory(args) {
    const name = isObject(args) && typeof args.name === "string" && args.name.trim() ? args.name.trim() : undefined;
    const limit = isObject(args) && Number.isInteger(args.limit) ? Math.min(50, Math.max(1, args.limit)) : 15;
    const result = this.service.history(name, limit);
    if (result.kind === "error") return result;
    return {
      kind: "ok",
      entries: result.entries.map((e) => ({
        entryId: e.entryId,
        name: e.name,
        kind: e.kind,
        rationale: e.rationale,
        recordedAt: e.recordedAt,
      })),
    };
  }

  handle(raw) {
    let request;
    const error = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
    try {
      request = JSON.parse(raw);
    } catch {
      return error(null, -32700, "Parse error");
    }
    if (
      !isObject(request) ||
      request.jsonrpc !== "2.0" ||
      typeof request.method !== "string" ||
      "result" in request ||
      "error" in request ||
      (request.id !== undefined && !validId(request.id)) ||
      (request.params !== undefined && !isObject(request.params))
    ) {
      return error(isObject(request) && validId(request.id) ? request.id : null, -32600, "Invalid Request");
    }

    const { id, method } = request;
    const params = isObject(request.params) ? request.params : {};

    if (id === undefined) {
      if (method === "notifications/initialized" && this.initialized) {
        this.ready = true;
      }
      return undefined;
    }

    const result = (value) => ({ jsonrpc: "2.0", id, result: value });

    if (method === "ping") return result({});
    if (method === "initialize") {
      if (this.initialized) return error(id, -32600, "Already initialized");
      if (
        typeof params.protocolVersion !== "string" ||
        !isObject(params.capabilities) ||
        !isObject(params.clientInfo) ||
        typeof params.clientInfo.name !== "string" ||
        typeof params.clientInfo.version !== "string"
      ) {
        return error(id, -32602, "Invalid initialize parameters");
      }
      this.initialized = true;
      return result({
        protocolVersion: MCP_VERSIONS.find((v) => v === params.protocolVersion) ?? MCP_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "skill-curator", version: readWandaVersion() },
      });
    }

    if (!this.ready) return error(id, -32000, "Initialization required");

    if (method === "tools/list") {
      if (params.cursor !== undefined) return error(id, -32602, "Invalid cursor");
      return result({ tools: ALL_TOOLS });
    }

    if (method === "tools/call") {
      if (!TOOL_NAMES.has(params.name)) return error(id, -32602, "Unknown tool");
      const args = params.arguments === undefined ? {} : params.arguments;
      let response;
      try {
        switch (params.name) {
          case "skill_list":
            response = this.listSkills();
            break;
          case "skill_read":
            response = this.readSkill(args);
            break;
          case "skill_search":
            response = this.searchSkills(args);
            break;
          case "skill_propose":
            response = this.proposeSkill(args);
            break;
          case "skill_proposals":
            response = this.listProposals();
            break;
          case "skill_history":
            response = this.listHistory(args);
            break;
          default:
            response = { kind: "error", error: "unknown_tool", message: "Unknown tool" };
        }
      } catch (err) {
        response = {
          kind: "error",
          error: "internal_error",
          message: err instanceof Error ? err.message : String(err),
        };
      }
      return result({
        content: [{ type: "text", text: JSON.stringify(response) }],
        ...(response.kind === "error" ? { isError: true } : {}),
      });
    }

    return error(id, -32601, "Method not found");
  }
}

export function loadSkillCuratorOptionsFromEnv(env = process.env, home = homedir()) {
  const defaultCwd = expandPath(env.DEFAULT_CWD?.trim() || "~/.wanda/workspace", home);
  const allowedRaw = env.ALLOWED_CWD_ROOTS?.trim();
  const allowedRoots = allowedRaw
    ? allowedRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((p) => expandPath(p, home))
    : [defaultCwd];
  const stateFile = expandPath(env.STATE_FILE?.trim() || "~/.wanda/feishu/state/state.json", home);
  return {
    defaultCwd,
    allowedRoots,
    stateFile,
    ...(env.KNOWLEDGE_ROOT?.trim() ? { knowledgeRoot: expandPath(env.KNOWLEDGE_ROOT.trim(), home) } : {}),
    ...(env.WANDA_HOME?.trim() ? { wandaHome: expandPath(env.WANDA_HOME.trim(), home) } : {}),
  };
}

export async function runSkillCuratorMcp(input, output, options) {
  const session = new SkillCuratorMcpSession(options);
  const onError = () => {
    input.destroy();
  };
  output.on("error", onError);
  try {
    for await (const frame of ndjsonFrames(input, MAX_MCP_FRAME_BYTES)) {
      if (!frame.trim()) continue;
      const response = session.handle(frame);
      if (response) {
        let data = JSON.stringify(response) + "\n";
        if (Buffer.byteLength(data) > MAX_MCP_FRAME_BYTES) {
          data =
            JSON.stringify({
              jsonrpc: "2.0",
              id: response.id,
              error: {
                code: -32001,
                message: "Response exceeds 1 MiB. Verify state before retrying.",
                data: { retryable: false },
              },
            }) + "\n";
        }
        await writeSerial(output, data);
      }
    }
  } finally {
    output.off("error", onError);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = loadSkillCuratorOptionsFromEnv(process.env, homedir());
  void runSkillCuratorMcp(process.stdin, process.stdout, options).catch(() => {
    process.exitCode = 1;
  });
}
