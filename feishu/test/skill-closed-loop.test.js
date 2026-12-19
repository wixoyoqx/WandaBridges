import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SkillProposalService } from "../src/wanda-core.js";
import { SkillCuratorMcpSession } from "../src/skill-curator-mcp.js";
import {
  createAutoCurator,
  parseCuratorResponse,
  shouldCurateTurn,
} from "../src/auto-curator.js";
import {
  buildSkillAutoAppliedCard,
  buildSkillDetailCard,
  buildSkillHistoryCard,
  buildSkillProposalCard,
  buildSkillProposalsListCard,
  buildSkillsListCard,
} from "../src/cards.js";
import { createFeishuBridge } from "../src/bridge.js";
import { loadFeishuConfig } from "../src/config.js";

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), "wanda-skill-test-"));
  const workspace = join(root, "workspace");
  const stateDir = join(root, "state");
  mkdirSync(join(workspace, ".agents", "skills"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const stateFile = join(stateDir, "state.json");
  const options = {
    defaultCwd: workspace,
    allowedRoots: [workspace],
    stateFile,
  };
  return {
    root,
    workspace,
    stateDir,
    stateFile,
    options,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function mcpRpc(session, method, params = {}, id = 1) {
  const res = session.handle(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  return res;
}

function initSession(options) {
  const session = new SkillCuratorMcpSession(options);
  const init = mcpRpc(
    session,
    "initialize",
    {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    },
    1,
  );
  assert.equal(init.result.serverInfo.name, "skill-curator");
  // notification has no id
  const notif = session.handle(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  assert.equal(notif, undefined);
  return session;
}

const VALID_SKILL_MD = [
  "---",
  "name: deploy-static-site",
  "description: Deploys static sites to Nginx with health checks when the user asks to publish a build.",
  "---",
  "",
  "# Deploy Static Site",
  "",
  "## Steps",
  "1. Build the bundle and verify `dist/index.html` exists.",
  "2. Sync files to the web root and reload Nginx.",
  "3. Curl the health endpoint and assert HTTP 200.",
].join("\n");

test("SkillCuratorMcpSession handles handshake, list, read, search, propose, proposals, history", () => {
  const env = makeTempEnv();
  try {
    const session = initSession(env.options);

    // tools/list
    const toolsRes = mcpRpc(session, "tools/list", {}, 2);
    const toolNames = toolsRes.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      "skill_list",
      "skill_read",
      "skill_search",
      "skill_propose",
      "skill_proposals",
      "skill_history",
    ]);

    // skill_list empty initially
    const list0 = JSON.parse(
      mcpRpc(session, "tools/call", { name: "skill_list", arguments: {} }, 3).result.content[0].text,
    );
    assert.equal(list0.kind, "ok");
    assert.equal(list0.skills.length, 0);

    // skill_propose create
    const propRes = JSON.parse(
      mcpRpc(
        session,
        "tools/call",
        {
          name: "skill_propose",
          arguments: {
            name: "deploy-static-site",
            action: "create",
            rationale: "沉淀静态站点部署流程",
            content: VALID_SKILL_MD,
          },
        },
        4,
      ).result.content[0].text,
    );
    assert.equal(propRes.kind, "ok");
    assert.match(propRes.proposalId, /^[a-f0-9]{8}$/);
    assert.equal(propRes.directive, `[[skill-proposal: ${propRes.proposalId}]]`);
    // Should NOT write directly to disk
    assert.equal(existsSync(resolve(env.workspace, ".agents/skills/deploy-static-site/SKILL.md")), false);

    // skill_proposals lists it
    const pendingRes = JSON.parse(
      mcpRpc(session, "tools/call", { name: "skill_proposals", arguments: {} }, 5).result.content[0].text,
    );
    assert.equal(pendingRes.kind, "ok");
    assert.equal(pendingRes.proposals.length, 1);
    assert.equal(pendingRes.proposals[0].proposalId, propRes.proposalId);

    // Approve via service and verify skill_read / skill_search / skill_history
    const svc = new SkillProposalService(env.options);
    const approved = svc.approve(propRes.proposalId);
    assert.equal(approved.kind, "ok");

    const list1 = JSON.parse(
      mcpRpc(session, "tools/call", { name: "skill_list", arguments: {} }, 6).result.content[0].text,
    );
    assert.equal(list1.skills.length, 1);
    assert.equal(list1.skills[0].name, "deploy-static-site");

    const readRes = JSON.parse(
      mcpRpc(session, "tools/call", { name: "skill_read", arguments: { name: "deploy-static-site" } }, 7).result.content[0].text,
    );
    assert.equal(readRes.kind, "ok");
    assert.match(readRes.content, /Deploy Static Site/);

    const searchRes = JSON.parse(
      mcpRpc(session, "tools/call", { name: "skill_search", arguments: { query: "nginx health" } }, 8).result.content[0].text,
    );
    assert.equal(searchRes.kind, "ok");
    assert.equal(searchRes.matches.length, 1);
    assert.equal(searchRes.matches[0].name, "deploy-static-site");

    const histRes = JSON.parse(
      mcpRpc(session, "tools/call", { name: "skill_history", arguments: { name: "deploy-static-site" } }, 9).result.content[0].text,
    );
    assert.equal(histRes.kind, "ok");
    assert.equal(histRes.entries.length, 1);

    // invalid skill_read returns isError: true
    const badRead = mcpRpc(session, "tools/call", { name: "skill_read", arguments: { name: "BAD NAME" } }, 10);
    assert.equal(badRead.result.isError, true);
  } finally {
    env.cleanup();
  }
});

test("shouldCurateTurn matrix and parseCuratorResponse handle all cases", () => {
  const baseOpts = { mode: "propose", minTools: 5, cooldownSec: 180, now: 1_000_000, lastCuratedAt: 0 };

  assert.deepEqual(
    shouldCurateTurn({ outcome: "completed", origin: "interactive", completedTools: 2, failedTools: 0 }, baseOpts),
    { trigger: false, reason: "below_threshold" },
  );
  assert.deepEqual(
    shouldCurateTurn({ outcome: "completed", origin: "interactive", completedTools: 5, failedTools: 0 }, baseOpts),
    { trigger: true, reason: "multi_step_workflow" },
  );
  assert.deepEqual(
    shouldCurateTurn({ outcome: "completed", origin: "interactive", completedTools: 2, failedTools: 1 }, baseOpts),
    { trigger: true, reason: "error_recovery" },
  );
  assert.deepEqual(
    shouldCurateTurn(
      { outcome: "completed", origin: "interactive", completedTools: 1, failedTools: 0, steerCount: 1, usedSkills: ["my-skill"] },
      { ...baseOpts, lastCuratedAt: 999_000 }, // bypasses cooldown
    ),
    { trigger: true, reason: "skill_refinement" },
  );
  assert.deepEqual(
    shouldCurateTurn(
      { outcome: "completed", origin: "interactive", completedTools: 8, failedTools: 0 },
      { ...baseOpts, lastCuratedAt: 950_000 },
    ),
    { trigger: false, reason: "cooldown" },
  );
  assert.deepEqual(
    shouldCurateTurn(
      { outcome: "completed", origin: "interactive", completedTools: 8, failedTools: 0, hadExplicitProposals: true },
      baseOpts,
    ),
    { trigger: false, reason: "already_proposed" },
  );
  assert.deepEqual(
    shouldCurateTurn(
      { outcome: "completed", origin: "interactive", completedTools: 8, failedTools: 0, isSkillCommand: true },
      baseOpts,
    ),
    { trigger: false, reason: "skill_command" },
  );
  assert.deepEqual(
    shouldCurateTurn({ outcome: "completed", origin: "interactive", completedTools: 8 }, { ...baseOpts, mode: "off" }),
    { trigger: false, reason: "disabled" },
  );

  // parseCuratorResponse: agy -p wrapper
  const wrappedSkip = JSON.stringify({
    conversation_id: "c1",
    status: "SUCCESS",
    response: '```json\n{"decision":"skip","reason":"一次性问答"}\n```',
  });
  assert.deepEqual(parseCuratorResponse(wrappedSkip), { ok: true, decision: "skip", reason: "一次性问答" });

  // parseCuratorResponse: raw create JSON
  const rawCreate = JSON.stringify({
    decision: "create",
    name: "deploy-static-site",
    rationale: "Reusable deploy steps",
    content: VALID_SKILL_MD,
  });
  const parsed = parseCuratorResponse(rawCreate);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.decision, "create");
  assert.equal(parsed.name, "deploy-static-site");

  // frontmatter mismatch rejected
  const mismatch = JSON.stringify({
    decision: "create",
    name: "other-name",
    rationale: "bad",
    content: VALID_SKILL_MD,
  });
  assert.equal(parseCuratorResponse(mismatch).ok, false);
});

test("autoCurator supports propose mode, auto_md mode with rollback, and regression downgrade", async () => {
  const env = makeTempEnv();
  try {
    const skillProposals = new SkillProposalService(env.options);
    const config = {
      core: { stateFile: env.stateFile, defaultCwd: env.workspace, allowedCwdRoots: [env.workspace] },
      feishu: {
        autoSkill: { enabled: true, mode: "propose", minTools: 3, cooldownSec: 0, model: "gemini-4-hydrogen-medium", timeoutMs: 30000 },
      },
    };

    const curator = createAutoCurator({
      config,
      skillProposals,
      memoryOptions: () => env.options,
      runCuratorPrompt: async () =>
        JSON.stringify({
          status: "SUCCESS",
          response: JSON.stringify({
            decision: "create",
            name: "deploy-static-site",
            rationale: "沉淀部署流程",
            content: VALID_SKILL_MD,
          }),
        }),
    });

    // propose mode: creates pending proposal, does NOT write SKILL.md
    const r1 = await curator.maybeCurate("feishu:oc_1", {
      outcome: "completed",
      origin: "interactive",
      completedTools: 4,
      failedTools: 0,
      userPrompt: "帮我部署静态站点",
      assistantText: "已完成部署",
      toolTrace: [{ title: "run_command", status: "completed" }],
    });
    assert.equal(r1.kind, "proposed");
    assert.equal(existsSync(resolve(env.workspace, ".agents/skills/deploy-static-site/SKILL.md")), false);
    // Reject so auto_md can create it cleanly
    skillProposals.reject(r1.proposal.proposalId);

    // Switch to auto_md (and verify persistence file written)
    curator.setMode("auto_md");
    assert.equal(curator.getMode(), "auto_md");
    assert.equal(existsSync(resolve(env.stateDir, "auto-skill-prefs.json")), true);

    const r2 = await curator.maybeCurate("feishu:oc_1", {
      outcome: "completed",
      origin: "interactive",
      completedTools: 4,
      failedTools: 0,
      userPrompt: "帮我部署静态站点",
      assistantText: "已完成部署",
      toolTrace: [{ title: "run_command", status: "completed" }],
    });
    assert.equal(r2.kind, "auto_applied");
    assert.ok(r2.entry?.entryId);
    assert.equal(existsSync(resolve(env.workspace, ".agents/skills/deploy-static-site/SKILL.md")), true);

    // Regression warning on big shrink downgrades auto_md back to proposed!
    const bigSkillDir = resolve(env.workspace, ".agents/skills/big-skill");
    mkdirSync(bigSkillDir, { recursive: true });
    writeFileSync(
      resolve(bigSkillDir, "SKILL.md"),
      `---\nname: big-skill\ndescription: A large existing skill for testing shrink downgrade.\n---\n\n` + "详细的中文操作说明步骤。".repeat(40),
    );
    const shrinkCurator = createAutoCurator({
      config: { ...config, feishu: { autoSkill: { ...config.feishu.autoSkill, mode: "auto_md" } } },
      skillProposals,
      memoryOptions: () => env.options,
      runCuratorPrompt: async () =>
        JSON.stringify({
          decision: "update",
          name: "big-skill",
          rationale: "精简步骤",
          content: "---\nname: big-skill\ndescription: A large existing skill for testing shrink downgrade.\n---\n\n短内容。",
        }),
    });
    const r3 = await shrinkCurator.maybeCurate("feishu:oc_2", {
      outcome: "completed",
      origin: "interactive",
      completedTools: 5,
      failedTools: 0,
      userPrompt: "精简 big-skill",
      assistantText: "好了",
      toolTrace: [],
    });
    assert.equal(r3.kind, "proposed");
    assert.equal(r3.downgradedFromAuto, true);
    assert.ok(r3.warnings.some((w) => w.includes("shrink")));
  } finally {
    env.cleanup();
  }
});

test("bridge renders skill proposal cards, approves/rolls back/rejects via callbacks, handles /skills and /learn", async () => {
  const env = makeTempEnv();
  try {
    const skillProposals = new SkillProposalService(env.options);
    const createdProp = skillProposals.propose({
      name: "deploy-static-site",
      action: "create",
      rationale: "首次提案",
      content: VALID_SKILL_MD,
    });
    assert.equal(createdProp.kind, "ok");
    const pid = createdProp.proposal.proposalId;

    const sentCards = [];
    const patchedCards = [];
    const sentTexts = [];
    const prompts = [];
    let listener;

    const fakeApi = {
      async sendCard(_chatId, card) {
        const messageId = `om_card_${sentCards.length + 1}`;
        sentCards.push({ messageId, card });
        return messageId;
      },
      async patchCard(messageId, card) {
        patchedCards.push({ messageId, card });
      },
      async sendText(_chatId, text) {
        sentTexts.push(text);
        return `om_txt_${sentTexts.length}`;
      },
      async addReaction() { return undefined; },
      async deleteReaction() {},
    };

    const fakeManager = {
      onEvent(fn) { listener = fn; return () => { listener = undefined; }; },
      locale: () => "zh",
      footerEnabled: () => false,
      outboundBaseCwd: () => env.workspace,
      hasPendingTextQuestion: () => false,
      backendKind: () => "agy",
      memoryOptions: () => env.options,
      snapshot: () => ({
        state: { defaultCwd: env.workspace, activeSessionId: "sess_1" },
        options: [],
        sessionStatus: "running",
        turn: undefined,
      }),
      async prompt(chatKey, text) {
        prompts.push({ chatKey, text });
        const turn = {
          turnId: `t_${prompts.length}`,
          startedAt: Date.now() - 500,
          thoughtChars: 0,
          currentSegmentText:
            prompts.length === 1
              ? `已生成提案。\n[[skill-proposal: ${pid}]]`
              : "处理完成。",
          completedSegments: [],
          completedTools: prompts.length === 2 ? 5 : 1,
          failedTools: 0,
          steerCount: 0,
          usedSkills: new Set(),
          activeTools: new Map(),
          pendingApprovals: new Set(),
          pendingQuestions: new Set(),
        };
        listener({ kind: "turn-start", chatKey, turn });
        listener({ kind: "turn-end", chatKey, turn, outcome: "completed", origin: "interactive" });
      },
    };

    const config = {
      core: { defaultCwd: env.workspace, allowedCwdRoots: [env.workspace], stateFile: env.stateFile },
      feishu: {
        allowedOpenIds: new Set(["ou_allowed_12345678"]),
        allowGroup: false,
        replyWithOpenIdHint: false,
        streamThrottleMs: 300,
        maxInboundBytes: 1024 * 1024,
        enableReactions: false,
        autoSkill: { enabled: true, mode: "auto_md", minTools: 5, cooldownSec: 0, model: "gemini-4-hydrogen-medium", timeoutMs: 30000 },
      },
    };

    const autoCurator = createAutoCurator({
      config,
      skillProposals,
      memoryOptions: () => env.options,
      runCuratorPrompt: async () =>
        JSON.stringify({
          decision: "create",
          name: "auto-captured-skill",
          rationale: "自动识别的多步流程",
          content: VALID_SKILL_MD.replaceAll("deploy-static-site", "auto-captured-skill"),
        }),
    });

    const bridge = createFeishuBridge({
      config,
      manager: fakeManager,
      api: fakeApi,
      skillProposals,
      autoCurator,
      getBackendInfo: () => ({ wandaVersion: "2.4.0", version: "1.6.0", pid: 1, connected: true }),
      getWsStatus: () => ({ state: "connected" }),
    });

    // 1. Prompt returning [[skill-proposal: <pid>]] renders interactive proposal card (NOT terminal text!)
    bridge.handleMessageEvent({
      event_id: "ev_prop",
      sender: { sender_type: "user", sender_id: { open_id: "ou_allowed_12345678" } },
      message: {
        message_id: "om_prop",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "总结成技能" }),
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    const proposalCard = sentCards.find((c) => /技能提案/.test(c.card.header?.title?.content || ""));
    assert.ok(proposalCard, "expected interactive skill proposal card");
    assert.ok(!sentTexts.some((t) => /wanda skills proposals/.test(t)), "should not send old terminal instruction");

    // 2. Click Approve button -> writes SKILL.md and patches card with Rollback button
    const approveToast = await bridge.handleCardAction({
      operator: { open_id: "ou_allowed_12345678" },
      context: { open_chat_id: "oc_1", open_message_id: proposalCard.messageId },
      action: { value: { kind: "skill_proposal", action: "approve", proposalId: pid } },
    });
    assert.equal(approveToast.toast.type, "success");
    assert.equal(existsSync(resolve(env.workspace, ".agents/skills/deploy-static-site/SKILL.md")), true);
    await new Promise((r) => setTimeout(r, 20));
    const approvedPatch = patchedCards.find((p) => p.messageId === proposalCard.messageId);
    assert.ok(approvedPatch);
    assert.match(approvedPatch.card.header.title.content, /已写入/);
    const rollbackBtn = JSON.stringify(approvedPatch.card.body.elements);
    const entryMatch = /"entryId":"([a-f0-9]{8})"/.exec(rollbackBtn);
    assert.ok(entryMatch, "expected rollback button with entryId");

    // 3. Click Rollback button -> removes SKILL.md cleanly
    const rollbackToast = await bridge.handleCardAction({
      operator: { open_id: "ou_allowed_12345678" },
      context: { open_chat_id: "oc_1", open_message_id: proposalCard.messageId },
      action: { value: { kind: "skill_history", action: "rollback", entryId: entryMatch[1] } },
    });
    assert.equal(rollbackToast.toast.type, "success");
    assert.equal(existsSync(resolve(env.workspace, ".agents/skills/deploy-static-site/SKILL.md")), false);

    // 4. Reject flow
    const prop2 = skillProposals.propose({
      name: "deploy-static-site",
      action: "create",
      rationale: "第二次提案",
      content: VALID_SKILL_MD,
    });
    const rejectToast = await bridge.handleCardAction({
      operator: { open_id: "ou_allowed_12345678" },
      context: { open_chat_id: "oc_1", open_message_id: "om_reject_card" },
      action: { value: { kind: "skill_proposal", action: "reject", proposalId: prop2.proposal.proposalId } },
    });
    assert.equal(rejectToast.toast.type, "info");
    assert.equal(skillProposals.list().proposals.length, 0);

    // 5. Auto-curator triggers on 5 completed tools in auto_md mode -> sends auto-applied card
    bridge.handleMessageEvent({
      event_id: "ev_auto",
      sender: { sender_type: "user", sender_id: { open_id: "ou_allowed_12345678" } },
      message: {
        message_id: "om_auto",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "执行复杂多步任务" }),
      },
    });
    await new Promise((r) => setTimeout(r, 60));
    const autoCard = sentCards.find((c) => /已自动沉淀技能：auto-captured-skill/.test(c.card.header?.title?.content || ""));
    assert.ok(autoCard, "expected auto-applied skill notification card");
    assert.equal(existsSync(resolve(env.workspace, ".agents/skills/auto-captured-skill/SKILL.md")), true);

    // 6. Slash commands: /skills, /skills history, /skills audit, /skills auto propose, /learn
    for (const cmd of ["/skills", "/skills proposals", "/skills history", "/skills audit", "/skills auto propose", "/learn https://example.com"]) {
      bridge.handleMessageEvent({
        event_id: `ev_cmd_${cmd}`,
        sender: { sender_type: "user", sender_id: { open_id: "ou_allowed_12345678" } },
        message: {
          message_id: `om_cmd_${cmd}`,
          chat_id: "oc_1",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: cmd }),
        },
      });
    }
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(autoCurator.getMode(), "propose");
    assert.ok(sentCards.some((c) => /技能库与自动沉淀/.test(c.card.header?.title?.content || "")));
    assert.ok(sentCards.some((c) => /技能变更历史/.test(c.card.header?.title?.content || "")));
    assert.ok(sentCards.some((c) => /技能库体检报告/.test(c.card.header?.title?.content || "")));
    assert.ok(prompts.some((p) => /\/learn/.test(p.text) && /browser_\*/.test(p.text)));

    // 7. Config parses FEISHU_AUTO_SKILL_* cleanly
    const parsedCfg = loadFeishuConfig(
      {
        FEISHU_APP_ID: "cli_a1b2c3d4e5f60708",
        FEISHU_APP_SECRET: "secret_12345",
        FEISHU_AUTO_SKILL_MODE: "auto_md",
        FEISHU_AUTO_SKILL_MIN_TOOLS: "7",
        FEISHU_AUTO_SKILL_COOLDOWN_SEC: "60",
      },
      undefined,
      { readOnly: true },
    );
    assert.equal(parsedCfg.feishu.autoSkill.mode, "auto_md");
    assert.equal(parsedCfg.feishu.autoSkill.minTools, 7);
    assert.equal(parsedCfg.feishu.autoSkill.cooldownSec, 60);

    // 8. Card builders sanity
    assert.equal(buildSkillProposalCard({ proposal: createdProp.proposal }).schema, "2.0");
    assert.equal(buildSkillAutoAppliedCard({ proposal: createdProp.proposal }).schema, "2.0");
    assert.equal(buildSkillsListCard({ skills: [], pendingCount: 0, autoMode: "propose" }).schema, "2.0");
    assert.equal(buildSkillDetailCard({ name: "x", content: "```js\nhi\n```" }).schema, "2.0");
    assert.equal(buildSkillProposalsListCard({ proposals: [] }).schema, "2.0");
    assert.equal(buildSkillHistoryCard({ entries: [] }).schema, "2.0");

    bridge.dispose();
  } finally {
    env.cleanup();
  }
});
