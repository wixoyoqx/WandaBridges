import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFeishuConfig, sanitizeFeishuChildEnv } from "../src/config.js";
import {
  DAILY_RESET_STATE_FILENAME,
  createDailyResetTracker,
  getResetCycleKey,
  parseDailyResetTime,
  validateTimeZone,
} from "../src/daily-reset.js";
import { createFeishuBridge } from "../src/bridge.js";

const waitTick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test("parseDailyResetTime, validateTimeZone, and loadFeishuConfig handle valid and invalid inputs", () => {
  assert.equal(parseDailyResetTime(undefined), null);
  assert.equal(parseDailyResetTime(""), null);
  assert.equal(parseDailyResetTime("   "), null);
  assert.equal(parseDailyResetTime("off"), null);
  assert.equal(parseDailyResetTime("FALSE"), null);
  assert.equal(parseDailyResetTime("none"), null);
  assert.equal(parseDailyResetTime("disabled"), null);

  assert.deepEqual(parseDailyResetTime("5:00"), { hour: 5, minute: 0, formatted: "05:00" });
  assert.deepEqual(parseDailyResetTime("00:00"), { hour: 0, minute: 0, formatted: "00:00" });
  assert.deepEqual(parseDailyResetTime("23:59"), { hour: 23, minute: 59, formatted: "23:59" });

  assert.throws(() => parseDailyResetTime("24:00"), /FEISHU_DAILY_RESET_TIME/);
  assert.throws(() => parseDailyResetTime("05:60"), /FEISHU_DAILY_RESET_TIME/);
  assert.throws(() => parseDailyResetTime("5am"), /FEISHU_DAILY_RESET_TIME/);

  assert.equal(validateTimeZone(""), "Asia/Shanghai");
  assert.equal(validateTimeZone(undefined), "Asia/Shanghai");
  assert.equal(validateTimeZone("America/New_York"), "America/New_York");
  assert.throws(() => validateTimeZone("Invalid/Zone"), /FEISHU_DAILY_RESET_TZ/);

  const defaults = loadFeishuConfig(
    {
      FEISHU_APP_ID: "cli_a1b2c3d4e5f60708",
      FEISHU_APP_SECRET: "secret_123456",
    },
    undefined,
    { readOnly: true },
  );
  assert.deepEqual(defaults.feishu.dailyReset, {
    enabled: false,
    time: null,
    hour: null,
    minute: null,
    timeZone: "Asia/Shanghai",
    notify: true,
  });

  const configured = loadFeishuConfig(
    {
      FEISHU_APP_ID: "cli_a1b2c3d4e5f60708",
      FEISHU_APP_SECRET: "secret_123456",
      FEISHU_DAILY_RESET_TIME: "5:00",
      FEISHU_DAILY_RESET_TZ: "Asia/Shanghai",
      FEISHU_DAILY_RESET_NOTIFY: "false",
    },
    undefined,
    { readOnly: true },
  );
  assert.deepEqual(configured.feishu.dailyReset, {
    enabled: true,
    time: "05:00",
    hour: 5,
    minute: 0,
    timeZone: "Asia/Shanghai",
    notify: false,
  });

  const cleanEnv = sanitizeFeishuChildEnv({
    PATH: "/usr/bin",
    FEISHU_DAILY_RESET_TIME: "05:00",
    FEISHU_DAILY_RESET_TZ: "Asia/Shanghai",
    FEISHU_DAILY_RESET_NOTIFY: "true",
  });
  assert.equal(cleanEnv.FEISHU_DAILY_RESET_TIME, undefined);
  assert.equal(cleanEnv.FEISHU_DAILY_RESET_TZ, undefined);
  assert.equal(cleanEnv.FEISHU_DAILY_RESET_NOTIFY, undefined);
});

test("getResetCycleKey handles Asia/Shanghai 05:00, year boundary, 00:00, and DST fall-back", () => {
  const sh5 = { hour: 5, minute: 0, timeZone: "Asia/Shanghai" };
  assert.equal(getResetCycleKey(Date.parse("2026-12-22T04:59:59+08:00"), sh5), "2026-12-21");
  assert.equal(getResetCycleKey(Date.parse("2026-12-22T05:00:00+08:00"), sh5), "2026-12-22");
  assert.equal(getResetCycleKey(Date.parse("2027-01-01T04:59:00+08:00"), sh5), "2026-12-31");
  assert.equal(getResetCycleKey(Date.parse("2027-01-01T05:00:00+08:00"), sh5), "2027-01-01");

  const sh0 = { hour: 0, minute: 0, timeZone: "Asia/Shanghai" };
  assert.equal(getResetCycleKey(Date.parse("2026-12-21T23:59:00+08:00"), sh0), "2026-12-21");
  assert.equal(getResetCycleKey(Date.parse("2026-12-22T00:00:00+08:00"), sh0), "2026-12-22");

  // America/New_York DST fall-back on 2026-11-01 (01:30 EDT and 01:30 EST both occur)
  const ny = { hour: 1, minute: 30, timeZone: "America/New_York" };
  const first130 = getResetCycleKey(Date.parse("2026-11-01T05:30:00Z"), ny); // 01:30 EDT
  const second130 = getResetCycleKey(Date.parse("2026-11-01T06:30:00Z"), ny); // 01:30 EST
  assert.equal(first130, "2026-11-01");
  assert.equal(second130, "2026-11-01");
  assert.equal(second130 > first130, false);
});

test("createDailyResetTracker persists state, defers when busy, serializes concurrency, and handles errors", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wanda-fs-daily-tracker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateFile = join(dir, "state.json");
  const resetStateFile = join(dir, DAILY_RESET_STATE_FILENAME);
  const dailyReset = { enabled: true, time: "05:00", hour: 5, minute: 0, timeZone: "Asia/Shanghai", notify: true };

  // 1. Startup at 22:30 -> same-cycle message at 22:35 does not reset
  let nowMs = Date.parse("2026-12-21T22:30:00+08:00");
  let newSessionCalls = 0;
  let activeSessionId = "sess_1";
  let turn = undefined;
  let queueItems = [];
  let pendingInteraction = false;
  let failNextNewSession = false;
  const loggedEvents = [];
  const loggedErrors = [];

  const mockManager = {
    snapshot: () => ({ state: { activeSessionId }, turn }),
    listQueue: () => ({ items: queueItems, paused: false }),
    async newSession() {
      if (failNextNewSession) {
        throw new Error("boom");
      }
      newSessionCalls += 1;
      await waitTick(15);
      activeSessionId = `sess_${newSessionCalls + 1}`;
    },
  };

  let tracker = createDailyResetTracker({
    dailyReset,
    stateFile,
    now: () => nowMs,
    logEvent: (m) => loggedEvents.push(m),
    logError: (e, m) => loggedErrors.push({ e, m }),
  });

  nowMs = Date.parse("2026-12-21T22:35:00+08:00");
  const r1 = await tracker.checkAndReset("feishu:c1", { manager: mockManager });
  assert.equal(r1.reset, false);
  assert.equal(r1.reason, "same_cycle");
  assert.equal(newSessionCalls, 0);

  // 2. Restart at 06:00 next day for a chat that had NO evening message -> still resets existing activeSessionId
  nowMs = Date.parse("2026-12-22T06:00:00+08:00");
  tracker = createDailyResetTracker({
    dailyReset,
    stateFile,
    now: () => nowMs,
    logEvent: (m) => loggedEvents.push(m),
    logError: (e, m) => loggedErrors.push({ e, m }),
  });
  const persisted = JSON.parse(readFileSync(resetStateFile, "utf8"));
  assert.equal(persisted.defaultCycle, "2026-12-21");

  nowMs = Date.parse("2026-12-22T08:00:00+08:00");
  let noticeCount = 0;
  const r2 = await tracker.checkAndReset("feishu:c2_no_evening_msg", {
    manager: mockManager,
    onReset: async ({ notice }) => {
      assert.match(notice, /05:00 Asia\/Shanghai/);
      noticeCount += 1;
    },
  });
  assert.equal(r2.reset, true);
  assert.equal(newSessionCalls, 1);
  assert.equal(noticeCount, 1);

  // 3. Chat with no activeSessionId advances cycle without calling newSession or sending notice
  activeSessionId = undefined;
  const rNoSess = await tracker.checkAndReset("feishu:c_empty", {
    manager: mockManager,
    onReset: async () => {
      noticeCount += 1;
    },
  });
  assert.equal(rNoSess.reset, false);
  assert.equal(rNoSess.reason, "no_active_session");
  assert.equal(newSessionCalls, 1);
  assert.equal(noticeCount, 1);

  // 4. Busy turn, queue, and pending interaction defer reset without advancing cycle
  activeSessionId = "sess_busy";
  turn = { turnId: "t1" };
  assert.equal((await tracker.checkAndReset("feishu:c_busy", { manager: mockManager })).reason, "busy");
  turn = undefined;
  queueItems = [{ id: "q1" }];
  assert.equal((await tracker.checkAndReset("feishu:c_busy", { manager: mockManager })).reason, "busy");
  queueItems = [];
  pendingInteraction = true;
  assert.equal(
    (await tracker.checkAndReset("feishu:c_busy", {
      manager: mockManager,
      hasPendingInteraction: () => pendingInteraction,
    })).reason,
    "busy",
  );
  pendingInteraction = false;
  assert.equal(newSessionCalls, 1);

  // Once idle, newSession error is caught gracefully and cycle is NOT advanced
  failNextNewSession = true;
  const rErr = await tracker.checkAndReset("feishu:c_busy", { manager: mockManager });
  assert.equal(rErr.reset, false);
  assert.equal(rErr.reason, "error");
  assert.equal(loggedErrors.length, 1);

  // Concurrent calls right after recovery only reset once and notify once
  failNextNewSession = false;
  let concurrentNotices = 0;
  const [rc1, rc2] = await Promise.all([
    tracker.checkAndReset("feishu:c_busy", {
      manager: mockManager,
      onReset: async () => {
        concurrentNotices += 1;
      },
    }),
    tracker.checkAndReset("feishu:c_busy", {
      manager: mockManager,
      onReset: async () => {
        concurrentNotices += 1;
      },
    }),
  ]);
  assert.equal([rc1.reset, rc2.reset].filter(Boolean).length, 1);
  assert.equal(concurrentNotices, 1);
  assert.equal(newSessionCalls, 2);
});

test("feishu bridge integrates daily reset with sessionAllow revocation, /status, /new, /resume, and notify:false", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wanda-fs-daily-bridge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let currentMs = Date.parse("2026-12-21T23:00:00+08:00");
  let activeSessionId = "sess_1";
  let sessionSeq = 1;
  let msgSeq = 1;
  const timeline = [];
  const sentTexts = [];
  const sentCards = [];
  const patchedCards = [];
  let listener;

  const fakeApi = {
    async sendCard(chatId, card) {
      const id = `om_card_${sentCards.length + 1}`;
      sentCards.push({ id, chatId, card });
      return id;
    },
    async patchCard(messageId, card) {
      patchedCards.push({ messageId, card });
    },
    async sendText(chatId, text) {
      sentTexts.push({ chatId, text });
      timeline.push(`text:${text}`);
      return `om_txt_${sentTexts.length}`;
    },
    async sendImage() { return "om_img"; },
    async sendFile() { return "om_file"; },
    async addReaction() { return "r_1"; },
    async deleteReaction() {},
  };

  const fakeManager = {
    onEvent(fn) {
      listener = fn;
      return () => { listener = undefined; };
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
      timeline.push(`newSession:${activeSessionId}`);
    },
    async listSessions() {
      return [{ sessionId: "sess_saved", title: "Saved", cwd: dir }];
    },
    async resolveSession(_chatKey, arg) {
      return { sessionId: arg || "sess_saved", title: "Saved", cwd: dir };
    },
    async resumeSession(_chatKey, session) {
      activeSessionId = session.sessionId;
      timeline.push(`resumeSession:${activeSessionId}`);
    },
    async prompt(_chatKey, text) {
      timeline.push(`prompt:${activeSessionId}:${text}`);
      const turn = {
        turnId: `t_${msgSeq}`,
        startedAt: currentMs,
        thoughtChars: 0,
        currentSegmentText: "ok",
        completedSegments: [],
        completedTools: 0,
        failedTools: 0,
        activeTools: new Map(),
        pendingApprovals: new Set(),
        pendingQuestions: new Set(),
      };
      listener?.({ kind: "turn-start", chatKey: "feishu:oc_1", turn });
      listener?.({ kind: "turn-end", chatKey: "feishu:oc_1", turn, outcome: "completed", origin: "interactive" });
    },
  };

  const makeBridge = (notify) =>
    createFeishuBridge({
      config: {
        core: { defaultCwd: dir, stateFile: join(dir, "state.json") },
        feishu: {
          allowedOpenIds: new Set(["ou_allowed_12345678"]),
          allowGroup: false,
          replyWithOpenIdHint: true,
          streamThrottleMs: 300,
          maxInboundBytes: 1024 * 1024,
          enableReactions: false,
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
      manager: fakeManager,
      api: fakeApi,
      now: () => currentMs,
      getBackendInfo: () => ({ wandaVersion: "3.0.1", version: "1.6.0", pid: 100, connected: true }),
      getWsStatus: () => ({ state: "connected" }),
    });

  const sendMsg = async (text) => {
    msgSeq += 1;
    bridge.handleMessageEvent({
      event_id: `ev_${msgSeq}`,
      sender: { sender_type: "user", sender_id: { open_id: "ou_allowed_12345678" } },
      message: {
        message_id: `om_${msgSeq}`,
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text }),
      },
    });
    await waitTick();
  };

  let bridge = makeBridge(true);

  // Enable Session Allow proactively on sess_1
  await sendMsg("/approve session");
  assert.ok(sentTexts.some((t) => t.text.includes("Session Allow")));
  const allowCard = sentCards.find((c) => c.card?.header?.template !== undefined && JSON.stringify(c.card).includes("session_allow"));
  assert.ok(allowCard);

  // 23:00 prompt -> no reset
  timeline.length = 0;
  await sendMsg("late-night");
  assert.equal(activeSessionId, "sess_1");
  assert.deepEqual(timeline, ["prompt:sess_1:late-night"]);

  // 04:59 next morning -> still no reset
  currentMs = Date.parse("2026-12-22T04:59:00+08:00");
  timeline.length = 0;
  await sendMsg("before-5");
  assert.equal(activeSessionId, "sess_1");
  assert.deepEqual(timeline, ["prompt:sess_1:before-5"]);

  // 05:00 -> resets, revokes Session Allow, sends notice BEFORE prompt
  currentMs = Date.parse("2026-12-22T05:00:00+08:00");
  timeline.length = 0;
  patchedCards.length = 0;
  await sendMsg("at-5");
  assert.equal(activeSessionId, "sess_2");
  assert.equal(timeline[0], "newSession:sess_2");
  assert.match(timeline[1], /^text:.*05:00 Asia\/Shanghai/);
  assert.equal(timeline[2], "prompt:sess_2:at-5");
  assert.ok(patchedCards.some((p) => p.messageId === allowCard.id && p.card.header.template === "grey"));

  // 08:00 same cycle -> no second reset
  currentMs = Date.parse("2026-12-22T08:00:00+08:00");
  timeline.length = 0;
  await sendMsg("at-8");
  assert.equal(activeSessionId, "sess_2");
  assert.deepEqual(timeline, ["prompt:sess_2:at-8"]);

  // /status includes 05:00 and Asia/Shanghai
  sentCards.length = 0;
  await sendMsg("/status");
  const statusCardText = JSON.stringify(sentCards.at(-1)?.card ?? {});
  assert.match(statusCardText, /05:00/);
  assert.match(statusCardText, /Asia\/Shanghai/);
  assert.doesNotMatch(statusCardText, /Session Allow 已开启/);

  // Next day after 05:00: /new marks cycle so following prompt doesn't double-reset
  currentMs = Date.parse("2026-12-23T06:00:00+08:00");
  timeline.length = 0;
  await sendMsg("/new");
  assert.equal(activeSessionId, "sess_3");
  await sendMsg("after-new");
  assert.equal(activeSessionId, "sess_3");
  assert.equal(timeline.filter((e) => e.startsWith("newSession:")).length, 1);

  // Day after: /resume marks cycle so following prompt doesn't wipe resumed session
  currentMs = Date.parse("2026-12-24T06:00:00+08:00");
  timeline.length = 0;
  await sendMsg("/resume sess_saved");
  assert.equal(activeSessionId, "sess_saved");
  await sendMsg("after-resume");
  assert.equal(activeSessionId, "sess_saved");
  assert.equal(timeline.filter((e) => e.startsWith("newSession:")).length, 0);

  bridge.dispose();

  // notify: false resets silently
  bridge = makeBridge(false);
  currentMs = Date.parse("2026-12-25T05:10:00+08:00");
  timeline.length = 0;
  sentTexts.length = 0;
  await sendMsg("silent");
  assert.equal(activeSessionId, "sess_4");
  assert.deepEqual(timeline, ["newSession:sess_4", "prompt:sess_4:silent"]);
  assert.equal(sentTexts.some((t) => t.text.includes("已跨过每日重置时间")), false);
  bridge.dispose();
});
