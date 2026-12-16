import { redact } from "./wanda-core.js";

export const MAX_WEIXIN_TEXT_CHARS = 3800;

const CJK_RE = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;

/**
 * Clean Markdown constructs that WeChat's bot renderer does not render cleanly
 * (H5/H6 headings, inline image tags, CJK italics) while preserving code blocks,
 * inline code, tables, bold, and H1-H4 headings.
 */
export function filterWeixinMarkdown(text) {
  const input = String(text ?? "");
  if (!input) return "";

  const lines = input.split("\n");
  const out = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const trailing = (fenceMatch[2] ?? "").trim();
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && !trailing) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      out.push(line);
      continue;
    }

    if (inFence) {
      out.push(line);
      continue;
    }

    // Strip H5/H6 prefix
    let cleaned = line.replace(/^#{5,6}\s+/, "");

    // Strip markdown images ![alt](url) outside inline code spans
    const segments = cleaned.split(/(`+[^`]*`+)/g);
    cleaned = segments
      .map((seg, idx) => {
        if (idx % 2 === 1) return seg; // inside inline code
        let s = seg.replace(/!\[[^\]]*\]\([^)]*\)/g, "");
        // Strip ***text*** / ___text___ when wrapping CJK
        s = s.replace(/\*\*\*([^*]+)\*\*\*/g, (m, inner) => (CJK_RE.test(inner) ? inner : m));
        s = s.replace(/___([^_]+)___/g, (m, inner) => (CJK_RE.test(inner) ? inner : m));
        // Strip *text* / _text_ when wrapping CJK (avoiding **bold** and snake_case)
        s = s.replace(/(?<!\*)\*(?!\*)([^*\n]+?)(?<!\*)\*(?!\*)/g, (m, inner) =>
          CJK_RE.test(inner) ? inner : m,
        );
        s = s.replace(/(?<!\w)_(?!_)([^_\n]+?)(?<!_)_(?!\w)/g, (m, inner) =>
          CJK_RE.test(inner) ? inner : m,
        );
        return s;
      })
      .join("");

    out.push(cleaned);
  }

  return out.join("\n").replace(/\n{4,}/g, "\n\n\n");
}

/**
 * Split long text into WeChat-friendly chunks while keeping fenced code blocks balanced.
 */
export function splitWeixinText(text, maxChars = MAX_WEIXIN_TEXT_CHARS) {
  const input = String(text ?? "");
  if (!input) return [];
  if (input.length <= maxChars) return [input];

  const chunks = [];
  const lines = input.split("\n");
  let current = "";
  let activeFence = null;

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
      } else if (
        fence.chars[0] === activeFence.chars[0] &&
        fence.chars.length >= activeFence.chars.length &&
        !fence.lang.trim()
      ) {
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

export function formatApprovalPrompt({ approval, options, locale = "zh" }) {
  const lines = ["🔐 权限审批请求"];
  if (approval.bgTaskId) {
    lines.push(`后台任务：${approval.bgTaskId}`);
  }
  const desc = redact(approval.text || "", locale).trim() || "Agent 请求执行需要审批的操作";
  lines.push("", desc, "");
  options.forEach(({ option }, idx) => {
    const label = redact(option.name, locale).slice(0, 80) || `选项 ${idx + 1}`;
    lines.push(`${idx + 1}. ${label}`);
  });
  lines.push("", `请直接回复数字 1~${options.length}，或发送 /approve <序号> 确认。`);
  return lines.join("\n");
}

export function formatQuestionPrompt({ question, locale = "zh" }) {
  const lines = ["💬 Wanda 需要你的确认"];
  const promptText = redact(question.text || "", locale).trim() || "Agent 需要你的输入";
  lines.push("", promptText);

  const form = question.form;
  if (form?.kind === "single" || form?.kind === "multiple") {
    lines.push("");
    form.options.forEach((opt, idx) => {
      const label = redact(opt.label, locale).slice(0, 80) || `选项 ${idx + 1}`;
      lines.push(`${idx + 1}. ${label}`);
    });
    lines.push("");
    if (form.kind === "multiple") {
      lines.push("请回复一个或多个序号（如 1,3）提交，或发送 /answer cancel 取消。");
    } else if (form.other) {
      lines.push(`请回复序号 1~${form.options.length} 或直接发送自定义文字，发送 /answer cancel 取消。`);
    } else {
      lines.push(`请直接回复序号 1~${form.options.length}，或发送 /answer cancel 取消。`);
    }
  } else {
    lines.push("", "请直接发送文字回复，或发送 /answer cancel 取消。");
  }

  return lines.join("\n");
}
