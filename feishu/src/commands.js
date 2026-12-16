import {
  formatUiError,
  isApprovalMode,
  loadLongTermMemory,
  queryHistory,
  redactSecrets,
} from "./wanda-core.js";
import { buildReplyCard, formatDuration, splitMarkdown } from "./cards.js";

const HELP_TEXT = [
  "**Wanda 飞书机器人命令列表**",
  "",
  "- `/new [force] [路径]` — 开启新会话（继承当前模型、思考强度与权限模式）",
  "- `/cancel` — 取消当前运行中的任务",
  "- `/status` — 查看后端、会话、上下文占用与飞书连接状态",
  "- `/model [名称]` — 查看或切换模型（支持点击按钮选择）",
  "- `/effort [档位]` — 查看或切换思考强度",
  "- `/mode [default|auto|plan]` — 查看或切换审批模式",
  "- `/cwd [路径 | reset]` — 查看、修改或重置默认工作目录",
  "- `/sessions [all]` / `/resume <序号或ID>` — 查看并恢复近期会话",
  "- `/compact [--skip-flush] [说明]` — 压缩当前上下文",
  "- `/btw <问题>` — 独立只读快问（不打断主会话、不写历史）",
  "- `/bg <任务 | list | cancel <id|all>>` — 后台独立任务",
  "- `/queue <消息 | list | del <n> | clear | resume>` — 任务队列",
  "- `/memory` — 查看长期记忆 `MEMORY.md`",
  "- `/history <关键词>` — 搜索历史归档对话",
  "- `/send <路径> [| 说明]` — 回传本机图片或文件（图片 ≤10MB，文件 ≤30MB）",
  "- `/approve <序号>` — 文本方式响应待审批请求（卡片按钮的备用方式）",
  "- `/commands` — 查看当前后端支持的原生命令",
  "- `/whoami` — 查看当前飞书 `open_id` 与 `chat_id`",
  "",
  "直接发送文字、图片或文件即可与 Wanda 对话；任务运行中直接发文字可实时插话纠偏。",
].join("\n");

function parseSlashCommand(text) {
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

function buildConfigPickerCard({ title, currentValue, items, configId }) {
  const elements = [
    {
      tag: "markdown",
      content: `当前值：\`${currentValue || "默认"}\`\n点击下方按钮切换，或直接发送 \`/${configId === "thought_level" ? "effort" : configId} <值>\`：`,
    },
  ];

  const visible = items.slice(0, 20);
  if (visible.length) {
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: visible.map((item) => ({
        tag: "column",
        width: "auto",
        elements: [
          {
            tag: "button",
            text: {
              tag: "plain_text",
              content: (item.value === currentValue ? "✓ " : "") + (item.name || item.value).slice(0, 48),
            },
            type: item.value === currentValue ? "primary" : "default",
            behaviors: [
              {
                type: "callback",
                value: {
                  kind: "config",
                  configId,
                  value: item.value,
                },
              },
            ],
          },
        ],
      })),
    });
  }

  if (items.length > 20) {
    elements.push({
      tag: "markdown",
      content: `<font color='grey'>共 ${items.length} 项，仅显示前 20 项；可输入 /model <关键词> 筛选。</font>`,
    });
  }

  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: "plain_text", content: title },
      template: "blue",
    },
    body: { elements },
  };
}

export function createCommandHandler(deps) {
  const { manager, api, config, getBackendInfo, getWsStatus, sendMarkdown, sendOutboundFiles, approveByIndex } = deps;
  const cachedSessions = new Map();

  async function replyCard(chatId, markdown, title, template) {
    const chunks = splitMarkdown(markdown);
    for (let i = 0; i < chunks.length; i++) {
      await api.sendCard(
        chatId,
        buildReplyCard({
          markdown: chunks[i],
          title: i === 0 ? title : undefined,
          template,
        }),
      );
    }
  }

  return async function handleSlashCommand(ctx) {
    const cmd = parseSlashCommand(ctx.text);
    if (!cmd) return false;

    const { chatKey, chatId, openId } = ctx;
    const locale = manager.locale(chatKey);

    try {
      switch (cmd.name) {
        case "help":
        case "start": {
          await replyCard(chatId, HELP_TEXT, "Wanda 飞书助手", "blue");
          return true;
        }

        case "whoami": {
          const info = [
            `- **open_id**: \`${openId || "未知"}\``,
            `- **chat_id**: \`${chatId}\``,
            `- **chat_key**: \`${chatKey}\``,
          ].join("\n");
          await replyCard(chatId, info, "当前飞书身份信息", "wathet");
          return true;
        }

        case "status": {
          const snap = manager.snapshot(chatKey);
          const backend = getBackendInfo();
          const ws = getWsStatus();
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
            `- **Wanda 版本**: \`${backend.wandaVersion}\``,
            `- **后端**: \`${manager.backendKind()}\` (${backend.version || "unknown"}, ${backend.connected ? "已连接" : "未连接"}, PID: ${backend.pid ?? "无"})`,
            `- **飞书长连接**: \`${ws?.state ?? "unknown"}\``,
            `- **会话状态**: \`${snap.sessionStatus}\` ${snap.state.activeSessionId ? `(\`${snap.state.activeSessionId.slice(0, 12)}\`)` : ""}`,
            `- **当前任务**: ${taskText}`,
            `- **模型 / 思考 / 模式**: \`${model}\` / \`${effort}\` / \`${mode}\``,
            `- **工作目录**: \`${cwd}\``,
            `- **上下文占用**: ${ctxText}`,
            `- **队列 / 后台任务**: ${queue.items.length} 条队列${queue.paused ? "（已暂停）" : ""} / ${bg.length} 个后台任务`,
          ];
          await replyCard(chatId, lines.join("\n"), "Wanda 运行状态", "blue");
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
          const snap = manager.snapshot(chatKey);
          await replyCard(
            chatId,
            `已开启全新会话。\n- 工作目录：\`${snap.state.activeSessionCwd ?? snap.state.defaultCwd}\``,
            "新会话",
            "green",
          );
          return true;
        }

        case "cancel": {
          const cancelled = await manager.cancel(chatKey);
          await api.sendText(chatId, cancelled ? "已发送取消请求。" : "当前没有正在运行的任务。");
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
            await api.sendText(chatId, `当前后端或模型不支持配置 \`${cmd.name}\`。`);
            return true;
          }
          const available = configId === "mode"
            ? opt.options.filter((o) => isApprovalMode(o.value))
            : opt.options;

          if (cmd.arg) {
            const needle = cmd.arg.toLowerCase();
            const exact = available.filter(
              (o) => o.value.toLowerCase() === needle || o.name.toLowerCase() === needle,
            );
            const partial = exact.length
              ? exact
              : cmd.name === "model"
                ? available.filter(
                    (o) => o.value.toLowerCase().includes(needle) || o.name.toLowerCase().includes(needle),
                  )
                : [];
            if (partial.length === 1) {
              await manager.setConfig(chatKey, configId, partial[0].value);
              await api.sendText(chatId, `✅ 已将 ${cmd.name} 切换为：${partial[0].value}`);
              return true;
            }
            if (partial.length > 1) {
              const card = buildConfigPickerCard({
                title: `选择 ${cmd.name}（匹配 "${cmd.arg}"）`,
                currentValue: opt.currentValue,
                items: partial,
                configId,
              });
              await api.sendCard(chatId, card);
              return true;
            }
            await api.sendText(chatId, `未找到匹配的 ${cmd.name}：${cmd.arg}`);
            return true;
          }

          const card = buildConfigPickerCard({
            title: cmd.name === "model" ? "切换模型" : cmd.name === "effort" ? "切换思考强度" : "切换权限模式",
            currentValue: opt.currentValue,
            items: available,
            configId,
          });
          await api.sendCard(chatId, card);
          return true;
        }

        case "cwd": {
          if (!cmd.arg) {
            const snap = manager.snapshot(chatKey);
            await replyCard(
              chatId,
              `- 当前会话目录：\`${snap.state.activeSessionCwd ?? "尚未创建会话"}\`\n- 默认工作目录：\`${snap.state.defaultCwd}\``,
              "工作目录",
            );
            return true;
          }
          if (cmd.arg === "reset") {
            await manager.resetCwd(chatKey);
            await api.sendText(chatId, `已重置默认工作目录为：${config.core.defaultCwd}`);
            return true;
          }
          await manager.setCwd(chatKey, cmd.arg);
          const snap = manager.snapshot(chatKey);
          await api.sendText(chatId, `✅ 下次新会话默认工作目录已设为：${snap.state.defaultCwd}`);
          return true;
        }

        case "sessions": {
          const all = cmd.arg.toLowerCase() === "all";
          const list = await manager.listSessions(chatKey, all);
          cachedSessions.set(chatKey, list);
          if (!list.length) {
            await api.sendText(chatId, "暂无可恢复的会话记录。");
            return true;
          }
          const lines = list.slice(0, 15).map((s, i) => {
            const title = (s.title || s.sessionId).replace(/\s+/g, " ").slice(0, 60);
            return `${i + 1}. \`${s.sessionId.slice(0, 12)}\` — ${title}${s.cwd ? ` (\`${s.cwd}\`)` : ""}`;
          });
          lines.push("", "使用 `/resume <序号或ID>` 恢复指定会话。");
          await replyCard(chatId, lines.join("\n"), "近期会话列表");
          return true;
        }

        case "resume": {
          if (!cmd.arg) {
            await api.sendText(chatId, "用法：`/resume <序号或会话ID>`（可先发送 `/sessions` 查看）");
            return true;
          }
          const session = await manager.resolveSession(chatKey, cmd.arg, cachedSessions.get(chatKey));
          await manager.resumeSession(chatKey, session);
          await api.sendText(chatId, `✅ 已恢复会话：${session.title || session.sessionId}`);
          return true;
        }

        case "compact": {
          const skipFlush = /^(--skip-flush|--no-flush)\b/i.test(cmd.arg);
          const instructions = cmd.arg.replace(/^(--skip-flush|--no-flush)\s*/i, "").trim() || undefined;
          await api.sendText(chatId, skipFlush ? "正在压缩上下文…" : "正在先保存重要记忆并压缩上下文…");
          const result = await manager.compact(chatKey, instructions, { skipFlush });
          if (!result) {
            await api.sendText(chatId, "上下文压缩未执行（可能已取消或当前后端不支持）。");
          } else {
            await api.sendText(chatId, "✅ 上下文压缩完成。");
          }
          return true;
        }

        case "btw": {
          if (!cmd.arg) {
            await api.sendText(chatId, "用法：`/btw <问题>`（只读快问，不打断当前主会话）");
            return true;
          }
          await api.sendText(chatId, "💭 正在处理只读快问…");
          const result = await manager.runSideQuestion(chatKey, cmd.arg);
          const text = redactSecrets(result.text || "").trim() || "（无文本输出）";
          await replyCard(chatId, text, "快问回复 (/btw)", "wathet");
          return true;
        }

        case "bg": {
          if (!cmd.arg || cmd.arg === "list") {
            const tasks = manager.listBackgroundTasks(chatKey);
            if (!tasks.length) {
              await api.sendText(chatId, "当前没有运行中的后台任务。");
              return true;
            }
            const lines = tasks.map(
              (task) => `- \`${task.id}\` (${formatDuration(Date.now() - task.startedAt)})：${task.preview}`,
            );
            await replyCard(chatId, lines.join("\n"), "后台任务列表");
            return true;
          }
          if (cmd.arg.startsWith("cancel ")) {
            const target = cmd.arg.slice("cancel ".length).trim();
            const count = manager.cancelBackgroundTask(chatKey, target);
            await api.sendText(chatId, count ? `已取消 ${count} 个后台任务。` : `未找到后台任务：${target}`);
            return true;
          }
          const task = manager.startBackgroundTask(chatKey, cmd.arg);
          await api.sendText(chatId, `🚀 已启动后台任务 \`${task.id}\`，完成后会自动推送结果。`);
          return true;
        }

        case "queue": {
          if (!cmd.arg || cmd.arg === "list") {
            const q = manager.listQueue(chatKey);
            if (!q.items.length) {
              await api.sendText(chatId, "任务队列为空。");
              return true;
            }
            const lines = q.items.map((item, i) => `${i + 1}. \`${item.id}\` ${item.preview}`);
            if (q.paused) lines.push("", "⏸️ 队列当前已暂停，发送 `/queue resume` 继续。");
            await replyCard(chatId, lines.join("\n"), "任务队列");
            return true;
          }
          if (cmd.arg === "clear") {
            manager.clearQueue(chatKey);
            await api.sendText(chatId, "已清空任务队列。");
            return true;
          }
          if (cmd.arg === "resume") {
            manager.resumeQueue(chatKey);
            await api.sendText(chatId, "已恢复队列执行。");
            return true;
          }
          if (cmd.arg.startsWith("del ")) {
            const target = cmd.arg.slice("del ".length).trim();
            const ok = manager.removeQueuedTask(chatKey, /^\d+$/.test(target) ? Number(target) : target);
            await api.sendText(chatId, ok ? "已从队列移除。" : `未找到队列项：${target}`);
            return true;
          }
          const enqueued = await manager.enqueueTask(chatKey, cmd.arg);
          if (!enqueued) {
            await api.sendText(chatId, "任务已直接开始执行。");
          } else {
            await api.sendText(chatId, `已加入队列第 ${enqueued.position} 位。`);
          }
          return true;
        }

        case "memory": {
          const mem = loadLongTermMemory(manager.memoryOptions());
          if (mem.kind !== "ok" || !mem.text.trim()) {
            await api.sendText(chatId, "当前尚无长期记忆（MEMORY.md 为空或不存在）。");
            return true;
          }
          await replyCard(
            chatId,
            redactSecrets(mem.text),
            `长期记忆 (${mem.bytes}/${mem.limit} B, ${mem.percent.toFixed(0)}%)`,
          );
          return true;
        }

        case "history": {
          if (!cmd.arg) {
            await api.sendText(chatId, "用法：`/history <搜索关键词>`");
            return true;
          }
          const res = queryHistory(manager.memoryOptions(), { query: cmd.arg, limit: 8 });
          if (res.kind !== "ok" || !res.messages?.length) {
            await api.sendText(chatId, `未找到包含「${cmd.arg}」的历史记录。`);
            return true;
          }
          const lines = res.messages.map((m) => {
            const ts = m.ts.replace("T", " ").slice(0, 16);
            const snippet = redactSecrets(m.text).replace(/\s+/g, " ").slice(0, 180);
            return `- **[${ts}] ${m.role}**: ${snippet}`;
          });
          await replyCard(chatId, lines.join("\n"), `历史检索：${cmd.arg}`);
          return true;
        }

        case "send": {
          if (!cmd.arg) {
            await api.sendText(chatId, "用法：`/send <文件路径> [| 可选说明]`");
            return true;
          }
          const sep = cmd.arg.indexOf("|");
          const rawPath = (sep >= 0 ? cmd.arg.slice(0, sep) : cmd.arg).trim();
          const caption = sep >= 0 ? cmd.arg.slice(sep + 1).trim() : undefined;
          await sendOutboundFiles(chatKey, chatId, [{ rawPath, caption }], 0, manager.outboundBaseCwd(chatKey));
          return true;
        }

        case "approve": {
          const idx = Number(cmd.arg);
          if (!Number.isInteger(idx) || idx < 1) {
            await api.sendText(chatId, "用法：`/approve <选项序号>`（从 1 开始）");
            return true;
          }
          const handled = await approveByIndex(chatKey, idx - 1);
          await api.sendText(chatId, handled ? "✅ 已提交审批选择。" : "当前没有对应的待审批请求或序号超出范围。");
          return true;
        }

        case "commands": {
          const cmds = await manager.listNativeCommands(chatKey);
          if (!cmds.length) {
            await api.sendText(chatId, "当前后端未公布额外原生命令。");
            return true;
          }
          const lines = cmds.map((c) => `- \`/${c.name}\`${c.description ? ` — ${c.description}` : ""}`);
          await replyCard(chatId, lines.join("\n"), "后端原生命令");
          return true;
        }

        default: {
          // Forward unknown /commands to backend native command if supported
          const handled = await manager.nativeCommand(chatKey, cmd.raw);
          if (handled) return true;
          return false;
        }
      }
    } catch (error) {
      const msg = error?.code ? formatUiError(error, locale) : error instanceof Error ? error.message : String(error);
      await sendMarkdown(chatId, `⚠️ 命令执行失败：${redactSecrets(msg)}`, "错误", "red");
      return true;
    }
  };
}
