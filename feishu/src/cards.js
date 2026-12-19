import { buildSkillDiff, redact, redactSecrets } from "./wanda-core.js";

export const MAX_CARD_TEXT_CHARS = 12000;

/**
 * Split long markdown text into chunks safe for Feishu interactive cards,
 * preserving fenced code blocks across chunk boundaries.
 */
export function splitMarkdown(text, maxChars = MAX_CARD_TEXT_CHARS) {
  const input = String(text ?? "");
  if (!input) return [];
  if (input.length <= maxChars) return [input];

  const chunks = [];
  const lines = input.split("\n");
  let current = "";
  let activeFence = null; // e.g. "```ts" or "~~~"

  const fenceMarker = (line) => {
    const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) return null;
    return { chars: match[1], lang: match[2] ?? "" };
  };

  const flush = () => {
    if (!current) return;
    let out = current;
    if (activeFence) {
      out += `\n${activeFence.chars}`;
    }
    chunks.push(out);
    current = activeFence ? `${activeFence.chars}${activeFence.lang}` : "";
  };

  for (const line of lines) {
    const lineWithSep = current ? `\n${line}` : line;
    const reserve = activeFence ? activeFence.chars.length + 2 : 0;

    if (current && current.length + lineWithSep.length + reserve > maxChars) {
      flush();
    }

    if (line.length + reserve > maxChars) {
      // Single ultra-long line: hard split
      if (current) flush();
      let rest = line;
      const sliceLimit = Math.max(200, maxChars - reserve - 16);
      while (rest.length > sliceLimit) {
        current = current ? `${current}\n${rest.slice(0, sliceLimit)}` : rest.slice(0, sliceLimit);
        flush();
        rest = rest.slice(sliceLimit);
      }
      if (rest) {
        current = current ? `${current}\n${rest}` : rest;
      }
    } else {
      current = current ? `${current}\n${line}` : line;
    }

    const fence = fenceMarker(line);
    if (fence) {
      if (!activeFence) {
        activeFence = fence;
      } else if (fence.chars[0] === activeFence.chars[0] && fence.chars.length >= activeFence.chars.length && !fence.lang.trim()) {
        activeFence = null;
      }
    }
  }

  if (current) {
    chunks.push(current);
  }

  return chunks;
}

export function formatDuration(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem ? `${min}m ${rem}s` : `${min}m`;
}

export function formatFooter({ elapsedMs, model, effort, contextUsage }) {
  const parts = [];
  if (model) {
    parts.push(effort ? `${model} (${effort})` : model);
  }
  if (elapsedMs !== undefined) {
    parts.push(formatDuration(elapsedMs));
  }
  if (contextUsage && contextUsage.size > 0) {
    const pct = Math.min(100, (contextUsage.used / contextUsage.size) * 100).toFixed(0);
    const fmtK = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
    parts.push(`ctx ${fmtK(contextUsage.used)}/${fmtK(contextUsage.size)} (${pct}%)`);
  }
  return parts.join(" · ");
}

/**
 * Build a live progress summary while Wanda is thinking / calling tools.
 */
export function buildProgressMarkdown(turn, text, elapsedMs) {
  const sections = [];
  const statusBits = [];

  if (turn.pendingApprovals?.size) {
    statusBits.push("⏳ 等待你的权限审批");
  } else if (turn.pendingQuestions?.size) {
    statusBits.push("💬 等待你的回复");
  } else if (turn.activeTools?.size) {
    const tools = [...turn.activeTools.values()]
      .slice(0, 3)
      .map((tool) => `\`${tool.title}\``)
      .join("、");
    statusBits.push(`🔧 正在执行：${tools}`);
  } else if (turn.thoughtChars > 0 && !text.trim()) {
    statusBits.push("💭 思考中…");
  } else {
    statusBits.push("⚡ 生成回复中…");
  }

  const meta = [];
  if (turn.completedTools > 0) meta.push(`已完成 ${turn.completedTools} 次工具调用`);
  if (turn.failedTools > 0) meta.push(`失败 ${turn.failedTools}`);
  if (elapsedMs >= 1000) meta.push(formatDuration(elapsedMs));
  if (meta.length) statusBits.push(`（${meta.join(" · ")}）`);

  sections.push(statusBits.join(" "));

  const cleaned = redactSecrets(text || "").trim();
  if (cleaned) {
    const preview = cleaned.length > MAX_CARD_TEXT_CHARS - 400
      ? `…${cleaned.slice(-(MAX_CARD_TEXT_CHARS - 400))}`
      : cleaned;
    sections.push(preview);
  }

  return sections.join("\n\n---\n\n");
}

/**
 * Feishu Card JSON 2.0 for streaming or final assistant replies.
 */
export function buildReplyCard({ markdown, title, template, footer }) {
  const elements = [
    {
      tag: "markdown",
      content: markdown || " ",
    },
  ];

  if (footer) {
    elements.push({
      tag: "hr",
    });
    elements.push({
      tag: "markdown",
      content: `<font color='grey'>${footer}</font>`,
    });
  }

  const card = {
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    body: {
      elements,
    },
  };

  if (title) {
    card.header = {
      title: {
        tag: "plain_text",
        content: title,
      },
      template: template || "blue",
    };
  }

  return card;
}

function isRejectText(text) {
  return /reject|deny|cancel|拒绝|取消/i.test(String(text || ""));
}

function isApprovedStatus(status) {
  if (status === "approved") return true;
  if (status && typeof status === "object" && status.code === "selected") {
    return !isRejectText(status.value);
  }
  return false;
}

function statusLabel(status, kind, locale = "zh") {
  if (status && typeof status === "object") {
    const code = status.code;
    if (code === "selected") {
      const val = redact(String(status.value || ""), locale).trim();
      if (kind === "approval") {
        if (isRejectText(val)) return val ? `❌ 已选择：${val}` : "❌ 已拒绝";
        return val ? `✅ 已选择：${val}` : "✅ 已批准";
      }
      return val ? `✅ 已选择：${val}` : "✅ 已提交";
    }
    const objMap = {
      cancelled: "🚫 已取消",
      questionCancelled: "🚫 已取消",
      reset: kind === "approval" ? "🔄 会话已重置，审批已失效" : "🔄 会话已重置，提问已失效",
      ended: kind === "approval" ? "⌛ 任务已结束，审批已失效" : "⌛ 任务已结束，提问已失效",
      closed: "🚫 会话已关闭",
      submitted: "✅ 已提交",
      textSubmitted: "✅ 已提交文本回答",
    };
    return objMap[code] ?? `状态：${code || "已处理"}`;
  }
  const map = {
    approved: "✅ 已批准",
    denied: "❌ 已拒绝",
    submitted: "✅ 已提交",
    cancelled: "🚫 已取消",
    expired: "⌛ 已过期",
    superseded: "🔄 已替换",
    completed: "✅ 已完成",
  };
  return map[status] ?? `状态：${status}`;
}

/**
 * Feishu Card JSON 2.0 for Wanda tool permission approvals.
 */
export function buildApprovalCard({
  approval,
  options,
  locale = "zh",
  allowSession,
  sessionAllowTriggered = false,
}) {
  const bodyLines = [];
  if (approval.bgTaskId) {
    bodyLines.push(`**后台任务**：\`${approval.bgTaskId}\``);
  }
  const desc = redact(approval.text || "", locale).trim() || "Agent 请求执行需要审批的操作";
  bodyLines.push(desc);

  const elements = [
    {
      tag: "markdown",
      content: bodyLines.join("\n\n"),
    },
  ];

  if (approval.status) {
    const approved = isApprovedStatus(approval.status);
    const suffix = sessionAllowTriggered && approved ? "（⚡ 已开启本会话自动放行）" : "";
    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      content: `**${statusLabel(approval.status, "approval", locale)}${suffix}**`,
    });
  } else {
    const allowOnceEntry = options.find(({ option }) => option.kind === "allow_once");
    const canSessionAllow = !approval.bgTaskId && Boolean(allowOnceEntry) && (allowSession ?? Boolean(approval.sessionId));
    const columns = [];
    for (const { option, index } of options) {
      const label = redact(option.name, locale).slice(0, 60) || `选项 ${index + 1}`;
      const isReject = isRejectText(option.kind || option.name);
      const isAllowOnce = /allow_once|allow/i.test(option.kind || "") && !/always/i.test(option.kind || "");
      columns.push({
        tag: "column",
        width: "auto",
        elements: [
          {
            tag: "button",
            text: { tag: "plain_text", content: label },
            type: isReject ? "danger" : isAllowOnce ? "primary" : "default",
            behaviors: [
              {
                type: "callback",
                value: {
                  kind: "approval",
                  token: approval.token,
                  index,
                },
              },
            ],
          },
        ],
      });
      if (canSessionAllow && option.kind === "allow_once" && index === allowOnceEntry.index) {
        columns.push({
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              text: { tag: "plain_text", content: "Session Allow" },
              type: "default",
              behaviors: [
                {
                  type: "callback",
                  value: {
                    kind: "approval",
                    action: "session_allow",
                    token: approval.token,
                    index: allowOnceEntry.index,
                    sessionId: approval.sessionId || "",
                  },
                },
              ],
            },
          ],
        });
      }
    }

    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns,
    });
    elements.push({
      tag: "markdown",
      content: canSessionAllow
        ? `<font color='grey'>也可以发送 /approve 1..${options.length} 或 /approve session 进行文本审批</font>`
        : `<font color='grey'>也可以发送 /approve 1..${options.length} 进行文本审批</font>`,
    });
  }

  return {
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    header: {
      title: {
        tag: "plain_text",
        content: approval.status ? "权限审批（已处理）" : "🔐 权限审批请求",
      },
      template: approval.status
        ? isApprovedStatus(approval.status)
          ? "green"
          : "grey"
        : "orange",
    },
    body: { elements },
  };
}

/**
 * Feishu Card JSON 2.0 announcing or revoking per-session auto-approval (Session Allow).
 */
export function buildSessionAllowCard({
  sessionId,
  active = true,
  autoApprovedCount = 0,
  reason = "manual",
}) {
  const shortSid = String(sessionId || "").slice(0, 12) || "当前会话";
  const elements = [];

  if (active) {
    elements.push({
      tag: "markdown",
      content: [
        `当前会话 \`${shortSid}\` 已开启自动放行，后续前台权限审批请求将自动通过，不再弹窗。`,
        "",
        "- 仅保存在内存中：执行 `/new`、`/resume`、切换 `/mode` 或重启服务后自动失效",
        "- 不影响 `/bg` 后台独立任务",
      ].join("\n"),
    });
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: [
        {
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              text: { tag: "plain_text", content: "撤销 Session Allow" },
              type: "danger",
              behaviors: [
                {
                  type: "callback",
                  value: {
                    kind: "session_allow",
                    action: "revoke",
                    sessionId: String(sessionId || ""),
                  },
                },
              ],
            },
          ],
        },
      ],
    });
    elements.push({
      tag: "markdown",
      content: "<font color='grey'>也可随时发送 /approve reset 关闭，或发 /status 查看状态</font>",
    });
  } else {
    const reasonTextMap = {
      manual: "已手动关闭本会话自动放行，恢复默认权限审批。",
      session_changed: "已切换会话，原会话的自动放行已自动失效。",
      mode_changed: "已切换权限模式，本会话自动放行已自动失效。",
    };
    const lines = [
      reasonTextMap[reason] ?? reasonTextMap.manual,
      "",
      `- 会话：\`${shortSid}\``,
    ];
    if (autoApprovedCount > 0) {
      lines.push(`- 期间累计自动放行：\`${autoApprovedCount}\` 次`);
    }
    elements.push({
      tag: "markdown",
      content: lines.join("\n"),
    });
  }

  return {
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    header: {
      title: {
        tag: "plain_text",
        content: active ? "⚡ 本会话自动放行已开启" : "🔒 本会话自动放行已关闭",
      },
      template: active ? "wathet" : "grey",
    },
    body: { elements },
  };
}

/**
 * Feishu Card JSON 2.0 for Wanda elicitation questions.
 */
export function buildQuestionCard({ question, locale = "zh" }) {
  const promptText = redact(question.text || "", locale).trim() || "Agent 需要你的输入";
  const elements = [
    {
      tag: "markdown",
      content: promptText,
    },
  ];

  if (question.status) {
    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      content: `**${statusLabel(question.status, "question", locale)}**`,
    });
  } else {
    const form = question.form;
    if (form.kind === "single" || form.kind === "multiple") {
      const isMulti = form.kind === "multiple";
      const columns = form.options.map((opt, index) => {
        const selected = isMulti && question.selected?.has(index);
        const prefix = isMulti ? (selected ? "✅ " : "⬜ ") : "";
        const label = prefix + (redact(opt.label, locale).slice(0, 60) || `选项 ${index + 1}`);
        return {
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              text: { tag: "plain_text", content: label },
              type: selected ? "primary" : "default",
              behaviors: [
                {
                  type: "callback",
                  value: {
                    kind: "question",
                    token: question.token,
                    action: isMulti ? `t:${index}` : String(index),
                  },
                },
              ],
            },
          ],
        };
      });

      if (isMulti) {
        columns.push({
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              text: { tag: "plain_text", content: "提交" },
              type: "primary",
              behaviors: [
                {
                  type: "callback",
                  value: {
                    kind: "question",
                    token: question.token,
                    action: "submit",
                  },
                },
              ],
            },
          ],
        });
      }

      columns.push({
        tag: "column",
        width: "auto",
        elements: [
          {
            tag: "button",
            text: { tag: "plain_text", content: "取消" },
            type: "danger",
            behaviors: [
              {
                type: "callback",
                value: {
                  kind: "question",
                  token: question.token,
                  action: "cancel",
                },
              },
            ],
          },
        ],
      });

      elements.push({
        tag: "column_set",
        flex_mode: "flow",
        horizontal_spacing: "8px",
        columns,
      });

      if (form.kind === "single" && form.other) {
        elements.push({
          tag: "markdown",
          content: "<font color='grey'>可直接点击按钮，或发送文字输入其他内容。</font>",
        });
      } else if (isMulti) {
        elements.push({
          tag: "markdown",
          content: "<font color='grey'>可多选后点击「提交」。</font>",
        });
      }
    } else {
      elements.push({
        tag: "markdown",
        content: "<font color='grey'>请直接发送文字回复该问题，或点击下方取消。</font>",
      });
      elements.push({
        tag: "button",
        text: { tag: "plain_text", content: "取消" },
        type: "danger",
        behaviors: [
          {
            type: "callback",
            value: {
              kind: "question",
              token: question.token,
              action: "cancel",
            },
          },
        ],
      });
    }
  }

  return {
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    header: {
      title: {
        tag: "plain_text",
        content: question.status ? "提问（已结束）" : "💬 Wanda 需要你的确认",
      },
      template: question.status ? "grey" : "wathet",
    },
    body: { elements },
  };
}

const MAX_SKILL_DIFF_CHARS = 3500;
const SKILL_ACTION_ZH = {
  create: "创建",
  update: "更新",
  delete: "删除",
  rollback: "回滚",
};

function safeCodeFence(text, lang = "") {
  const body = redactSecrets(String(text ?? ""));
  let fence = "```";
  while (body.includes(fence)) {
    fence += "`";
  }
  return `${fence}${lang}\n${body}\n${fence}`;
}

function truncateText(text, maxChars = MAX_SKILL_DIFF_CHARS) {
  const s = String(text ?? "");
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars)}\n…（内容较长，已截断显示）`;
}

function buildDiffSections(beforeFiles = {}, afterFiles = {}, maxChars = MAX_SKILL_DIFF_CHARS) {
  const keys = [...new Set([...Object.keys(beforeFiles), ...Object.keys(afterFiles)])];
  const sections = [];
  let remaining = maxChars;

  for (const key of keys) {
    const prev = beforeFiles[key];
    const next = afterFiles[key];
    if (prev?.content === next?.content && !!prev?.executable === !!next?.executable) {
      continue;
    }
    const modeLabel = (f) => (!f ? "—" : f.executable ? "0700" : "0600");
    const header = `**${key}** (\`${modeLabel(prev)} → ${modeLabel(next)}\`)`;
    if (remaining <= 100) {
      sections.push(`${header}\n<font color='grey'>（其余变更因长度限制省略）</font>`);
      break;
    }
    const diff = prev?.content !== next?.content
      ? buildSkillDiff(prev?.content ?? "", next?.content ?? "")
      : "（仅权限变更）";
    const clipped = truncateText(diff, Math.max(200, remaining - header.length - 16));
    sections.push(`${header}\n${safeCodeFence(clipped, "diff")}`);
    remaining -= header.length + clipped.length + 16;
  }

  return sections.join("\n\n");
}

function callbackButton(text, value, type = "default") {
  return {
    tag: "column",
    width: "auto",
    elements: [
      {
        tag: "button",
        text: { tag: "plain_text", content: text },
        type,
        behaviors: [{ type: "callback", value }],
      },
    ],
  };
}

/**
 * Feishu Card JSON 2.0 for skill proposals (pending, approved, rejected, rolled_back, expired).
 */
export function buildSkillProposalCard({
  proposal,
  status = "pending",
  entryId,
  warnings = [],
  sourceLabel,
  downgradedFromAuto = false,
}) {
  const actionLabel = SKILL_ACTION_ZH[proposal.action] ?? proposal.action;
  const metaLines = [
    `- **操作**: ${actionLabel} \`${proposal.name}\``,
    `- **提案 ID**: \`${proposal.proposalId}\``,
    `- **原因**: ${redactSecrets(proposal.rationale || "").replace(/\s+/g, " ").trim()}`,
  ];
  if (sourceLabel) {
    metaLines.push(`- **来源**: ${sourceLabel}`);
  }
  if (proposal.expiresAt && status === "pending") {
    metaLines.push(`- **过期时间**: \`${proposal.expiresAt.replace("T", " ").slice(0, 16)} UTC\``);
  }

  const elements = [
    {
      tag: "markdown",
      content: metaLines.join("\n"),
    },
  ];

  if (warnings?.length) {
    const prefix = downgradedFromAuto ? "⚠️ 检测到风险或缩减，已自动降级为人工审批" : "⚠️ 风险提示";
    elements.push({
      tag: "markdown",
      content: `<font color='orange'>${prefix}：${warnings.join(", ")}</font>`,
    });
  }

  const diffMd = buildDiffSections(proposal.before?.files, proposal.after?.files, MAX_SKILL_DIFF_CHARS);
  if (diffMd) {
    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      content: diffMd,
    });
  }

  let headerTitle = `🧩 技能提案（${actionLabel}）：${proposal.name}`;
  let headerTemplate = "purple";

  if (status === "pending") {
    elements.push({ tag: "hr" });
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: [
        callbackButton(
          "✅ 批准并写入",
          { kind: "skill_proposal", action: "approve", proposalId: proposal.proposalId },
          "primary",
        ),
        callbackButton(
          "❌ 拒绝",
          { kind: "skill_proposal", action: "reject", proposalId: proposal.proposalId },
          "danger",
        ),
      ],
    });
    elements.push({
      tag: "markdown",
      content: "<font color='grey'>批准后可通过 `skill_read` 在当前会话立即使用，或执行 `/new` 刷新原生技能发现。</font>",
    });
  } else if (status === "approved") {
    headerTitle = `✅ 技能已写入：${proposal.name}`;
    headerTemplate = "green";
    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      content: entryId
        ? `**✅ 已批准并写入**（历史 ID: \`${entryId}\`）`
        : "**✅ 已批准并写入**",
    });
    if (entryId) {
      elements.push({
        tag: "column_set",
        flex_mode: "flow",
        horizontal_spacing: "8px",
        columns: [
          callbackButton(
            "📄 查看全文",
            { kind: "skill_view", name: proposal.name },
            "default",
          ),
          callbackButton(
            "↩️ 撤销回滚",
            { kind: "skill_history", action: "rollback", entryId },
            "danger",
          ),
        ],
      });
    }
  } else if (status === "rejected") {
    headerTitle = `🚫 技能提案已拒绝：${proposal.name}`;
    headerTemplate = "grey";
    elements.push({ tag: "hr" });
    elements.push({ tag: "markdown", content: "**❌ 已拒绝**" });
  } else if (status === "rolled_back") {
    headerTitle = `↩️ 技能变更已回滚：${proposal.name}`;
    headerTemplate = "grey";
    elements.push({ tag: "hr" });
    elements.push({ tag: "markdown", content: "**↩️ 已撤销回滚**" });
  } else if (status === "expired") {
    headerTitle = `⌛ 技能提案已过期：${proposal.name}`;
    headerTemplate = "grey";
    elements.push({ tag: "hr" });
    elements.push({ tag: "markdown", content: "**⌛ 已过期或已处理**" });
  }

  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: "plain_text", content: headerTitle.slice(0, 80) },
      template: headerTemplate,
    },
    body: { elements },
  };
}

/**
 * Feishu Card JSON 2.0 notifying that auto-skill applied a clean SKILL.md change.
 */
export function buildSkillAutoAppliedCard({
  entry,
  proposal,
  status = "applied",
  triggerReasonLabelText = "自动沉淀识别",
}) {
  const name = entry?.name ?? proposal?.name ?? "unknown";
  const entryId = entry?.entryId;
  const actionLabel = SKILL_ACTION_ZH[entry?.kind ?? proposal?.action] ?? "更新";
  const rationale = entry?.rationale ?? proposal?.rationale ?? "";

  const elements = [
    {
      tag: "markdown",
      content: [
        `- **操作**: ${actionLabel} \`${name}\``,
        `- **触发**: ${triggerReasonLabelText}`,
        `- **原因**: ${redactSecrets(rationale).replace(/\s+/g, " ").trim()}`,
        entryId ? `- **历史 ID**: \`${entryId}\`` : "",
      ].filter(Boolean).join("\n"),
    },
  ];

  const diffMd = buildDiffSections(
    entry?.before?.files ?? proposal?.before?.files,
    entry?.after?.files ?? proposal?.after?.files,
    2400,
  );
  if (diffMd) {
    elements.push({ tag: "hr" });
    elements.push({ tag: "markdown", content: diffMd });
  }

  let headerTitle = `✨ 已自动沉淀技能：${name}`;
  let headerTemplate = "green";

  if (status === "applied") {
    const buttons = [
      callbackButton("📄 查看全文", { kind: "skill_view", name }, "default"),
    ];
    if (entryId) {
      buttons.push(
        callbackButton(
          "↩️ 一键回滚",
          { kind: "skill_history", action: "rollback", entryId },
          "danger",
        ),
      );
    }
    elements.push({ tag: "hr" });
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: buttons,
    });
    elements.push({
      tag: "markdown",
      content: "<font color='grey'>可通过 `skill_read` 在当前会话立即使用，或执行 `/new` 刷新原生发现。</font>",
    });
  } else {
    headerTitle = `↩️ 已回滚自动沉淀技能：${name}`;
    headerTemplate = "grey";
    elements.push({ tag: "hr" });
    elements.push({ tag: "markdown", content: "**↩️ 该次自动沉淀已回滚**" });
  }

  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: "plain_text", content: headerTitle.slice(0, 80) },
      template: headerTemplate,
    },
    body: { elements },
  };
}

const AUTO_MODE_DISPLAY = {
  propose: "自动提炼·卡片审批",
  auto_md: "自动落盘·可回滚",
  off: "已关闭",
};

/**
 * Feishu Card JSON 2.0 listing installed skills and auto-skill mode controls.
 */
export function buildSkillsListCard({ skills = [], pendingCount = 0, autoMode = "propose" }) {
  const modeLabel = AUTO_MODE_DISPLAY[autoMode] ?? autoMode;
  const elements = [
    {
      tag: "markdown",
      content: `**自动沉淀模式**：\`${modeLabel}\`　|　**已安装技能**：${skills.length}　|　**待审提案**：${pendingCount}`,
    },
    {
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: [
        callbackButton(
          autoMode === "propose" ? "✓ 卡片审批" : "卡片审批",
          { kind: "skill_auto_mode", mode: "propose" },
          autoMode === "propose" ? "primary" : "default",
        ),
        callbackButton(
          autoMode === "auto_md" ? "✓ 自动落盘" : "自动落盘",
          { kind: "skill_auto_mode", mode: "auto_md" },
          autoMode === "auto_md" ? "primary" : "default",
        ),
        callbackButton(
          autoMode === "off" ? "✓ 关闭自动" : "关闭自动",
          { kind: "skill_auto_mode", mode: "off" },
          autoMode === "off" ? "danger" : "default",
        ),
      ],
    },
  ];

  if (pendingCount > 0) {
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: [
        callbackButton(
          `📋 查看待审提案 (${pendingCount})`,
          { kind: "skill_proposals_list" },
          "primary",
        ),
      ],
    });
  }

  elements.push({ tag: "hr" });

  if (!skills.length) {
    elements.push({ tag: "markdown", content: "当前暂无已安装技能。" });
  } else {
    const visible = skills.slice(0, 20);
    const lines = visible.map((s) => {
      const desc = redactSecrets(String(s.description || "无描述")).replace(/\s+/g, " ").slice(0, 80);
      const srcTag = s.source && s.source !== "bot" ? ` _(${s.source})_` : "";
      return `- **\`${s.name}\`**${srcTag}：${desc}`;
    });
    if (skills.length > 20) {
      lines.push(`\n<font color='grey'>共 ${skills.length} 个技能，仅显示前 20 个。</font>`);
    }
    elements.push({ tag: "markdown", content: lines.join("\n") });
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: visible.map((s) =>
        callbackButton(`查看 ${s.name}`.slice(0, 32), { kind: "skill_view", name: s.name }, "default"),
      ),
    });
  }

  elements.push({
    tag: "markdown",
    content: "<font color='grey'>常用命令：`/learn <路径/URL/主题>`、`/skills draft [说明]`、`/skills proposals`、`/skills history`、`/skills audit`</font>",
  });

  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: "plain_text", content: "🧰 技能库与自动沉淀" },
      template: "blue",
    },
    body: { elements },
  };
}

/**
 * Feishu Card JSON 2.0 showing a single skill's details and SKILL.md content.
 */
export function buildSkillDetailCard({ name, content, supportingFiles = [], source = "bot", truncated = false }) {
  const meta = [`- **技能名**: \`${name}\``, `- **来源**: \`${source}\``];
  if (supportingFiles.length) {
    meta.push(`- **配套文件**: ${supportingFiles.map((f) => `\`${f.path || f}\``).join("、")}`);
  }
  const body = truncateText(content || "", 5500);
  const elements = [
    { tag: "markdown", content: meta.join("\n") },
    { tag: "hr" },
    { tag: "markdown", content: safeCodeFence(body, "markdown") },
  ];
  if (truncated) {
    elements.push({
      tag: "markdown",
      content: "<font color='grey'>（SKILL.md 超出单卡显示上限，已截断）</font>",
    });
  }
  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: "plain_text", content: `📄 技能详情：${name}`.slice(0, 80) },
      template: "wathet",
    },
    body: { elements },
  };
}

/**
 * Feishu Card JSON 2.0 listing pending skill proposals.
 */
export function buildSkillProposalsListCard({ proposals = [] }) {
  const elements = [];
  if (!proposals.length) {
    elements.push({ tag: "markdown", content: "当前没有待审技能提案。" });
  } else {
    const visible = proposals.slice(0, 15);
    const lines = visible.map((p) => {
      const actionLabel = SKILL_ACTION_ZH[p.action] ?? p.action;
      const reason = redactSecrets(p.rationale || "").replace(/\s+/g, " ").slice(0, 60);
      return `- \`${p.proposalId}\` · **${actionLabel}** \`${p.name}\` — ${reason}`;
    });
    if (proposals.length > 15) {
      lines.push(`\n<font color='grey'>共 ${proposals.length} 条提案，仅显示前 15 条。</font>`);
    }
    elements.push({ tag: "markdown", content: lines.join("\n") });
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: visible.map((p) =>
        callbackButton(
          `🔍 ${p.proposalId} · ${p.name}`.slice(0, 36),
          { kind: "skill_proposal", action: "show", proposalId: p.proposalId },
          "default",
        ),
      ),
    });
  }
  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: "plain_text", content: `📋 待审技能提案 (${proposals.length})` },
      template: proposals.length ? "purple" : "grey",
    },
    body: { elements },
  };
}

/**
 * Feishu Card JSON 2.0 listing recent skill change history with rollback buttons.
 */
export function buildSkillHistoryCard({ entries = [] }) {
  const elements = [];
  if (!entries.length) {
    elements.push({ tag: "markdown", content: "暂无技能变更记录。" });
  } else {
    const visible = entries.slice(0, 12);
    const lines = visible.map((e) => {
      const kindLabel = SKILL_ACTION_ZH[e.kind] ?? e.kind;
      const ts = String(e.recordedAt || "").replace("T", " ").slice(0, 16);
      const reason = redactSecrets(e.rationale || "").replace(/\s+/g, " ").slice(0, 50);
      return `- \`${e.entryId}\` · **${kindLabel}** \`${e.name}\` (${ts}) — ${reason}`;
    });
    elements.push({ tag: "markdown", content: lines.join("\n") });
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: visible.map((e) =>
        callbackButton(
          `↩️ 回滚 ${e.entryId}`,
          { kind: "skill_history", action: "rollback", entryId: e.entryId },
          "default",
        ),
      ),
    });
  }
  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: "plain_text", content: "🕘 技能变更历史" },
      template: "wathet",
    },
    body: { elements },
  };
}
