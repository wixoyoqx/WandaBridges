import {
  formatUiError,
  isApprovalMode,
  loadLongTermMemory,
  queryHistory,
  redactSecrets,
} from "./wanda-core.js";
import { formatDuration } from "./format.js";

const HELP_TEXT = [
  "🤖 Wanda 微信机器人命令列表",
  "",
  "- /new [force] [路径] — 开启新会话（继承当前模型、思考强度与权限模式）",
  "- /cancel — 取消当前运行中的任务",
  "- /status — 查看后端、会话、上下文占用与微信长轮询状态",
  "- /model [名称或序号] — 查看或切换模型",
  "- /effort [档位或序号] — 查看或切换思考强度",
  "- /mode [default|auto|plan] — 查看或切换审批模式",
  "- /cwd [路径 | reset] — 查看、修改或重置默认工作目录",
  "- /sessions [all] / /resume <序号或ID> — 查看并恢复近期会话",
  "- /compact [--skip-flush] [说明] — 压缩当前上下文",
  "- /btw <问题> — 独立只读快问（不打断主会话、不写历史）",
  "- /bg <任务 | list | cancel <id|all>> — 后台独立任务",
  "- /queue <消息 | list | del <n> | clear | resume> — 任务队列",
  "- /memory — 查看长期记忆 MEMORY.md",
  "- /history <关键词> — 搜索历史归档对话",
  "- /send <路径> [| 说明] — 回传本机图片或文件",
  "- /approve <序号> — 响应待审批请求（也可直接回复序号）",
  "- /answer <序号或cancel> — 响应 Wanda 的提问（也可直接回复）",
  "- /commands — 查看当前后端支持的原生命令",
  "- /whoami — 查看当前微信 ilink_user_id 与机器人账号 ID",
  "",
  "直接发送文字、语音（支持微信转文字）、图片或文件即可与 Wanda 对话；任务运行中直接发文字可实时插话纠偏。",
].join("\n");

export function parseSlashCommand(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("/")) return null;
  const match = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  return {
    name: match[1].toLowerCase(),
    arg: (match[2] ?? "").trim(),
    raw: trimmed,
  };
}

function formatConfigList({ title, cmdName, currentValue, items }) {
  const lines = [title, `当前值：${currentValue || "默认"}`];
  if (!items.length) {
    lines.push("（暂无可选项）");
    return lines.join("\n");
  }
  lines.push("");
  const visible = items.slice(0, 30);
  visible.forEach((item, i) => {
    const active = item.value === currentValue ? " ✓" : "";
    const label = item.name && item.name !== item.value ? `${item.value} (${item.name})` : item.value;
    lines.push(`${i + 1}. ${label}${active}`);
  });
  if (items.length > 30) {
    lines.push(`… 共 ${items.length} 项，可发送 /${cmdName} <关键词> 筛选`);
  }
  lines.push("", `发送 /${cmdName} <序号或名称> 即可切换。`);
  return lines.join("\n");
}

export function createCommandHandler(deps) {
  const {
    manager,
    config,
    getBackendInfo,
    getPollStatus,
    sendFormattedText,
    sendOutboundFiles,
    approveByIndex,
    answerQuestionInput,
    dailyReset,
  } = deps;
  const cachedSessions = new Map();
  const cachedConfigOptions = new Map(); // `${chatKey}:${configId}` -> items

  return async function handleSlashCommand(ctx) {
    const cmd = parseSlashCommand(ctx.text);
    if (!cmd) return false;

    const { chatKey, userId } = ctx;
    const locale = manager.locale(chatKey);

    try {
      switch (cmd.name) {
        case "help":
        case "start": {
          await sendFormattedText(userId, HELP_TEXT);
          return true;
        }

        case "whoami": {
          const info = [
            "当前微信身份信息",
            `- 你的 ilink_user_id：${userId}`,
            `- 机器人 account_id：${config.weixin.accountId || "未知"}`,
            `- 会话键 chat_key：${chatKey}`,
          ].join("\n");
          await sendFormattedText(userId, info);
          return true;
        }

        case "status": {
          const snap = manager.snapshot(chatKey);
          const backend = getBackendInfo();
          const poll = getPollStatus();
          const modelOpt = snap.options.find((o) => o.id === "model");
          const effortOpt = snap.options.find((o) => o.id === "thought_level");
          const modeOpt = snap.options.find((o) => o.id === "mode");
          const model = modelOpt?.currentValue ?? snap.state.preferredModel ?? "默认";
          const effort = effortOpt?.currentValue ?? snap.state.preferredEffort ?? "默认";
          const mode = modeOpt?.currentValue ?? snap.state.preferredMode ?? "default";
          const cwd = snap.state.activeSessionCwd ?? snap.state.defaultCwd ?? config.core.defaultCwd;
          const ctxText = snap.contextUsage?.size
            ? `${Math.round((snap.contextUsage.used / snap.contextUsage.size) * 100)}% (${snap.contextUsage.used}/${snap.contextUsage.size})`
            : "未知";
          const taskText = snap.turn
            ? `${snap.turn.canceling ? "正在取消" : "运行中"} (${formatDuration(Date.now() - snap.turn.startedAt)})`
            : "空闲";
          const queue = manager.listQueue(chatKey);
          const bg = manager.listBackgroundTasks(chatKey);

          const lines = [
            "📊 Wanda 微信运行状态",
            `- Wanda 版本：${backend.wandaVersion}`,
            `- 后端：${manager.backendKind()} (${backend.version || "unknown"}, ${backend.connected ? "已连接" : "未连接"}, PID: ${backend.pid ?? "无"})`,
            `- 微信长轮询：${poll?.state ?? "unknown"} (${config.weixin.accountId})`,
            `- 会话状态：${snap.sessionStatus}${snap.state.activeSessionId ? ` (${snap.state.activeSessionId.slice(0, 12)})` : ""}`,
            `- 当前任务：${taskText}`,
            `- 模型 / 思考 / 模式：${model} / ${effort} / ${mode}`,
            `- 工作目录：${cwd}`,
            `- 上下文占用：${ctxText}`,
            `- 队列 / 后台任务：${queue.items.length} 条队列${queue.paused ? "（已暂停）" : ""} / ${bg.length} 个后台任务`,
          ];
          if (config.weixin?.dailyReset?.enabled) {
            const dr = config.weixin.dailyReset;
            lines.push(`- 每日定时重置：${dr.time} (${dr.timeZone}${dr.notify === false ? "，静默" : ""})`);
          }
          await sendFormattedText(userId, lines.join("\n"));
          return true;
        }

        case "new": {
          const parts = cmd.arg.split(/\s+/).filter(Boolean);
          let force = false;
          if (parts[0]?.toLowerCase() === "force") {
            force = true;
            parts.shift();
          }
          const pathArg = parts.join(" ").trim() || undefined;
          await manager.newSession(chatKey, pathArg, force);
          dailyReset?.markCurrentCycle?.(chatKey);
          const snap = manager.snapshot(chatKey);
          await sendFormattedText(
            userId,
            `✅ 已开启全新会话。\n工作目录：${snap.state.activeSessionCwd ?? snap.state.defaultCwd}`,
          );
          return true;
        }

        case "cancel": {
          const cancelled = await manager.cancel(chatKey);
          await sendFormattedText(userId, cancelled ? "🚫 已发送取消请求。" : "当前没有正在运行的任务。");
          return true;
        }

        case "model":
        case "effort":
        case "mode": {
          const configId = cmd.name === "effort" ? "thought_level" : cmd.name;
          await manager.ensureSession(chatKey);
          const snap = manager.snapshot(chatKey);
          const opt = snap.options.find((o) => o.id === configId);
          if (!opt) {
            await sendFormattedText(userId, `当前后端或模型不支持配置 ${cmd.name}。`);
            return true;
          }
          const available = configId === "mode"
            ? opt.options.filter((o) => isApprovalMode(o.value))
            : opt.options;
          const cacheKey = `${chatKey}:${configId}`;

          if (cmd.arg) {
            // Support selecting by 1-based index from previously shown list or available list
            if (/^\d+$/.test(cmd.arg)) {
              const list = cachedConfigOptions.get(cacheKey) || available;
              const picked = list[Number(cmd.arg) - 1];
              if (picked) {
                await manager.setConfig(chatKey, configId, picked.value);
                await sendFormattedText(userId, `✅ 已将 ${cmd.name} 切换为：${picked.value}`);
                return true;
              }
            }

            const needle = cmd.arg.toLowerCase();
            const exact = available.filter(
              (o) => o.value.toLowerCase() === needle || (o.name || "").toLowerCase() === needle,
            );
            const partial = exact.length
              ? exact
              : cmd.name === "model"
                ? available.filter(
                    (o) =>
                      o.value.toLowerCase().includes(needle) ||
                      (o.name || "").toLowerCase().includes(needle),
                  )
                : [];
            if (partial.length === 1) {
              await manager.setConfig(chatKey, configId, partial[0].value);
              await sendFormattedText(userId, `✅ 已将 ${cmd.name} 切换为：${partial[0].value}`);
              return true;
            }
            if (partial.length > 1) {
              cachedConfigOptions.set(cacheKey, partial);
              await sendFormattedText(
                userId,
                formatConfigList({
                  title: `选择 ${cmd.name}（匹配 "${cmd.arg}"）`,
                  cmdName: cmd.name,
                  currentValue: opt.currentValue,
                  items: partial,
                }),
              );
              return true;
            }
            await sendFormattedText(userId, `未找到匹配的 ${cmd.name}：${cmd.arg}`);
            return true;
          }

          cachedConfigOptions.set(cacheKey, available);
          const title = cmd.name === "model"
            ? "切换模型"
            : cmd.name === "effort"
              ? "切换思考强度"
              : "切换权限模式";
          await sendFormattedText(
            userId,
            formatConfigList({
              title,
              cmdName: cmd.name,
              currentValue: opt.currentValue,
              items: available,
            }),
          );
          return true;
        }

        case "cwd": {
          if (!cmd.arg) {
            const snap = manager.snapshot(chatKey);
            await sendFormattedText(
              userId,
              `当前会话目录：${snap.state.activeSessionCwd ?? "尚未创建会话"}\n默认工作目录：${snap.state.defaultCwd}`,
            );
            return true;
          }
          if (cmd.arg === "reset") {
            await manager.resetCwd(chatKey);
            await sendFormattedText(userId, `✅ 已重置默认工作目录为：${config.core.defaultCwd}`);
            return true;
          }
          await manager.setCwd(chatKey, cmd.arg);
          const snap = manager.snapshot(chatKey);
          await sendFormattedText(userId, `✅ 下次新会话默认工作目录已设为：${snap.state.defaultCwd}`);
          return true;
        }

        case "sessions": {
          const all = cmd.arg.toLowerCase() === "all";
          const list = await manager.listSessions(chatKey, all);
          cachedSessions.set(chatKey, list);
          if (!list.length) {
            await sendFormattedText(userId, "暂无可恢复的会话记录。");
            return true;
          }
          const lines = ["🗂️ 近期会话列表", ""];
          list.slice(0, 15).forEach((s, i) => {
            const title = (s.title || s.sessionId).replace(/\s+/g, " ").slice(0, 60);
            lines.push(`${i + 1}. ${s.sessionId.slice(0, 12)} — ${title}${s.cwd ? ` (${s.cwd})` : ""}`);
          });
          lines.push("", "发送 /resume <序号或ID> 恢复指定会话。");
          await sendFormattedText(userId, lines.join("\n"));
          return true;
        }

        case "resume": {
          if (!cmd.arg) {
            await sendFormattedText(userId, "用法：/resume <序号或会话ID>（可先发送 /sessions 查看）");
            return true;
          }
          const session = await manager.resolveSession(chatKey, cmd.arg, cachedSessions.get(chatKey));
          await manager.resumeSession(chatKey, session);
          dailyReset?.markCurrentCycle?.(chatKey);
          await sendFormattedText(userId, `✅ 已恢复会话：${session.title || session.sessionId}`);
          return true;
        }

        case "compact": {
          const skipFlush = /^(--skip-flush|--no-flush)\b/i.test(cmd.arg);
          const instructions = cmd.arg.replace(/^(--skip-flush|--no-flush)\s*/i, "").trim() || undefined;
          await sendFormattedText(userId, skipFlush ? "正在压缩上下文…" : "正在先保存重要记忆并压缩上下文…");
          const result = await manager.compact(chatKey, instructions, { skipFlush });
          await sendFormattedText(
            userId,
            result ? "✅ 上下文压缩完成。" : "上下文压缩未执行（可能已取消或当前后端不支持）。",
          );
          return true;
        }

        case "btw": {
          if (!cmd.arg) {
            await sendFormattedText(userId, "用法：/btw <问题>（只读快问，不打断当前主会话）");
            return true;
          }
          await sendFormattedText(userId, "💭 正在处理只读快问…");
          const result = await manager.runSideQuestion(chatKey, cmd.arg);
          const text = redactSecrets(result.text || "").trim() || "（无文本输出）";
          await sendFormattedText(userId, `【快问回复】\n\n${text}`);
          return true;
        }

        case "bg": {
          if (!cmd.arg || cmd.arg === "list") {
            const tasks = manager.listBackgroundTasks(chatKey);
            if (!tasks.length) {
              await sendFormattedText(userId, "当前没有运行中的后台任务。");
              return true;
            }
            const lines = [
              "后台任务列表",
              ...tasks.map((task) => `- ${task.id} (${formatDuration(Date.now() - task.startedAt)})：${task.preview}`),
            ];
            await sendFormattedText(userId, lines.join("\n"));
            return true;
          }
          if (cmd.arg.startsWith("cancel ")) {
            const target = cmd.arg.slice("cancel ".length).trim();
            const count = manager.cancelBackgroundTask(chatKey, target);
            await sendFormattedText(userId, count ? `已取消 ${count} 个后台任务。` : `未找到后台任务：${target}`);
            return true;
          }
          const task = manager.startBackgroundTask(chatKey, cmd.arg);
          await sendFormattedText(userId, `🚀 已启动后台任务 ${task.id}，完成后会自动推送结果。`);
          return true;
        }

        case "queue": {
          if (!cmd.arg || cmd.arg === "list") {
            const q = manager.listQueue(chatKey);
            if (!q.items.length) {
              await sendFormattedText(userId, "任务队列为空。");
              return true;
            }
            const lines = ["任务队列", ...q.items.map((item, i) => `${i + 1}. ${item.id} ${item.preview}`)];
            if (q.paused) lines.push("", "⏸️ 队列当前已暂停，发送 /queue resume 继续。");
            await sendFormattedText(userId, lines.join("\n"));
            return true;
          }
          if (cmd.arg === "clear") {
            manager.clearQueue(chatKey);
            await sendFormattedText(userId, "已清空任务队列。");
            return true;
          }
          if (cmd.arg === "resume") {
            manager.resumeQueue(chatKey);
            await sendFormattedText(userId, "已恢复队列执行。");
            return true;
          }
          if (cmd.arg.startsWith("del ")) {
            const target = cmd.arg.slice("del ".length).trim();
            const ok = manager.removeQueuedTask(chatKey, /^\d+$/.test(target) ? Number(target) : target);
            await sendFormattedText(userId, ok ? "已从队列移除。" : `未找到队列项：${target}`);
            return true;
          }
          const enqueued = await manager.enqueueTask(chatKey, cmd.arg);
          await sendFormattedText(
            userId,
            enqueued ? `已加入队列第 ${enqueued.position} 位。` : "任务已直接开始执行。",
          );
          return true;
        }

        case "memory": {
          const mem = loadLongTermMemory(manager.memoryOptions());
          if (mem.kind !== "ok" || !mem.text.trim()) {
            await sendFormattedText(userId, "当前尚无长期记忆（MEMORY.md 为空或不存在）。");
            return true;
          }
          await sendFormattedText(
            userId,
            `【长期记忆 (${mem.bytes}/${mem.limit} B, ${mem.percent.toFixed(0)}%)】\n\n${redactSecrets(mem.text)}`,
          );
          return true;
        }

        case "history": {
          if (!cmd.arg) {
            await sendFormattedText(userId, "用法：/history <搜索关键词>");
            return true;
          }
          const res = queryHistory(manager.memoryOptions(), { query: cmd.arg, limit: 8 });
          if (res.kind !== "ok" || !res.messages?.length) {
            await sendFormattedText(userId, `未找到包含「${cmd.arg}」的历史记录。`);
            return true;
          }
          const lines = [`历史检索：${cmd.arg}`, ""];
          for (const m of res.messages) {
            const ts = m.ts.replace("T", " ").slice(0, 16);
            const snippet = redactSecrets(m.text).replace(/\s+/g, " ").slice(0, 180);
            lines.push(`- [${ts}] ${m.role}: ${snippet}`);
          }
          await sendFormattedText(userId, lines.join("\n"));
          return true;
        }

        case "send": {
          if (!cmd.arg) {
            await sendFormattedText(userId, "用法：/send <文件路径> [| 可选说明]");
            return true;
          }
          const sep = cmd.arg.indexOf("|");
          const rawPath = (sep >= 0 ? cmd.arg.slice(0, sep) : cmd.arg).trim();
          const caption = sep >= 0 ? cmd.arg.slice(sep + 1).trim() : undefined;
          await sendOutboundFiles(chatKey, userId, [{ rawPath, caption }], 0, manager.outboundBaseCwd(chatKey));
          return true;
        }

        case "approve": {
          const idx = Number(cmd.arg);
          if (!Number.isInteger(idx) || idx < 1) {
            await sendFormattedText(userId, "用法：/approve <选项序号>（从 1 开始）");
            return true;
          }
          const handled = await approveByIndex(chatKey, idx - 1);
          await sendFormattedText(
            userId,
            handled ? "✅ 已提交审批选择。" : "当前没有对应的待审批请求或序号超出范围。",
          );
          return true;
        }

        case "answer": {
          if (!cmd.arg) {
            await sendFormattedText(userId, "用法：/answer <选项序号 | 1,3 | cancel>");
            return true;
          }
          const result = await answerQuestionInput(chatKey, cmd.arg);
          if (!result.handled) {
            await sendFormattedText(userId, "当前没有等待回答的提问，或输入格式不匹配。");
          } else if (result.reply) {
            await sendFormattedText(userId, result.reply);
          }
          return true;
        }

        case "commands": {
          const cmds = await manager.listNativeCommands(chatKey);
          if (!cmds.length) {
            await sendFormattedText(userId, "当前后端未公布额外原生命令。");
            return true;
          }
          const lines = [
            "后端原生命令",
            ...cmds.map((c) => `- /${c.name}${c.description ? ` — ${c.description}` : ""}`),
          ];
          await sendFormattedText(userId, lines.join("\n"));
          return true;
        }

        default: {
          const handled = await manager.nativeCommand(chatKey, cmd.raw);
          if (handled) return true;
          return false;
        }
      }
    } catch (error) {
      const msg = error?.code
        ? formatUiError(error, locale)
        : error instanceof Error
          ? error.message
          : String(error);
      await sendFormattedText(userId, `⚠️ 命令执行失败：${redactSecrets(msg)}`);
      return true;
    }
  };
}
