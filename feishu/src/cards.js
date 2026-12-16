import { redact, redactSecrets } from "./wanda-core.js";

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

function statusLabel(status, kind) {
  const map = {
    approved: "✅ 已批准",
    denied: "❌ 已拒绝",
    submitted: "✅ 已提交",
    cancelled: "🚫 已取消",
    expired: "⌛ 已过期",
    superseded: "🔄 已替换",
    completed: "✅ 已完成",
  };
  return map[status] ?? (kind === "approval" ? `状态：${status}` : `状态：${status}`);
}

/**
 * Feishu Card JSON 2.0 for Wanda tool permission approvals.
 */
export function buildApprovalCard({ approval, options, locale = "zh" }) {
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
    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      content: `**${statusLabel(approval.status, "approval")}**`,
    });
  } else {
    const columns = options.map(({ option, index }) => {
      const label = redact(option.name, locale).slice(0, 60) || `选项 ${index + 1}`;
      const isReject = /reject|deny|cancel|拒绝|取消/i.test(option.kind || option.name);
      const isAllowOnce = /allow_once|allow/i.test(option.kind || "") && !/always/i.test(option.kind || "");
      return {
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
      };
    });

    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns,
    });
    elements.push({
      tag: "markdown",
      content: `<font color='grey'>也可以发送 /approve 1..${options.length} 进行文本审批</font>`,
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
        ? approval.status === "approved"
          ? "green"
          : "grey"
        : "orange",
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
      content: `**${statusLabel(question.status, "question")}**`,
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
