import {
  CORE_UPLOAD_DIR_NAME,
  SkillProposalService,
  extractOutboundFiles,
  extractSkillProposalDirectives,
  formatUiError,
  listBotSkills,
  log,
  readBotSkill,
  redact,
  redactSecrets,
  singleCardOptions,
  turnText,
} from "./wanda-core.js";
import { createAutoCurator, isAutoSkillMode, triggerReasonLabel } from "./auto-curator.js";
import {
  buildApprovalCard,
  buildProgressMarkdown,
  buildQuestionCard,
  buildReplyCard,
  buildSessionAllowCard,
  buildSkillAutoAppliedCard,
  buildSkillDetailCard,
  buildSkillProposalCard,
  buildSkillProposalsListCard,
  buildSkillsListCard,
  formatFooter,
  splitMarkdown,
} from "./cards.js";
import { createCommandHandler } from "./commands.js";
import { createDailyResetTracker } from "./daily-reset.js";
import { FEISHU_MAX_IMAGE_BYTES } from "./feishu-api.js";
import { EventDeduplicator, parseFeishuMessageEvent } from "./message-parser.js";
import { collectProposalWarnings } from "./skill-curator-mcp.js";

function isFeishuCardResourceRestrictedError(error) {
  if (!error) return false;
  if (error.code === 234043 || error?.response?.data?.code === 234043) {
    return true;
  }
  if (/234043/.test(error instanceof Error ? error.message : String(error))) {
    return true;
  }
  if (error?.response?.data !== undefined) {
    try {
      return /234043/.test(JSON.stringify(error.response.data));
    } catch {
      return false;
    }
  }
  return false;
}

async function downloadQuotedImage(api, qImg, maxBytes) {
  const preferImageKey = Boolean(qImg.msgType === "interactive" || qImg.fromMergeForward);
  if (preferImageKey) {
    if (typeof api.downloadImageByKey === "function") {
      try {
        return await api.downloadImageByKey(qImg.imageKey, maxBytes);
      } catch (primaryError) {
        if (typeof api.downloadMessageResource === "function") {
          return await api.downloadMessageResource(qImg.messageId, qImg.imageKey, "image", maxBytes);
        }
        throw primaryError;
      }
    }
    return api.downloadMessageResource(qImg.messageId, qImg.imageKey, "image", maxBytes);
  }

  try {
    return await api.downloadMessageResource(qImg.messageId, qImg.imageKey, "image", maxBytes);
  } catch (primaryError) {
    if (typeof api.downloadImageByKey === "function") {
      try {
        return await api.downloadImageByKey(qImg.imageKey, maxBytes);
      } catch {
        throw primaryError;
      }
    }
    throw primaryError;
  }
}

export const FEISHU_CHANNEL_INSTRUCTIONS = {
  label: "Feishu",
  intro: [
    "You are talking to the user through Wanda, a Feishu (Lark) private-chat bridge.",
    "When you generate, edit or export final deliverables the user wants to view or receive (especially images, PDFs, or reports), put one directive per file in your final reply:",
    "[[send-file: <path> | optional short caption]]",
    "The bridge removes directive lines from visible text and sends the files directly to Feishu: PNG/JPEG/WebP/GIF up to 10 MB as image messages, otherwise as file messages up to 30 MB per file (max 10 files per turn).",
    "Each directive must occupy its own line outside fenced code blocks (``` or ~~~), not a Markdown link. Use absolute paths, ~/... or paths relative to the current session working directory, never file:// URLs.",
    "Send only final artifacts the user requested to view or receive. Never send intermediate drafts, logs, unrequested scripts, or sensitive/credential files.",
    "Skill Curator MCP (`skill-curator`): prefer `skill_list`, `skill_read`, `skill_search`, `skill_propose`, `skill_proposals`, and `skill_history` over raw shell commands to inspect, search, or propose skills. After `skill_propose` succeeds, output its returned `[[skill-proposal: <id>]]` line outside code fences so Feishu renders a one-click approval card. Use `skill_read` to read newly created or updated skills immediately without waiting for `/new`.",
    "Browser MCP (`browser`): headless Chromium is available via `browser_*` tools (`browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_take_screenshot`, etc.). When saving screenshots to share with the user, save them under `.wanda-browser/<filename>.png` and return them using `[[send-file: .wanda-browser/<filename>.png | optional caption]]`.",
  ].join("\n"),
  includeCron: false,
};

export function createFeishuBridge(deps) {
  const { config, manager, api, getBackendInfo, getWsStatus, childEnv } = deps;
  const dedup = new EventDeduplicator();
  const chatChains = new Map();
  const activeTurns = new Map(); // turnId -> TurnRenderState
  const approvals = new Map(); // token -> { chatKey, chatId, approval, options, messageId, sessionAllowTriggered }
  const sessionAllowSessions = new Map(); // chatKey -> { sessionId, enabledAt, autoApprovedCount, noticeMessageId, revokeReason }
  const questions = new Map(); // token -> { chatKey, chatId, question, messageId }
  const pendingReactions = new Map(); // chatKey -> { messageId, reactionId }
  const lastUserPrompts = new Map(); // chatKey -> string
  const pendingSkillCommands = new Set(); // chatKey
  const warnedUnauthorized = new Set();
  let disposed = false;

  const getSkillOptions = () => {
    if (typeof manager.memoryOptions === "function") return manager.memoryOptions();
    return {
      defaultCwd: config.core.defaultCwd,
      allowedRoots: config.core.allowedCwdRoots ?? [config.core.defaultCwd],
      stateFile: config.core.stateFile,
    };
  };

  const skillProposals = deps.skillProposals ?? (
    config?.core?.stateFile ? new SkillProposalService(getSkillOptions()) : undefined
  );
  const autoCurator = deps.autoCurator ?? (
    skillProposals
      ? createAutoCurator({
          config,
          childEnv: childEnv ?? process.env,
          skillProposals,
          memoryOptions: getSkillOptions,
        })
      : undefined
  );
  const dailyResetTracker = deps.dailyReset ?? createDailyResetTracker({
    dailyReset: config?.feishu?.dailyReset,
    stateFile: config?.core?.stateFile,
    now: deps.now,
    logEvent: (meta) => log("feishu_daily_session_reset", meta),
    logError: (error, meta) =>
      log("feishu_daily_session_reset_error", {
        ...meta,
        error: error instanceof Error ? error.message : String(error),
      }),
  });

  function hasPendingInteractionForChat(chatKey) {
    if (manager.hasPendingTextQuestion?.(chatKey)) return true;
    for (const entry of approvals.values()) {
      if (entry.chatKey === chatKey && !entry.approval?.status) return true;
    }
    for (const entry of questions.values()) {
      if (entry.chatKey === chatKey && !entry.question?.status) return true;
    }
    return false;
  }

  const chatIdFromKey = (chatKey) => (chatKey.startsWith("feishu:") ? chatKey.slice("feishu:".length) : chatKey);
  const chatKeyFromId = (chatId) => `feishu:${chatId}`;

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

  async function sendMarkdown(chatId, markdown, title, template, footer) {
    const chunks = splitMarkdown(markdown);
    let firstMessageId;
    for (let i = 0; i < chunks.length; i++) {
      const msgId = await api.sendCard(
        chatId,
        buildReplyCard({
          markdown: chunks[i],
          title: i === 0 ? title : undefined,
          template,
          footer: i === chunks.length - 1 ? footer : undefined,
        }),
      );
      if (i === 0) firstMessageId = msgId;
    }
    return firstMessageId;
  }

  async function sendOutboundFiles(chatKey, chatId, requests, truncated, baseCwd) {
    const locale = manager.locale(chatKey);
    const errors = [];
    for (const req of requests) {
      try {
        const prepared = manager.prepareOutboundFile(chatKey, req.rawPath, req.caption, baseCwd);
        if (prepared.kind === "photo") {
          await api.sendImage(chatId, prepared.data);
        } else {
          await api.sendFile(chatId, prepared.data, prepared.filename);
        }
        if (prepared.caption) {
          await api.sendText(chatId, `📎 ${prepared.filename} — ${prepared.caption}`);
        }
      } catch (error) {
        const reason = error?.code
          ? formatUiError(error, locale)
          : error instanceof Error
            ? error.message
            : String(error);
        errors.push(`- \`${req.rawPath}\`: ${redactSecrets(reason)}`);
      }
    }
    if (truncated > 0) {
      errors.push(`- 另有 ${truncated} 个文件因超过单轮上限未发送。`);
    }
    if (errors.length) {
      await api.sendText(chatId, `⚠️ 部分文件发送失败：\n${errors.join("\n")}`);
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

  async function clearPendingReaction(chatKey) {
    const pending = pendingReactions.get(chatKey);
    if (!pending) return;
    pendingReactions.delete(chatKey);
    await api.deleteReaction(pending.messageId, pending.reactionId);
  }

  function scheduleStreamRender(state) {
    if (state.finished || state.timer || disposed) return;
    const delay = state.messageId ? config.feishu.streamThrottleMs : 400;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      if (state.finished || disposed) return;
      void ordered(state.chatKey, async () => {
        if (state.finished || disposed) return;
        const text = turnText(state.turn, true);
        const progressMd = buildProgressMarkdown(state.turn, text, Date.now() - state.startedAt);
        if (progressMd === state.lastRendered) return;
        const card = buildReplyCard({ markdown: progressMd });
        try {
          if (!state.messageId) {
            state.messageId = await api.sendCard(state.chatId, card);
          } else {
            await api.patchCard(state.messageId, card);
          }
          state.lastRendered = progressMd;
        } catch (error) {
          log("feishu_stream_render_error", { error: error instanceof Error ? error.message : String(error) });
        }
      });
    }, delay);
  }

  async function sendSkillProposalCards(chatId, ids, options = {}) {
    if (!ids?.length) return;
    const unique = [...new Set(ids)].filter((id) => /^[a-f0-9]{8}$/i.test(id));
    for (const rawId of unique) {
      const id = rawId.toLowerCase();
      if (!skillProposals) {
        await api.sendText(chatId, `💡 生成了技能提案 \`${id}\`，可在服务器终端使用 \`wanda skills proposals\` 审批。`);
        continue;
      }
      const res = skillProposals.show(id);
      if (res.kind === "ok" && res.proposal) {
        const warnings = collectProposalWarnings(res.proposal);
        await api.sendCard(
          chatId,
          buildSkillProposalCard({
            proposal: res.proposal,
            status: "pending",
            warnings,
            sourceLabel: options.sourceLabel,
            downgradedFromAuto: options.downgradedFromAuto,
          }),
        );
      } else {
        await api.sendText(chatId, `⚠️ 技能提案 \`${id}\` 暂不可用或已过期（${res.error || "missing"}）。`);
      }
    }
  }

  function recordToolTrace(state, turn) {
    if (!state || !turn) return;
    state.toolTrace ??= [];
    state.toolIndex ??= new Map();

    const record = (title, status) => {
      const cleanTitle = String(title || "").trim();
      if (!cleanTitle) return;
      const key = cleanTitle;
      // Keep chronological occurrences with bounded size
      if (state.toolTrace.length >= 60) return;
      state.toolTrace.push({ title: cleanTitle, status: status || "completed" });
    };

    if (turn.activeTools?.entries) {
      for (const [id, info] of turn.activeTools.entries()) {
        if (!id || !info?.title) continue;
        state.toolIndex.set(id, { title: info.title, status: info.status || "running" });
      }
    }
    if (Array.isArray(turn.recentTools)) {
      for (const rt of turn.recentTools) {
        const key = `${rt.title}|${rt.status}`;
        if (!state.seenRecentKeys.has(key)) {
          state.seenRecentKeys.add(key);
          record(rt.title, rt.status);
        }
      }
    }
  }

  function finalizeToolTrace(state, turn) {
    const out = Array.isArray(state.toolTrace) ? [...state.toolTrace] : [];
    const totalReported = (Number(turn.completedTools) || 0) + (Number(turn.failedTools) || 0);
    if (out.length < totalReported && state.toolIndex?.size) {
      for (const info of state.toolIndex.values()) {
        if (out.length >= 60) break;
        if (!out.some((item) => item.title === info.title)) {
          out.push({ title: info.title, status: info.status === "failed" ? "failed" : "completed" });
        }
      }
    }
    return out;
  }

  async function finalizeTurn(state, turn, outcome, origin) {
    state.finished = true;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }

    let hadExplicitProposals = false;
    let assistantTextForCurator = "";

    await ordered(state.chatKey, async () => {
      await clearPendingReaction(state.chatKey);

      const raw = turnText(turn, false);
      const proposals = extractSkillProposalDirectives(redactSecrets(raw));
      hadExplicitProposals = proposals.proposalIds.length > 0;
      const { text: cleanText, requests, truncated } = extractOutboundFiles(proposals.text);
      const trimmed = cleanText.trim();
      assistantTextForCurator = trimmed;

      let finalMarkdown = trimmed;
      let title;
      let template;

      if (outcome === "cancelled") {
        finalMarkdown = trimmed ? `${trimmed}\n\n---\n🚫 任务已取消。` : "🚫 任务已取消。";
        template = "grey";
      } else if (outcome === "failed") {
        const suffix = turn.terminationReason === "authentication_required"
          ? "⚠️ 后端认证已失效，请在服务器上重新登录对应 CLI。"
          : "⚠️ 任务执行失败，请稍后重试或查看服务日志。";
        finalMarkdown = trimmed ? `${trimmed}\n\n---\n${suffix}` : suffix;
        template = "red";
      } else if (!trimmed) {
        finalMarkdown = requests.length ? `✅ 已完成，正在发送 ${requests.length} 个文件…` : "✅ 已完成。";
      }

      const footer = outcome === "completed" && (origin ?? "interactive") === "interactive"
        ? buildTurnFooter(state.chatKey, state.startedAt)
        : undefined;

      const chunks = splitMarkdown(finalMarkdown);
      const firstChunk = chunks[0] ?? "✅ 已完成。";
      const firstCard = buildReplyCard({
        markdown: firstChunk,
        title,
        template,
        footer: chunks.length === 1 ? footer : undefined,
      });

      try {
        if (state.messageId) {
          await api.patchCard(state.messageId, firstCard);
        } else {
          state.messageId = await api.sendCard(state.chatId, firstCard);
        }
        for (let i = 1; i < chunks.length; i++) {
          await api.sendCard(
            state.chatId,
            buildReplyCard({
              markdown: chunks[i],
              footer: i === chunks.length - 1 ? footer : undefined,
            }),
          );
        }
      } catch (error) {
        log("feishu_final_send_error", { error: error instanceof Error ? error.message : String(error) });
        // Last-resort plain text fallback
        try {
          await api.sendText(state.chatId, firstChunk.slice(0, 3500));
        } catch {
          // Ignore
        }
      }

      if (proposals.proposalIds.length) {
        await sendSkillProposalCards(state.chatId, proposals.proposalIds);
      }

      if (requests.length || truncated) {
        await sendOutboundFiles(state.chatKey, state.chatId, requests, truncated, state.baseCwd);
      }
    });

    if (autoCurator && !disposed) {
      const turnMeta = {
        outcome,
        origin: origin ?? "interactive",
        hadExplicitProposals,
        isSkillCommand: !!state.isSkillCommand,
        completedTools: Number(turn.completedTools) || 0,
        failedTools: Number(turn.failedTools) || 0,
        steerCount: Number(turn.steerCount) || 0,
        usedSkills: turn.usedSkills ? [...turn.usedSkills] : [],
        userPrompt: state.userPrompt || "",
        assistantText: assistantTextForCurator,
        toolTrace: finalizeToolTrace(state, turn),
      };
      void autoCurator
        .maybeCurate(state.chatKey, turnMeta)
        .then((res) => {
          if (disposed || !res) return undefined;
          if (res.kind === "proposed" && res.proposal) {
            return ordered(state.chatKey, () =>
              api.sendCard(
                state.chatId,
                buildSkillProposalCard({
                  proposal: res.proposal,
                  status: "pending",
                  warnings: res.warnings,
                  sourceLabel: `🤖 自动沉淀识别：${triggerReasonLabel(res.triggerReason)}`,
                  downgradedFromAuto: !!res.downgradedFromAuto,
                }),
              ),
            );
          }
          if (res.kind === "auto_applied" && (res.entry || res.proposal)) {
            return ordered(state.chatKey, () =>
              api.sendCard(
                state.chatId,
                buildSkillAutoAppliedCard({
                  entry: res.entry,
                  proposal: res.proposal,
                  status: "applied",
                  triggerReasonLabelText: triggerReasonLabel(res.triggerReason),
                }),
              ),
            );
          }
          return undefined;
        })
        .catch((error) => {
          log("feishu_auto_curator_send_error", { error: error instanceof Error ? error.message : String(error) });
        });
    }
  }

  function findAllowOnceOption(options) {
    return options.find(({ option }) => option.kind === "allow_once");
  }

  function revokeSessionAllow(chatKey, { expectedSessionId, patchMessageId, reason = "manual" } = {}) {
    const entry = sessionAllowSessions.get(chatKey);
    if (!entry || (expectedSessionId && entry.sessionId !== expectedSessionId)) {
      if (patchMessageId) {
        void ordered(chatKey, () =>
          api.patchCard(
            patchMessageId,
            buildSessionAllowCard({
              sessionId: expectedSessionId || "",
              active: false,
              autoApprovedCount: 0,
              reason,
            }),
          ),
        ).catch((error) => log("feishu_session_allow_patch_error", { error: String(error) }));
      }
      return false;
    }

    entry.revokeReason = reason;
    sessionAllowSessions.delete(chatKey);
    const targetMsgId = patchMessageId || entry.noticeMessageId;
    if (targetMsgId) {
      void ordered(chatKey, () =>
        api.patchCard(
          targetMsgId,
          buildSessionAllowCard({
            sessionId: entry.sessionId,
            active: false,
            autoApprovedCount: entry.autoApprovedCount,
            reason,
          }),
        ),
      ).catch((error) => log("feishu_session_allow_patch_error", { error: String(error) }));
    }
    return true;
  }

  function getSessionAllowStatus(chatKey) {
    const entry = sessionAllowSessions.get(chatKey);
    if (!entry) return null;
    const activeSessionId = manager.snapshot?.(chatKey)?.state?.activeSessionId;
    if (activeSessionId && activeSessionId !== entry.sessionId) {
      revokeSessionAllow(chatKey, { reason: "session_changed" });
      return null;
    }
    return {
      active: true,
      sessionId: entry.sessionId,
      enabledAt: entry.enabledAt,
      autoApprovedCount: entry.autoApprovedCount,
    };
  }

  function sendSessionAllowNoticeCard(chatKey, chatId, entry) {
    void ordered(chatKey, async () => {
      if (sessionAllowSessions.get(chatKey) !== entry) return;
      const msgId = await api.sendCard(
        chatId,
        buildSessionAllowCard({ sessionId: entry.sessionId, active: true }),
      );
      if (sessionAllowSessions.get(chatKey) === entry) {
        entry.noticeMessageId = msgId;
      } else if (msgId) {
        await api.patchCard(
          msgId,
          buildSessionAllowCard({
            sessionId: entry.sessionId,
            active: false,
            autoApprovedCount: entry.autoApprovedCount,
            reason: entry.revokeReason || "manual",
          }),
        );
      }
    }).catch((error) => log("feishu_session_allow_notice_error", { error: String(error) }));
  }

  async function activateSessionAllowForApproval(chatKey, chatId, { token, index, sessionId }) {
    const record = approvals.get(token);
    if (record && record.chatKey !== chatKey) {
      return { ok: false, toastType: "warning", message: "无权操作该审批" };
    }
    if (record?.approval?.bgTaskId) {
      return { ok: false, toastType: "warning", message: "后台任务不支持开启本会话自动放行" };
    }
    const allowIndex = record ? findAllowOnceOption(record.options)?.index : Number(index);
    const targetSessionId = record?.approval?.sessionId || (typeof sessionId === "string" ? sessionId : "");
    if (!targetSessionId || !Number.isInteger(allowIndex)) {
      return { ok: false, toastType: "warning", message: "无法开启本会话放行：审批信息不完整" };
    }

    const prevEntry = sessionAllowSessions.get(chatKey);
    const alreadyActiveForSameSession = prevEntry?.sessionId === targetSessionId;
    const createdEntry = alreadyActiveForSameSession
      ? undefined
      : {
          sessionId: targetSessionId,
          enabledAt: Date.now(),
          autoApprovedCount: 0,
          noticeMessageId: undefined,
          revokeReason: undefined,
        };
    if (createdEntry) {
      sessionAllowSessions.set(chatKey, createdEntry);
    }
    if (record) {
      record.sessionAllowTriggered = true;
    }

    let ok = false;
    try {
      ok = await manager.approve(chatKey, token, allowIndex);
    } catch (error) {
      if (record && !record.approval.status) record.sessionAllowTriggered = false;
      if (createdEntry && sessionAllowSessions.get(chatKey) === createdEntry) {
        if (prevEntry) sessionAllowSessions.set(chatKey, prevEntry);
        else sessionAllowSessions.delete(chatKey);
      }
      throw error;
    }

    if (!ok) {
      if (record && !record.approval.status) record.sessionAllowTriggered = false;
      if (createdEntry && sessionAllowSessions.get(chatKey) === createdEntry) {
        if (prevEntry) sessionAllowSessions.set(chatKey, prevEntry);
        else sessionAllowSessions.delete(chatKey);
      }
      return { ok: false, toastType: "warning", message: "该审批已过期或已处理" };
    }

    if (createdEntry && prevEntry && prevEntry.sessionId !== targetSessionId && prevEntry.noticeMessageId) {
      prevEntry.revokeReason = "session_changed";
      void ordered(chatKey, () =>
        api.patchCard(
          prevEntry.noticeMessageId,
          buildSessionAllowCard({
            sessionId: prevEntry.sessionId,
            active: false,
            autoApprovedCount: prevEntry.autoApprovedCount,
            reason: "session_changed",
          }),
        ),
      ).catch((error) => log("feishu_session_allow_patch_error", { error: String(error) }));
    }

    const pendingOthers = [...approvals.values()].filter(
      (entry) =>
        entry.chatKey === chatKey &&
        !entry.approval.status &&
        !entry.approval.bgTaskId &&
        entry.approval.sessionId === targetSessionId &&
        entry.approval.token !== token,
    );
    for (const entry of pendingOthers) {
      if (sessionAllowSessions.get(chatKey)?.sessionId !== targetSessionId) break;
      const opt = findAllowOnceOption(entry.options);
      if (!opt) continue;
      entry.sessionAllowTriggered = true;
      try {
        const drained = await manager.approve(chatKey, entry.approval.token, opt.index);
        if (drained) {
          const current = sessionAllowSessions.get(chatKey);
          if (current?.sessionId === targetSessionId) {
            current.autoApprovedCount += 1;
          }
        } else if (!entry.approval.status) {
          entry.sessionAllowTriggered = false;
        }
      } catch (error) {
        if (!entry.approval.status) entry.sessionAllowTriggered = false;
        log("feishu_session_allow_drain_error", { error: String(error) });
      }
    }

    if (createdEntry && sessionAllowSessions.get(chatKey) === createdEntry) {
      sendSessionAllowNoticeCard(chatKey, chatId, createdEntry);
    }

    return {
      ok: true,
      toastType: "success",
      message: alreadyActiveForSameSession ? "已批准（本会话自动放行已开启）" : "已批准并开启本会话自动放行",
    };
  }

  async function enableSessionAllowFromCommand(chatKey, chatId) {
    const entries = [...approvals.values()].filter(
      (entry) => entry.chatKey === chatKey && !entry.approval.status && !entry.approval.bgTaskId,
    );
    const target = entries[entries.length - 1];
    if (target) {
      return activateSessionAllowForApproval(chatKey, chatId, {
        token: target.approval.token,
        index: findAllowOnceOption(target.options)?.index,
        sessionId: target.approval.sessionId,
      });
    }
    const activeSessionId = manager.snapshot?.(chatKey)?.state?.activeSessionId;
    if (!activeSessionId) {
      return { ok: false, message: "当前尚无活跃会话，请先发消息建立会话后再启用。" };
    }
    const existing = sessionAllowSessions.get(chatKey);
    if (existing?.sessionId === activeSessionId) {
      return { ok: true, alreadyActive: true, message: "当前会话已开启 Session Allow。" };
    }
    if (existing) {
      revokeSessionAllow(chatKey, { reason: "session_changed" });
    }
    const entry = {
      sessionId: activeSessionId,
      enabledAt: Date.now(),
      autoApprovedCount: 0,
      noticeMessageId: undefined,
      revokeReason: undefined,
    };
    sessionAllowSessions.set(chatKey, entry);
    sendSessionAllowNoticeCard(chatKey, chatId, entry);
    return {
      ok: true,
      proactive: true,
      message: "已为当前会话开启 Session Allow（自动放行后续前台审批）。",
    };
  }

  async function approveByIndex(chatKey, index) {
    const entries = [...approvals.values()].filter(
      (entry) => entry.chatKey === chatKey && !entry.approval.status,
    );
    const target = entries[entries.length - 1];
    if (!target) return false;
    const matched = target.options[index];
    if (!matched) return false;
    return manager.approve(chatKey, target.approval.token, matched.index);
  }

  const handleSlashCommand = createCommandHandler({
    manager,
    api,
    config,
    getBackendInfo,
    getWsStatus,
    sendMarkdown,
    sendOutboundFiles,
    approveByIndex,
    sessionAllow: {
      getStatus: getSessionAllowStatus,
      enableFromCommand: enableSessionAllowFromCommand,
      revoke: (chatKey, reason) => revokeSessionAllow(chatKey, { reason }),
    },
    skillProposals,
    autoCurator,
    dailyReset: dailyResetTracker,
    sendSkillProposalCards,
    getSkillOptions,
    markSkillCommand: (chatKey) => pendingSkillCommands.add(chatKey),
  });

  // Subscribe to all Wanda SessionManager bridge events
  const unsubscribe = manager.onEvent((e) => {
    if (disposed) return;

    const chatId = e.chatKey ? chatIdFromKey(e.chatKey) : undefined;

    if (e.kind === "turn-start") {
      const isSkillCommand = pendingSkillCommands.delete(e.chatKey);
      const state = {
        chatKey: e.chatKey,
        chatId,
        turn: e.turn,
        baseCwd: manager.outboundBaseCwd(e.chatKey),
        startedAt: e.turn.startedAt,
        messageId: undefined,
        lastRendered: "",
        timer: undefined,
        finished: false,
        userPrompt: lastUserPrompts.get(e.chatKey) || "",
        isSkillCommand,
        toolTrace: [],
        toolIndex: new Map(),
        seenRecentKeys: new Set(),
      };
      recordToolTrace(state, e.turn);
      activeTurns.set(e.turn.turnId, state);
      scheduleStreamRender(state);
      return;
    }

    if (e.kind === "turn-update") {
      const state = activeTurns.get(e.turn.turnId);
      if (state) {
        state.turn = e.turn;
        recordToolTrace(state, e.turn);
        scheduleStreamRender(state);
      }
      return;
    }

    if (e.kind === "turn-end") {
      const state = activeTurns.get(e.turn.turnId);
      activeTurns.delete(e.turn.turnId);
      if (state) {
        void finalizeTurn(state, e.turn, e.outcome, e.origin);
      }
      return;
    }

    if (e.kind === "approval") {
      const a = e.approval;
      const options = singleCardOptions(a.request);
      const allowOnce = findAllowOnceOption(options);
      if (!a.bgTaskId) {
        const sessionAllow = sessionAllowSessions.get(e.chatKey);
        if (sessionAllow && sessionAllow.sessionId !== a.sessionId) {
          revokeSessionAllow(e.chatKey, { reason: "session_changed" });
        } else if (sessionAllow && sessionAllow.sessionId === a.sessionId && allowOnce) {
          void Promise.resolve()
            .then(() => manager.approve(e.chatKey, a.token, allowOnce.index))
            .then((ok) => {
              if (ok && sessionAllowSessions.get(e.chatKey) === sessionAllow) {
                sessionAllow.autoApprovedCount += 1;
                log("feishu_session_allow_auto_approve", {
                  chatKey: e.chatKey,
                  sessionId: a.sessionId,
                  token: a.token,
                  count: sessionAllow.autoApprovedCount,
                });
              }
            })
            .catch((error) => {
              log("feishu_session_allow_auto_approve_error", { error: String(error) });
            });
          return;
        }
      }
      const record = {
        chatKey: e.chatKey,
        chatId,
        approval: a,
        options,
        messageId: undefined,
        sessionAllowTriggered: false,
      };
      approvals.set(a.token, record);
      void ordered(e.chatKey, async () => {
        if (a.status) return;
        const card = buildApprovalCard({ approval: a, options, locale: manager.locale(e.chatKey) });
        record.messageId = await api.sendCard(chatId, card);
        if (a.status && record.messageId) {
          await api.patchCard(
            record.messageId,
            buildApprovalCard({
              approval: a,
              options,
              locale: manager.locale(e.chatKey),
              sessionAllowTriggered: Boolean(record.sessionAllowTriggered),
            }),
          );
        }
      }).catch((error) => log("feishu_approval_send_error", { error: String(error) }));
      return;
    }

    if (e.kind === "approval-end") {
      const record = approvals.get(e.approval.token);
      if (!record) return;
      record.approval = e.approval;
      void ordered(e.chatKey, async () => {
        if (record.messageId) {
          await api.patchCard(
            record.messageId,
            buildApprovalCard({
              approval: record.approval,
              options: record.options,
              locale: manager.locale(e.chatKey),
              sessionAllowTriggered: Boolean(record.sessionAllowTriggered),
            }),
          );
        }
        approvals.delete(e.approval.token);
      }).catch((error) => log("feishu_approval_patch_error", { error: String(error) }));
      return;
    }

    if (e.kind === "chat-deleted") {
      sessionAllowSessions.delete(e.chatKey);
      return;
    }

    if (e.kind === "question" || e.kind === "question-update" || e.kind === "question-end") {
      const q = e.question;
      let record = questions.get(q.token);
      if (!record) {
        record = { chatKey: e.chatKey, chatId, question: q, messageId: undefined };
        questions.set(q.token, record);
      } else {
        record.question = q;
      }
      void ordered(e.chatKey, async () => {
        const card = buildQuestionCard({ question: record.question, locale: manager.locale(e.chatKey) });
        if (!record.messageId) {
          if (record.question.status) return;
          record.messageId = await api.sendCard(chatId, card);
        } else {
          await api.patchCard(record.messageId, card);
        }
        if (e.kind === "question-end") {
          questions.delete(q.token);
        }
      }).catch((error) => log("feishu_question_error", { error: String(error) }));
      return;
    }

    if (e.kind === "async-output") {
      const baseCwd = manager.outboundBaseCwd(e.chatKey);
      const proposals = extractSkillProposalDirectives(redactSecrets(e.text));
      const { text: cleanText, requests, truncated } = extractOutboundFiles(proposals.text);
      void ordered(e.chatKey, async () => {
        if (cleanText.trim()) {
          await sendMarkdown(chatId, cleanText.trim());
        }
        if (proposals.proposalIds.length) {
          await sendSkillProposalCards(chatId, proposals.proposalIds);
        }
        if (requests.length || truncated) {
          await sendOutboundFiles(e.chatKey, chatId, requests, truncated, baseCwd);
        }
      }).catch((error) => log("feishu_async_output_error", { error: String(error) }));
      return;
    }

    if (e.kind === "bg-done") {
      const baseCwd = manager.outboundBaseCwd(e.chatKey);
      const { text: cleanText, requests, truncated } = extractOutboundFiles(redactSecrets(e.result.text || ""));
      const title = e.result.outcome === "completed"
        ? `✅ 后台任务完成 (${e.task.id})`
        : `⚠️ 后台任务结束 (${e.task.id}: ${e.result.outcome})`;
      void ordered(e.chatKey, async () => {
        await sendMarkdown(
          chatId,
          cleanText.trim() || `任务 \`${e.task.id}\` 已结束（${e.result.outcome}）。`,
          title,
          e.result.outcome === "completed" ? "green" : "orange",
        );
        if (requests.length || truncated) {
          await sendOutboundFiles(e.chatKey, chatId, requests, truncated, baseCwd);
        }
      }).catch((error) => log("feishu_bg_done_error", { error: String(error) }));
      return;
    }

    if (e.kind === "queue-dispatched") {
      void ordered(e.chatKey, () =>
        api.sendText(chatId, `▶️ 开始执行队列任务：${e.item.preview}（剩余 ${e.remaining} 条）`),
      ).catch(() => {});
      return;
    }

    if (e.kind === "queue-paused") {
      void ordered(e.chatKey, () =>
        api.sendText(chatId, `⏸️ 队列已暂停（剩余 ${e.count} 条）。发送 \`/queue resume\` 继续执行。`),
      ).catch(() => {});
      return;
    }

    if (e.kind === "context-warning") {
      const pct = e.usage.percent.toFixed(0);
      void ordered(e.chatKey, () =>
        api.sendText(chatId, `⚠️ 当前会话上下文已占用 ${pct}%，建议适时使用 \`/compact\` 压缩或 \`/new\` 开启新会话。`),
      ).catch(() => {});
      return;
    }

    if (e.kind === "rate-limit-detected") {
      void ordered(e.chatKey, () =>
        api.sendText(chatId, "⚠️ 检测到上游模型触发限流，请稍后再试或使用 `/model` 切换模型。"),
      ).catch(() => {});
      return;
    }

    if (e.kind === "notice") {
      const noticeText = redact(String(e.code), manager.locale(e.chatKey));
      log("feishu_bridge_notice", { code: noticeText });
    }
  });

  async function processInboundMessage(parsed) {
    const { chatId, openId, messageId, parentId, text, images, files } = parsed;
    const chatKey = chatKeyFromId(chatId);

    // 1. Slash command handling
    if (text && text.startsWith("/") && !images.length && !files.length) {
      const handled = await handleSlashCommand({ chatKey, chatId, openId, text, messageId });
      if (handled) return;
    }

    // 2. If there is a pending text question from Wanda, answer it directly
    if (text && !images.length && !files.length && manager.hasPendingTextQuestion(chatKey)) {
      const answered = await manager.answerQuestionText(chatKey, text);
      if (answered) return;
    }

    // 3. Add best-effort OnIt reaction for immediate acknowledgement
    const reactionId = await api.addReaction(messageId, "OnIt");
    if (reactionId) {
      pendingReactions.set(chatKey, { messageId, reactionId });
    }

    // 4. Fetch quoted parent message context if replying
    let promptText = text;
    let quotedText;
    let quotedImages = [];
    let quotedImagesTruncated = 0;
    if (parentId) {
      if (typeof api.getMessageContext === "function") {
        const ctx = await api.getMessageContext(parentId);
        quotedText = ctx?.text;
        quotedImages = Array.isArray(ctx?.images) ? ctx.images : [];
        quotedImagesTruncated = Number(ctx?.truncatedImages) || 0;
      } else if (typeof api.getMessageSnippet === "function") {
        quotedText = await api.getMessageSnippet(parentId);
      }
      if (quotedText) {
        promptText = `[引用消息]\n${quotedText}\n\n${promptText || ""}`.trim();
      }
    }

    // 5. Download inbound images & files
    const downloadedImages = [];
    const downloadedDocuments = [];
    const downloadErrors = [];
    const seenImageKeys = new Set();
    let totalImageBytes = 0;
    const imageBatchLimit = FEISHU_MAX_IMAGE_BYTES;

    for (const img of images) {
      if (!img?.imageKey || seenImageKeys.has(img.imageKey)) continue;
      const remaining = imageBatchLimit - totalImageBytes;
      if (remaining <= 0) {
        downloadErrors.push("已跳过部分图片：本轮图片总大小已达 10 MB 上限。");
        break;
      }
      seenImageKeys.add(img.imageKey);
      const maxBytes = config.feishu.maxInboundBytes
        ? Math.min(config.feishu.maxInboundBytes, remaining)
        : remaining;
      try {
        const res = await api.downloadMessageResource(messageId, img.imageKey, "image", maxBytes);
        if (res.data.byteLength > remaining) {
          throw new Error("本轮图片总大小超过 10 MB 上限");
        }
        downloadedImages.push({
          data: res.data,
          mimeType: res.mimeType || "image/png",
        });
        totalImageBytes += res.data.byteLength;
      } catch (error) {
        downloadErrors.push(`图片下载失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    let downloadedQuotedImages = 0;
    let warnedCardRestriction = false;
    for (const qImg of quotedImages) {
      if (!qImg?.imageKey || seenImageKeys.has(qImg.imageKey)) continue;
      const remaining = imageBatchLimit - totalImageBytes;
      if (remaining <= 0) {
        downloadErrors.push("已跳过部分引用消息图片：本轮图片总大小已达 10 MB 上限。");
        break;
      }
      const maxBytes = config.feishu.maxInboundBytes
        ? Math.min(config.feishu.maxInboundBytes, remaining)
        : remaining;
      try {
        const res = await downloadQuotedImage(api, qImg, maxBytes);
        if (res.data.byteLength > remaining) {
          throw new Error("本轮图片总大小超过 10 MB 上限");
        }
        seenImageKeys.add(qImg.imageKey);
        downloadedImages.push({
          data: res.data,
          mimeType: res.mimeType || "image/png",
        });
        totalImageBytes += res.data.byteLength;
        downloadedQuotedImages += 1;
      } catch (error) {
        log("feishu_quoted_image_download_failed", {
          parentId,
          targetMessageId: qImg.messageId,
          imageKey: qImg.imageKey,
          msgType: qImg.msgType,
          error: error instanceof Error ? error.message : String(error),
        });
        if (qImg.msgType === "interactive" || qImg.fromMergeForward || isFeishuCardResourceRestrictedError(error)) {
          if (!warnedCardRestriction) {
            warnedCardRestriction = true;
            downloadErrors.push("引用卡片/合并转发消息中的图片受飞书开放平台接口限制（错误码 234043）无法直接下载，请将图片单独转发或重新发送。");
          }
        } else {
          downloadErrors.push(`引用图片下载失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    if (quotedImagesTruncated > 0) {
      downloadErrors.push(`引用消息包含过多图片，仅自动下载前 ${quotedImages.length} 张（略过 ${quotedImagesTruncated} 张）。`);
    }

    if (downloadedQuotedImages > 0 && !quotedText) {
      const quotedTag = `[引用消息包含 ${downloadedQuotedImages} 张图片]`;
      promptText = promptText ? `${quotedTag}\n\n${promptText}` : quotedTag;
    }

    for (const file of files) {
      try {
        const res = await api.downloadMessageResource(
          messageId,
          file.fileKey,
          file.resourceType || "file",
          config.feishu.maxInboundBytes,
        );
        downloadedDocuments.push({
          data: res.data,
          name: file.fileName,
          mimeType: res.mimeType || "application/octet-stream",
        });
      } catch (error) {
        downloadErrors.push(`文件 ${file.fileName} 下载失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (downloadErrors.length) {
      await api.sendText(chatId, `⚠️ ${downloadErrors.join("\n")}`);
    }

    if (!promptText && !downloadedImages.length && !downloadedDocuments.length) {
      await clearPendingReaction(chatKey);
      if (!downloadErrors.length) {
        await api.sendText(chatId, "暂不支持此消息类型，请发送文字、富文本、图片或文件。");
      }
      return;
    }

    if (promptText) {
      lastUserPrompts.set(chatKey, promptText);
    }

    await dailyResetTracker.checkAndReset(chatKey, {
      manager,
      hasPendingInteraction: () => hasPendingInteractionForChat(chatKey),
      onReset: async ({ notice }) => {
        revokeSessionAllow(chatKey, { reason: "session_changed" });
        if (notice) {
          await api.sendText(chatId, notice).catch(() => {});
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
      await clearPendingReaction(chatKey);
      const locale = manager.locale(chatKey);
      const msg = error?.code
        ? formatUiError(error, locale)
        : error instanceof Error
          ? error.message
          : String(error);
      await sendMarkdown(chatId, `⚠️ 发送给 Wanda 失败：${redactSecrets(msg)}`, "错误", "red");
    }
  }

  /**
   * Feishu `im.message.receive_v1` event handler.
   * Returns immediately after dedup & auth check so Feishu never times out or retries.
   */
  function handleMessageEvent(data) {
    const parsed = parseFeishuMessageEvent(data);
    if (!parsed) return;

    // Ignore non-user / bot messages
    if (parsed.senderType !== "user") return;

    // Deduplicate Feishu at-least-once deliveries
    if (dedup.isDuplicate(`msg:${parsed.eventId}`) || dedup.isDuplicate(`mid:${parsed.messageId}`)) {
      return;
    }

    // Chat scope check: private chat only by default
    if (parsed.chatType !== "p2p") {
      if (!config.feishu.allowGroup) return;
      // In group chat, require an @mention
      if (!parsed.mentions.length) return;
    }

    // Whitelist check
    const allowed = config.feishu.allowedOpenIds;
    if (allowed.size === 0) {
      log("feishu_whitelist_empty_blocked", { openId: parsed.openId, chatId: parsed.chatId });
      if (config.feishu.replyWithOpenIdHint && parsed.openId && !warnedUnauthorized.has(parsed.openId)) {
        warnedUnauthorized.add(parsed.openId);
        void api
          .sendText(
            parsed.chatId,
            [
              "⚠️ Wanda 飞书机器人尚未配置访问白名单，已拦截本次消息。",
              `你的飞书 open_id 为：${parsed.openId}`,
              "请将其写入 ~/.wanda/feishu/.env 的 FEISHU_ALLOWED_OPEN_IDS 并重启服务（wanda-feishu restart）。",
            ].join("\n"),
          )
          .catch(() => {});
      }
      return;
    }

    if (!parsed.openId || !allowed.has(parsed.openId)) {
      log("feishu_unauthorized_user", { openId: parsed.openId });
      return;
    }

    void processInboundMessage(parsed).catch((error) => {
      log("feishu_inbound_unhandled_error", { error: error instanceof Error ? error.message : String(error) });
    });
  }

  /**
   * Feishu `card.action.trigger` callback handler.
   */
  async function handleCardAction(data) {
    const openId = data?.operator?.open_id || "";
    const chatId = data?.context?.open_chat_id || data?.open_chat_id || "";
    const openMessageId = data?.context?.open_message_id || data?.open_message_id || "";
    const value = data?.action?.value;

    if (!openId || config.feishu.allowedOpenIds.size === 0 || !config.feishu.allowedOpenIds.has(openId)) {
      return { toast: { type: "warning", content: "无操作权限" } };
    }
    if (!value || typeof value !== "object") {
      return { toast: { type: "info", content: "无效操作" } };
    }

    const chatKey = chatKeyFromId(chatId);

    if (value.kind === "approval") {
      if (value.action === "session_allow") {
        const res = await activateSessionAllowForApproval(chatKey, chatId, {
          token: String(value.token || ""),
          index: value.index,
          sessionId: value.sessionId,
        });
        return {
          toast: {
            type: res.toastType,
            content: res.message,
          },
        };
      }
      const ok = await manager.approve(chatKey, String(value.token || ""), Number(value.index));
      return {
        toast: {
          type: ok ? "success" : "warning",
          content: ok ? "已提交审批" : "该审批已过期或已处理",
        },
      };
    }

    if (value.kind === "session_allow" && value.action === "revoke") {
      const revoked = revokeSessionAllow(chatKey, {
        expectedSessionId: typeof value.sessionId === "string" ? value.sessionId : undefined,
        patchMessageId: openMessageId,
        reason: "manual",
      });
      return {
        toast: {
          type: revoked ? "success" : "info",
          content: revoked ? "已关闭本会话自动放行，恢复默认审批" : "本会话自动放行已关闭或已失效",
        },
      };
    }

    if (value.kind === "question") {
      const callbackId = data?.token || `${Date.now()}:${Math.random()}`;
      const status = await manager.answerQuestion(
        chatKey,
        String(value.token || ""),
        String(value.action || ""),
        String(callbackId),
      );
      const toastMap = {
        submitted: { type: "success", content: "已提交选择" },
        updated: { type: "info", content: "已更新选项" },
        expired: { type: "warning", content: "该提问已过期" },
        invalid: { type: "warning", content: "无效的选项" },
      };
      return { toast: toastMap[status] ?? { type: "info", content: "已处理" } };
    }

    if (value.kind === "config" && value.configId && value.value) {
      try {
        await manager.ensureSession(chatKey);
        await manager.setConfig(chatKey, String(value.configId), String(value.value));
        if (String(value.configId) === "mode") {
          revokeSessionAllow(chatKey, { reason: "mode_changed" });
        }
        void api.sendText(chatId, `✅ 已将 ${value.configId} 切换为：${value.value}`).catch(() => {});
        return { toast: { type: "success", content: `已切换为 ${value.value}` } };
      } catch (error) {
        return {
          toast: {
            type: "error",
            content: error instanceof Error ? error.message.slice(0, 80) : "切换失败",
          },
        };
      }
    }

    if (value.kind === "skill_proposal") {
      if (!skillProposals) {
        return { toast: { type: "warning", content: "技能提案服务未启用" } };
      }
      const proposalId = String(value.proposalId || "").toLowerCase();
      const action = String(value.action || "");
      if (!/^[a-f0-9]{8}$/.test(proposalId)) {
        return { toast: { type: "warning", content: "无效的提案 ID" } };
      }

      if (action === "show") {
        void ordered(chatKey, () => sendSkillProposalCards(chatId, [proposalId])).catch(() => {});
        return { toast: { type: "info", content: `正在打开提案 ${proposalId}` } };
      }

      if (action === "approve") {
        const res = skillProposals.approve(proposalId);
        if (res.kind === "error") {
          const msgMap = {
            missing: "该提案已过期或已处理",
            conflict: "磁盘文件已变动，请重新生成提案",
            busy: "技能库正忙，请稍后重试",
          };
          return { toast: { type: "warning", content: msgMap[res.error] ?? `批准失败：${res.error}` } };
        }
        const hist = skillProposals.history(res.proposal.name, 1);
        const entryId = hist.kind === "ok" ? hist.entries[0]?.entryId : undefined;
        if (openMessageId) {
          const updatedCard = buildSkillProposalCard({
            proposal: res.proposal,
            status: "approved",
            entryId,
          });
          void api.patchCard(openMessageId, updatedCard).catch((err) => {
            log("feishu_skill_card_patch_error", { error: String(err) });
          });
        }
        return { toast: { type: "success", content: `已批准并写入 ${res.proposal.name}` } };
      }

      if (action === "reject") {
        const res = skillProposals.reject(proposalId);
        if (res.kind === "error") {
          return { toast: { type: "warning", content: res.error === "missing" ? "该提案已过期或已处理" : `拒绝失败：${res.error}` } };
        }
        if (openMessageId) {
          const updatedCard = buildSkillProposalCard({
            proposal: res.proposal,
            status: "rejected",
          });
          void api.patchCard(openMessageId, updatedCard).catch((err) => {
            log("feishu_skill_card_patch_error", { error: String(err) });
          });
        }
        return { toast: { type: "info", content: `已拒绝提案 ${proposalId}` } };
      }
    }

    if (value.kind === "skill_history" && value.action === "rollback") {
      if (!skillProposals) {
        return { toast: { type: "warning", content: "技能历史服务未启用" } };
      }
      const entryId = String(value.entryId || "").toLowerCase();
      if (!/^[a-f0-9]{8}$/.test(entryId)) {
        return { toast: { type: "warning", content: "无效的历史 ID" } };
      }
      const res = skillProposals.rollback(entryId);
      if (res.kind === "error") {
        const msgMap = {
          missing: "未找到该历史记录",
          conflict: "文件已被后续修改，无法直接回滚",
          busy: "技能库正忙，请稍后重试",
        };
        return { toast: { type: "warning", content: msgMap[res.error] ?? `回滚失败：${res.error}` } };
      }
      if (openMessageId) {
        const updatedCard = buildSkillAutoAppliedCard({
          entry: res.entry,
          status: "rolled_back",
        });
        void api.patchCard(openMessageId, updatedCard).catch((err) => {
          log("feishu_skill_rollback_patch_error", { error: String(err) });
        });
      }
      return { toast: { type: "success", content: `已回滚 ${res.entry.name}` } };
    }

    if (value.kind === "skill_view" && value.name) {
      const read = readBotSkill(getSkillOptions(), String(value.name));
      if (read.kind !== "ok") {
        return { toast: { type: "warning", content: `技能不可用：${read.kind}` } };
      }
      void ordered(chatKey, () =>
        api.sendCard(
          chatId,
          buildSkillDetailCard({
            name: read.name,
            content: read.text,
            source: read.source,
            truncated: !!read.truncated,
          }),
        ),
      ).catch(() => {});
      return { toast: { type: "info", content: `已打开 ${read.name}` } };
    }

    if (value.kind === "skill_proposals_list") {
      if (!skillProposals) {
        return { toast: { type: "warning", content: "技能提案服务未启用" } };
      }
      const res = skillProposals.list();
      if (res.kind === "ok") {
        void ordered(chatKey, () =>
          api.sendCard(chatId, buildSkillProposalsListCard({ proposals: res.proposals })),
        ).catch(() => {});
        return { toast: { type: "info", content: `共 ${res.proposals.length} 条待审提案` } };
      }
      return { toast: { type: "warning", content: `读取失败：${res.error}` } };
    }

    if (value.kind === "skill_auto_mode" && isAutoSkillMode(value.mode)) {
      if (!autoCurator) {
        return { toast: { type: "warning", content: "自动沉淀引擎未启用" } };
      }
      try {
        autoCurator.setMode(value.mode);
        if (openMessageId) {
          const listing = listBotSkills(getSkillOptions());
          const pendingRes = skillProposals?.list?.();
          const pendingCount = pendingRes?.kind === "ok" ? pendingRes.proposals.length : 0;
          const updatedCard = buildSkillsListCard({
            skills: listing.skills,
            pendingCount,
            autoMode: autoCurator.getMode(),
          });
          void api.patchCard(openMessageId, updatedCard).catch((err) => {
            log("feishu_skill_mode_patch_error", { error: String(err) });
          });
        }
        return { toast: { type: "success", content: `已切换自动沉淀模式为 ${value.mode}` } };
      } catch (error) {
        return {
          toast: {
            type: "error",
            content: error instanceof Error ? error.message.slice(0, 80) : "切换失败",
          },
        };
      }
    }

    return { toast: { type: "info", content: "已忽略未知回调" } };
  }

  function dispose() {
    disposed = true;
    unsubscribe();
    for (const state of activeTurns.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    activeTurns.clear();
    sessionAllowSessions.clear();
  }

  return {
    handleMessageEvent,
    handleCardAction,
    dispose,
    uploadDirName: CORE_UPLOAD_DIR_NAME,
    channelInstructions: FEISHU_CHANNEL_INSTRUCTIONS,
  };
}
