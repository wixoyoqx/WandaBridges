import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWeixinConfig, sanitizeWeixinChildEnv } from "../src/config.js";
import {
  getResetCycleKey,
  parseDailyResetTime,
  validateTimeZone,
} from "../src/daily-reset.js";
import { createWeixinBridge } from "../src/bridge.js";
import { MessageItemType, MessageType } from "../src/ilink-api.js";

const waitTick = (ms = 25) => new Promise((r) => setTimeout(r, ms));

test("weixin config parses WEIXIN_DAILY_RESET_* and strips them from child env", () => {
  assert.equal(parseDailyResetTime(""), null);
  assert.equal(parseDailyResetTime("off"), null);
  assert.deepEqual(parseDailyResetTime("5:00"), { hour: 5, minute: 0, formatted: "05:00" });
  assert.equal(validateTimeZone(""), "Asia/Shanghai");
  assert.throws(() => parseDailyResetTime("25:00"), /WEIXIN_DAILY_RESET_TIME/);
  assert.throws(() => validateTimeZone("Bad/TZ"), /WEIXIN_DAILY_RESET_TZ/);

  const defaults = loadWeixinConfig(
    { WEIXIN_BOT_TOKEN: "tok", WEIXIN_ACCOUNT_ID: "bot@im.bot" },
    undefined,
    { readOnly: true },
  );
  assert.equal(defaults.weixin.dailyReset.enabled, false);
  assert.equal(defaults.weixin.dailyReset.timeZone, "Asia/Shanghai");
  assert.equal(defaults.weixin.dailyReset.notify, true);

  const enabled = loadWeixinConfig(
    {
      WEIXIN_BOT_TOKEN: "tok",
      WEIXIN_ACCOUNT_ID: "bot@im.bot",
      WEIXIN_DAILY_RESET_TIME: "5:00",
      WEIXIN_DAILY_RESET_TZ: "Asia/Shanghai",
      WEIXIN_DAILY_RESET_NOTIFY: "false",
    },
    undefined,
    { readOnly: true },
  );
  assert.deepEqual(enabled.weixin.dailyReset, {
    enabled: true,
    time: "05:00",
    hour: 5,
    minute: 0,
    timeZone: "Asia/Shanghai",
    notify: false,
  });

  const clean = sanitizeWeixinChildEnv({
    PATH: "/usr/bin",
    WEIXIN_DAILY_RESET_TIME: "05:00",
    WEIXIN_DAILY_RESET_TZ: "Asia/Shanghai",
    WEIXIN_DAILY_RESET_NOTIFY: "true",
  });
  assert.equal(clean.WEIXIN_DAILY_RESET_TIME, undefined);
  assert.equal(clean.WEIXIN_DAILY_RESET_TZ, undefined);
  assert.equal(clean.WEIXIN_DAILY_RESET_NOTIFY, undefined);

  assert.equal(
    getResetCycleKey(Date.parse("2026-12-22T04:59:00+08:00"), {
      hour: 5,
      minute: 0,
      timeZone: "Asia/Shanghai",
    }),
    "2026-12-21",
  );
  assert.equal(
    getResetCycleKey(Date.parse("2026-12-22T05:00:00+08:00"), {
      hour: 5,
      minute: 0,
      timeZone: "Asia/Shanghai",
    }),
    "2026-12-22",
  );
});

test("weixin bridge enforces daily reset, updates /status, and marks /new and /resume", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wanda-wx-daily-reset-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let currentMs = Date.parse("2026-12-21T23:00:00+08:00");
  let activeSessionId = "sess_1";
  let sessionSeq = 1;
  let msgSeq = 1;
  const events = [];
  const sentTexts = [];
  let listener;

  const mockApi = {
    setContextToken() {},
    async sendText(uid, text) {
      sentTexts.push({ uid, text });
      events.push(`text:${text}`);
    },
    async sendImage() {},
    async sendFile() {},
    async sendVideo() {},
    async sendTyping() {},
  };

  const mockManager = {
    onEvent(fn) {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
    locale: () => "zh",
    footerEnabled: () => false,
    outboundBaseCwd: () => dir,
    hasPendingTextQuestion: () => false,
    backendKind: () => "agy",
    listQueue: () => ({ items: [], paused: false }),
    listBackgroundTasks: () => [],
    snapshot: () => ({
      state: { defaultCwd: dir, activeSessionId, activeSessionCwd: dir },
      options: [{ id: "model", currentValue: "gemini-4-neon", options: [] }],
      sessionStatus: "running",
      contextUsage: { used: 100, size: 1000 },
      turn: undefined,
    }),
    async newSession() {
      sessionSeq += 1;
      activeSessionId = `sess_${sessionSeq}`;
      events.push(`newSession:${activeSessionId}`);
    },
    async listSessions() {
      return [{ sessionId: "sess_old", title: "Old session", cwd: dir }];
    },
    async resolveSession(_chatKey, arg) {
      return { sessionId: arg || "sess_old", title: "Old session", cwd: dir };
    },
    async resumeSession(_chatKey, session) {
      activeSessionId = session.sessionId;
      events.push(`resumeSession:${activeSessionId}`);
    },
    async prompt(_chatKey, text) {
      events.push(`prompt:${activeSessionId}:${text}`);
      listener?.({
        kind: "turn-start",
        chatKey: "weixin:owner@im.wechat",
        turn: { turnId: `t_${msgSeq}`, startedAt: currentMs, currentSegmentText: "ok", completedSegments: [] },
      });
      listener?.({
        kind: "turn-end",
        chatKey: "weixin:owner@im.wechat",
        turn: { turnId: `t_${msgSeq}`, startedAt: currentMs, currentSegmentText: "ok", completedSegments: [] },
        outcome: "completed",
        origin: "interactive",
      });
    },
  };

  const makeBridge = (notify) =>
    createWeixinBridge({
      config: {
        core: { defaultCwd: dir, stateFile: join(dir, "state.json") },
        weixin: {
          accountId: "bot@im.bot",
          allowedUserIds: new Set(["owner@im.wechat"]),
          enableTyping: false,
          replyWithUserIdHint: true,
          maxInboundBytes: 1024 * 1024,
          dailyReset: {
            enabled: true,
            time: "05:00",
            hour: 5,
            minute: 0,
            timeZone: "Asia/Shanghai",
            notify,
          },
        },
      },
      manager: mockManager,
      api: mockApi,
      now: () => currentMs,
      getBackendInfo: () => ({ wandaVersion: "3.0.1", version: "1.6.0", pid: 42, connected: true }),
      getPollStatus: () => ({ state: "polling" }),
    });

  const send = async (text) => {
    msgSeq += 1;
    bridge.handleIncomingMessage({
      message_id: `m_${msgSeq}`,
      from_user_id: "owner@im.wechat",
      message_type: MessageType.USER,
      context_token: "ctx_1",
      item_list: [{ type: MessageItemType.TEXT, text_item: { text } }],
    });
    await waitTick();
  };

  let bridge = makeBridge(true);

  // 04:59 next morning: still in 2026-12-21 cycle -> no reset
  currentMs = Date.parse("2026-12-22T04:59:00+08:00");
  await send("early");
  assert.equal(activeSessionId, "sess_1");
  assert.equal(events.filter((e) => e.startsWith("newSession:")).length, 0);

  // 05:00: crosses into 2026-12-22 cycle -> resets and notifies before prompt
  currentMs = Date.parse("2026-12-22T05:00:00+08:00");
  events.length = 0;
  await send("morning");
  assert.equal(activeSessionId, "sess_2");
  assert.equal(events[0], "newSession:sess_2");
  assert.match(events[1], /^text:.*05:00 Asia\/Shanghai/);
  assert.equal(events[2], "prompt:sess_2:morning");

  // /status includes daily reset info
  sentTexts.length = 0;
  await send("/status");
  assert.ok(sentTexts.some((s) => s.text.includes("每日定时重置") && s.text.includes("05:00") && s.text.includes("Asia/Shanghai")));

  // Next day after 05:00: /new marks cycle -> subsequent prompt does not double-reset
  currentMs = Date.parse("2026-12-23T06:00:00+08:00");
  events.length = 0;
  await send("/new");
  assert.equal(activeSessionId, "sess_3");
  await send("after-new");
  assert.equal(activeSessionId, "sess_3");
  assert.equal(events.filter((e) => e.startsWith("newSession:")).length, 1);

  // Next day after 05:00: /resume marks cycle -> subsequent prompt keeps resumed session
  currentMs = Date.parse("2026-12-24T06:00:00+08:00");
  events.length = 0;
  await send("/resume sess_old");
  assert.equal(activeSessionId, "sess_old");
  await send("after-resume");
  assert.equal(activeSessionId, "sess_old");
  assert.equal(events.filter((e) => e.startsWith("newSession:")).length, 0);

  bridge.dispose();

  // notify: false resets silently
  bridge = makeBridge(false);
  currentMs = Date.parse("2026-12-25T05:30:00+08:00");
  events.length = 0;
  sentTexts.length = 0;
  await send("silent-morning");
  assert.equal(activeSessionId, "sess_4");
  assert.equal(events[0], "newSession:sess_4");
  assert.equal(events[1], "prompt:sess_4:silent-morning");
  assert.equal(sentTexts.some((s) => s.text.includes("已跨过每日重置时间")), false);
  bridge.dispose();
});
