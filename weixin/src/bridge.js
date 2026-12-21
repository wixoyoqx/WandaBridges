import {
  CORE_UPLOAD_DIR_NAME,
  extractOutboundFiles,
  extractSkillProposalDirectives,
  formatUiError,
  log,
  redact,
  redactSecrets,
  singleCardOptions,
  turnText,
} from "./wanda-core.js";
import { TypingStatus, detectImageMimeType, guessMimeFromFilename } from "./ilink-api.js";
import {
  filterWeixinMarkdown,
  formatApprovalPrompt,
  formatFooter,
  formatQuestionPrompt,
  splitWeixinText,
} from "./format.js";
import { createCommandHandler } from "./commands.js";
import { createDailyResetTracker } from "./daily-reset.js";
import { EventDeduplicator, parseWeixinMessage } from "./message-parser.js";

const TYPING_REFRESH_MS = 5_000;

export const WEIXIN_CHANNEL_INSTRUCTIONS = {
  label: "WeChat",
  intro: [
    "You are talking to the user through Wanda, a WeChat (Weixin) personal-chat bot bridge.",
    "Keep formatting clean and readable for WeChat chat bubbles (plain text, headings H1-H4, bold, lists, and fenced code blocks work well; avoid raw HTML and avoid italicizing Chinese text).",
    "When you generate, edit or export final deliverables the user wants to view or receive (especially images, PDFs, or reports), put one directive per file in your final reply:",
    "[[send-file: <path> | optional short caption]]",
    "The bridge removes directive lines from visible text and sends the files directly to WeChat via encrypted CDN: PNG/JPEG/WebP/GIF as image messages, MP4/MOV as video messages, otherwise as file attachments (max 10 files per turn).",
    "Each directive must occupy its own line outside fenced code blocks (``` or ~~~), not a Markdown link. Use absolute paths, ~/... or paths relative to the current session working directory, never file:// URLs.",
    "Send only final artifacts the user requested to view or receive. Never send intermediate drafts, logs, unrequested scripts, or sensitive/credential files.",
  ].join("\n"),
  includeCron: false,
};

function isVideoFilename(name = "") {
  return /\.(mp4|mov)$/i.test(String(name));
}

export function createWeixinBridge(deps) {
  const { config, manager, api, getBackendInfo, getPollStatus } = deps;
  const dedup = new EventDeduplicator();
  const chatChains = new Map();
  const activeTurns = new Map(); // turnId -> { chatKey, userId, baseCwd, startedAt, finished }
  const typingTimers = new Map(); // chatKey -> { userId, timer }
  const approvals = new Map(); // token -> { chatKey, userId, approval, options }
  const questions = new Map(); // token -> { chatKey, userId, question }
  const warnedUnauthorized = new Set();
  let disposed = false;

  const dailyResetTracker = deps.dailyReset ?? createDailyResetTracker({
    dailyReset: config?.weixin?.dailyReset,
    stateFile: config?.core?.stateFile,
    now: deps.now,
    logEvent: (meta) => log("weixin_daily_session_reset", meta),
    logError: (error, meta) =>
      log("weixin_daily_session_reset_error", {
        ...meta,
        error: error instanceof Error ? error.message : String(error),
      }),
  });

  const userIdFromKey = (chatKey) => (chatKey.startsWith("weixin:") ? chatKey.slice("weixin:".length) : chatKey);
  const chatKeyFromUserId = (userId) => `weixin:${userId}`;

  function ordered(chatKey, fn) {
    const prev = chatChains.get(chatKey) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => {
        if (disposed) return undefined;
        return fn();
      });
    const tracked = next.finally(() => {
      if (chatChains.get(chatKey) === tracked) {
        chatChains.delete(chatKey);
      }
    });
    chatChains.set(chatKey, tracked);
    return tracked;
  }

  function startTypingLoop(chatKey, userId) {
    if (!config.weixin.enableTyping || disposed) return;
    stopTypingLoop(chatKey, false);
    void api.sendTyping(userId, TypingStatus.TYPING).catch(() => {});
    const timer = setInterval(() => {
      if (disposed) return;
      void api.sendTyping(userId, TypingStatus.TYPING).catch(() => {});
    }, TYPING_REFRESH_MS);
    timer.unref?.();
    typingTimers.set(chatKey, { userId, timer });
  }

  function stopTypingLoop(chatKey, sendCancel = true) {
    const entry = typingTimers.get(chatKey);
    if (!entry) return;
    clearInterval(entry.timer);
    typingTimers.delete(chatKey);
    if (sendCancel && config.weixin.enableTyping && !disposed) {
      void api.sendTyping(entry.userId, TypingStatus.CANCEL).catch(() => {});
    }
  }

  async function sendFormattedText(userId, text, footer) {
    const filtered = filterWeixinMarkdown(String(text ?? "")).trim();
    const combined = footer ? (filtered ? `${filtered}\n\n—\n${footer}` : footer) : filtered;
    const chunks = splitWeixinText(combined);
    for (const chunk of chunks) {
      await api.sendText(userId, chunk);
    }
  }

  async function sendOutboundFiles(chatKey, userId, requests, truncated, baseCwd) {
    const locale = manager.locale(chatKey);
    const errors = [];
    for (const req of requests) {
      try {
        const prepared = manager.prepareOutboundFile(chatKey, req.rawPath, req.caption, baseCwd);
        if (prepared.kind === "photo") {
          await api.sendImage(userId, prepared.data);
        } else if (isVideoFilename(prepared.filename)) {
          await api.sendVideo(userId, prepared.data);
        } else {
          await api.sendFile(userId, prepared.data, prepared.filename);
        }
        if (prepared.caption) {
          await api.sendText(userId, `📎 ${prepared.filename} — ${prepared.caption}`);
        }
      } catch (error) {
        const reason = error?.code
          ? formatUiError(error, locale)
          : error instanceof Error
            ? error.message
            : String(error);
        errors.push(`- ${req.rawPath}: ${redactSecrets(reason)}`);
      }
    }
    if (truncated > 0) {
      errors.push(`- 另有 ${truncated} 个文件因超过单轮上限未发送。`);
    }
    if (errors.length) {
      await api.sendText(userId, `⚠️ 部分文件发送失败：\n${errors.join("\n")}`);
    }
  }

  function buildTurnFooter(chatKey, startedAt) {
    if (!manager.footerEnabled(chatKey)) return undefined;
    const snap = manager.snapshot(chatKey);
    const model = snap.options.find((o) => o.id === "model")?.currentValue ?? snap.state.preferredModel;
    const effort = snap.options.find((o) => o.id === "thought_level")?.currentValue ?? snap.state.preferredEffort;
    return formatFooter({
      elapsedMs: Date.now() - startedAt,
      model,
      effort,
      contextUsage: snap.contextUsage,
    });
  }

  function latestPendingApproval(chatKey) {
    const entries = [...approvals.values()].filter(
      (entry) => entry.chatKey === chatKey && !entry.approval.status,
    );
    return entries[entries.length - 1] || null;
  }

  function latestPendingQuestion(chatKey) {
    const entries = [...questions.values()].filter(
      (entry) => entry.chatKey === chatKey && !entry.question.status,
    );
    return entries[entries.length - 1] || null;
  }

  async function approveByIndex(chatKey, index) {
    const target = latestPendingApproval(chatKey);
    if (!target) return false;
    const matched = target.options[index];
    if (!matched) return false;
    return manager.approve(chatKey, target.approval.token, matched.index);
  }

  async function answerQuestionInput(chatKey, rawInput) {
    const input = String(rawInput ?? "").trim();
    if (!input) return { handled: false };

    const target = latestPendingQuestion(chatKey);
    if (!target) {
      if (manager.hasPendingTextQuestion(chatKey)) {
        const ok = await manager.answerQuestionText(chatKey, input);
        return { handled: ok, reply: ok ? "✅ 已提交回复。" : undefined };
      }
      return { handled: false };
    }

    const q = target.question;
    const form = q.form;
    const cbBase = `wx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    if (/^(cancel|取消)$/i.test(input)) {
      const status = await manager.answerQuestion(chatKey, q.token, "cancel", `${cbBase}_c`);
      return {
        handled: status !== "expired" && status !== "invalid",
        reply: status === "expired" ? "该提问已过期。" : "🚫 已取消提问。",
      };
    }

    if (form?.kind === "single") {
      if (/^\d+$/.test(input)) {
        const idx = Number(input) - 1;
        if (idx >= 0 && idx < form.options.length) {
          const status = await manager.answerQuestion(chatKey, q.token, String(idx), `${cbBase}_s`);
          return {
            handled: status === "submitted" || status === "updated",
            reply: status === "submitted" ? `✅ 已选择：${form.options[idx].label}` : undefined,
          };
        }
      }
      if (form.other && manager.hasPendingTextQuestion(chatKey)) {
        const ok = await manager.answerQuestionText(chatKey, input);
        return { handled: ok, reply: ok ? "✅ 已提交自定义回复。" : undefined };
      }
      return { handled: false };
    }

    if (form?.kind === "multiple") {
      const parts = input.split(/[\s,，、]+/).filter(Boolean);
      if (parts.length && parts.every((p) => /^\d+$/.test(p))) {
        const indices = [...new Set(parts.map((p) => Number(p) - 1))];
        if (indices.every((i) => i >= 0 && i < form.options.length)) {
          for (let k = 0; k < indices.length; k++) {
            await manager.answerQuestion(chatKey, q.token, `t:${indices[k]}`, `${cbBase}_t${k}`);
          }
          const status = await manager.answerQuestion(chatKey, q.token, "submit", `${cbBase}_sub`);
          const labels = indices.map((i) => form.options[i].label).join("、");
          return {
            handled: status === "submitted",
            reply: status === "submitted" ? `✅ 已提交选择：${labels}` : undefined,
          };
        }
      }
      return { handled: false };
    }

    if (manager.hasPendingTextQuestion(chatKey)) {
      const ok = await manager.answerQuestionText(chatKey, input);
      return { handled: ok, reply: ok ? "✅ 已提交回复。" : undefined };
    }

    return { handled: false };
  }

  async function finalizeTurn(state, turn, outcome, origin) {
    state.finished = true;

    await ordered(state.chatKey, async () => {
      stopTypingLoop(state.chatKey, true);

      const raw = turnText(turn, false);
      const proposals = extractSkillProposalDirectives(redactSecrets(raw));
      const { text: cleanText, requests, truncated } = extractOutboundFiles(proposals.text);
      const trimmed = cleanText.trim();

      let finalText = trimmed;
      if (outcome === "cancelled") {
        finalText = trimmed ? `${trimmed}\n\n---\n🚫 任务已取消。` : "🚫 任务已取消。";
      } else if (outcome === "failed") {
        const suffix = turn.terminationReason === "authentication_required"
          ? "⚠️ 后端认证已失效，请在服务器上重新登录对应 CLI。"
          : "⚠️ 任务执行失败，请稍后重试或查看服务日志。";
        finalText = trimmed ? `${trimmed}\n\n---\n${suffix}` : suffix;
      } else if (!trimmed) {
        finalText = requests.length ? `✅ 已完成，正在发送 ${requests.length} 个文件…` : "✅ 已完成。";
      }

      const footer = outcome === "completed" && (origin ?? "interactive") === "interactive"
        ? buildTurnFooter(state.chatKey, state.startedAt)
        : undefined;

      try {
        await sendFormattedText(state.userId, finalText, footer);
      } catch (error) {
        log("weixin_final_send_error", { error: error instanceof Error ? error.message : String(error) });
        try {
          await api.sendText(state.userId, finalText.slice(0, 3500));
        } catch {
          // Ignore fallback errors
        }
      }

      if (proposals.proposalIds.length) {
        await api
          .sendText(
            state.userId,
            `💡 Wanda 生成了 ${proposals.proposalIds.length} 条技能提案（${proposals.proposalIds.join(", ")}），可在服务器终端使用 wanda skills proposals 审批。`,
          )
          .catch(() => {});
      }

      if (requests.length || truncated) {
        await sendOutboundFiles(state.chatKey, state.userId, requests, truncated, state.baseCwd);
      }
    });
  }

  const handleSlashCommand = createCommandHandler({
    manager,
    config,
    getBackendInfo,
    getPollStatus,
    sendFormattedText,
    sendOutboundFiles,
    approveByIndex,
    answerQuestionInput,
    dailyReset: dailyResetTracker,
  });

  // Subscribe to all Wanda SessionManager events
  const unsubscribe = manager.onEvent((e) => {
    if (disposed) return;
    const userId = e.chatKey ? userIdFromKey(e.chatKey) : undefined;

    if (e.kind === "turn-start") {
      const state = {
        chatKey: e.chatKey,
        userId,
        turn: e.turn,
        baseCwd: manager.outboundBaseCwd(e.chatKey),
        startedAt: e.turn.startedAt,
        finished: false,
      };
      activeTurns.set(e.turn.turnId, state);
      if (userId) startTypingLoop(e.chatKey, userId);
      return;
    }

    if (e.kind === "turn-update") {
      const state = activeTurns.get(e.turn.turnId);
      if (state) {
        state.turn = e.turn;
      }
      return;
    }

    if (e.kind === "turn-end") {
      const state = activeTurns.get(e.turn.turnId);
      activeTurns.delete(e.turn.turnId);
      if (state) {
        void finalizeTurn(state, e.turn, e.outcome, e.origin);
      } else if (e.chatKey) {
        stopTypingLoop(e.chatKey, true);
      }
      return;
    }

    if (e.kind === "approval") {
      const a = e.approval;
      const options = singleCardOptions(a.request);
      approvals.set(a.token, { chatKey: e.chatKey, userId, approval: a, options });
      void ordered(e.chatKey, async () => {
        if (a.status) return;
        const prompt = formatApprovalPrompt({ approval: a, options, locale: manager.locale(e.chatKey) });
        await sendFormattedText(userId, prompt);
      }).catch((error) => log("weixin_approval_send_error", { error: String(error) }));
      return;
    }

    if (e.kind === "approval-end") {
      approvals.delete(e.approval.token);
      return;
    }

    if (e.kind === "question") {
      const q = e.question;
      questions.set(q.token, { chatKey: e.chatKey, userId, question: q });
      void ordered(e.chatKey, async () => {
        if (q.status) return;
        const prompt = formatQuestionPrompt({ question: q, locale: manager.locale(e.chatKey) });
        await sendFormattedText(userId, prompt);
      }).catch((error) => log("weixin_question_send_error", { error: String(error) }));
      return;
    }

    if (e.kind === "question-update") {
      const record = questions.get(e.question.token);
      if (record) record.question = e.question;
      return;
    }

    if (e.kind === "question-end") {
      questions.delete(e.question.token);
      return;
    }

    if (e.kind === "async-output") {
      const baseCwd = manager.outboundBaseCwd(e.chatKey);
      const proposals = extractSkillProposalDirectives(redactSecrets(e.text));
      const { text: cleanText, requests, truncated } = extractOutboundFiles(proposals.text);
      void ordered(e.chatKey, async () => {
        if (cleanText.trim()) {
          await sendFormattedText(userId, cleanText.trim());
        }
        if (requests.length || truncated) {
          await sendOutboundFiles(e.chatKey, userId, requests, truncated, baseCwd);
        }
      }).catch((error) => log("weixin_async_output_error", { error: String(error) }));
      return;
    }

    if (e.kind === "bg-done") {
      const baseCwd = manager.outboundBaseCwd(e.chatKey);
      const { text: cleanText, requests, truncated } = extractOutboundFiles(redactSecrets(e.result.text || ""));
      const header = e.result.outcome === "completed"
        ? `✅ 后台任务完成 (${e.task.id})`
        : `⚠️ 后台任务结束 (${e.task.id}: ${e.result.outcome})`;
      const body = cleanText.trim() || `任务 ${e.task.id} 已结束（${e.result.outcome}）。`;
      void ordered(e.chatKey, async () => {
        await sendFormattedText(userId, `${header}\n\n${body}`);
        if (requests.length || truncated) {
          await sendOutboundFiles(e.chatKey, userId, requests, truncated, baseCwd);
        }
      }).catch((error) => log("weixin_bg_done_error", { error: String(error) }));
      return;
    }

    if (e.kind === "queue-dispatched") {
      void ordered(e.chatKey, () =>
        api.sendText(userId, `▶️ 开始执行队列任务：${e.item.preview}（剩余 ${e.remaining} 条）`),
      ).catch(() => {});
      return;
    }

    if (e.kind === "queue-paused") {
      void ordered(e.chatKey, () =>
        api.sendText(userId, `⏸️ 队列已暂停（剩余 ${e.count} 条）。发送 /queue resume 继续执行。`),
      ).catch(() => {});
      return;
    }

    if (e.kind === "context-warning") {
      const pct = e.usage.percent.toFixed(0);
      void ordered(e.chatKey, () =>
        api.sendText(userId, `⚠️ 当前会话上下文已占用 ${pct}%，建议适时使用 /compact 压缩或 /new 开启新会话。`),
      ).catch(() => {});
      return;
    }

    if (e.kind === "rate-limit-detected") {
      void ordered(e.chatKey, () =>
        api.sendText(userId, "⚠️ 检测到上游模型触发限流，请稍后再试或使用 /model 切换模型。"),
      ).catch(() => {});
      return;
    }

    if (e.kind === "notice") {
      const noticeText = redact(String(e.code), manager.locale(e.chatKey));
      log("weixin_bridge_notice", { code: noticeText });
    }
  });

  async function processInboundMessage(parsed) {
    const { userId, text, quote, images, files } = parsed;
    const chatKey = chatKeyFromUserId(userId);

    // 1. Slash command handling
    if (text && text.startsWith("/") && !images.length && !files.length) {
      const handled = await handleSlashCommand({ chatKey, userId, text });
      if (handled) return;
    }

    // 2. Direct reply to pending approval (e.g. "1", "2")
    if (text && !images.length && !files.length && /^\d+$/.test(text.trim())) {
      const pendingApp = latestPendingApproval(chatKey);
      if (pendingApp) {
        const idx = Number(text.trim()) - 1;
        if (idx >= 0 && idx < pendingApp.options.length) {
          const ok = await approveByIndex(chatKey, idx);
          if (ok) {
            await api.sendText(userId, `✅ 已提交审批：${pendingApp.options[idx].option.name}`);
            return;
          }
        }
      }
    }

    // 3. Direct reply to pending Wanda elicitation question
    if (text && !images.length && !files.length && (latestPendingQuestion(chatKey) || manager.hasPendingTextQuestion(chatKey))) {
      const res = await answerQuestionInput(chatKey, text);
      if (res.handled) {
        if (res.reply) {
          await api.sendText(userId, res.reply);
        }
        return;
      }
    }

    // 4. Show immediate typing acknowledgement
    startTypingLoop(chatKey, userId);

    // 5. Build prompt with quoted message context if present
    let promptText = text;
    if (quote) {
      promptText = `[引用消息]\n${quote}\n\n${promptText || ""}`.trim();
    }

    // 6. Download & decrypt inbound images and files
    const downloadedImages = [];
    const downloadedDocuments = [];
    const downloadErrors = [];

    for (const img of images) {
      try {
        const data = await api.downloadMedia({
          encryptQueryParam: img.encryptQueryParam,
          fullUrl: img.fullUrl,
          aesKeyHex: img.aesKeyHex,
          aesKeyBase64: img.aesKeyBase64,
          maxBytes: config.weixin.maxInboundBytes,
        });
        downloadedImages.push({
          data,
          mimeType: detectImageMimeType(data),
        });
      } catch (error) {
        downloadErrors.push(`图片下载失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    for (const file of files) {
      try {
        const data = await api.downloadMedia({
          encryptQueryParam: file.encryptQueryParam,
          fullUrl: file.fullUrl,
          aesKeyBase64: file.aesKeyBase64,
          maxBytes: config.weixin.maxInboundBytes,
        });
        downloadedDocuments.push({
          data,
          name: file.fileName,
          mimeType: guessMimeFromFilename(file.fileName),
        });
      } catch (error) {
        downloadErrors.push(`文件 ${file.fileName} 下载失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (downloadErrors.length) {
      await api.sendText(userId, `⚠️ ${downloadErrors.join("\n")}`).catch(() => {});
    }

    if (!promptText && !downloadedImages.length && !downloadedDocuments.length) {
      stopTypingLoop(chatKey, true);
      if (!downloadErrors.length) {
        await api.sendText(userId, "暂不支持此消息类型，请发送文字、语音、图片或文件。");
      }
      return;
    }

    await dailyResetTracker.checkAndReset(chatKey, {
      manager,
      hasPendingInteraction: () =>
        Boolean(
          latestPendingApproval(chatKey) ||
          latestPendingQuestion(chatKey) ||
          manager.hasPendingTextQuestion?.(chatKey),
        ),
      onReset: async ({ notice }) => {
        if (notice) {
          await api.sendText(userId, notice).catch(() => {});
        }
      },
    });

    try {
      if (downloadedImages.length || downloadedDocuments.length) {
        await manager.submitBatch(chatKey, {
          images: downloadedImages,
          documents: downloadedDocuments,
          text: promptText || undefined,
        });
      } else {
        await manager.prompt(chatKey, promptText);
      }
    } catch (error) {
      stopTypingLoop(chatKey, true);
      const locale = manager.locale(chatKey);
      const msg = error?.code
        ? formatUiError(error, locale)
        : error instanceof Error
          ? error.message
          : String(error);
      await sendFormattedText(userId, `⚠️ 发送给 Wanda 失败：${redactSecrets(msg)}`);
    }
  }

  /**
   * Entry point for each WeixinMessage returned by `getupdates`.
   */
  function handleIncomingMessage(rawMsg) {
    const parsed = parseWeixinMessage(rawMsg);
    if (!parsed) return;

    // Ignore bot/system echo messages
    if (!parsed.isUserMessage) return;

    // Deduplicate at-least-once deliveries
    const dedupKey = parsed.messageId ? `mid:${parsed.messageId}` : "";
    if (dedupKey && dedup.isDuplicate(dedupKey)) {
      return;
    }

    // Whitelist check
    const allowed = config.weixin.allowedUserIds;
    if (allowed.size === 0) {
      log("weixin_whitelist_empty_blocked", { userId: parsed.userId });
      if (config.weixin.replyWithUserIdHint && !warnedUnauthorized.has(parsed.userId)) {
        warnedUnauthorized.add(parsed.userId);
        void api
          .sendText(
            parsed.userId,
            [
              "⚠️ Wanda 微信机器人尚未配置访问白名单，已拦截本次消息。",
              `你的微信 ilink_user_id 为：${parsed.userId}`,
              "请将其写入 ~/.wanda/weixin/.env 的 WEIXIN_ALLOWED_USER_IDS 并重启服务（wanda-weixin restart）。",
            ].join("\n"),
            { contextToken: parsed.contextToken || undefined },
          )
          .catch(() => {});
      }
      return;
    }

    if (!allowed.has(parsed.userId)) {
      log("weixin_unauthorized_user", { userId: parsed.userId });
      return;
    }

    // Persist context_token for authorized users so replies & background tasks always have valid context
    if (parsed.contextToken) {
      api.setContextToken(parsed.userId, parsed.contextToken);
    }

    void processInboundMessage(parsed).catch((error) => {
      log("weixin_inbound_unhandled_error", { error: error instanceof Error ? error.message : String(error) });
    });
  }

  function dispose() {
    disposed = true;
    unsubscribe();
    for (const chatKey of [...typingTimers.keys()]) {
      stopTypingLoop(chatKey, false);
    }
    activeTurns.clear();
  }

  return {
    handleIncomingMessage,
    dispose,
    uploadDirName: CORE_UPLOAD_DIR_NAME,
    channelInstructions: WEIXIN_CHANNEL_INSTRUCTIONS,
  };
}
