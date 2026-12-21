import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const DAILY_RESET_STATE_FILENAME = "daily-reset-state.json";
export const DEFAULT_DAILY_RESET_TZ = "Asia/Shanghai";

const TIME_PATTERN = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const CYCLE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DISABLED_VALUES = new Set(["off", "false", "none", "disabled"]);

const formatterCache = new Map();

function getFormatter(timeZone) {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

export function parseDailyResetTime(raw, envName = "FEISHU_DAILY_RESET_TIME") {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed || DISABLED_VALUES.has(trimmed.toLowerCase())) {
    return null;
  }
  const match = TIME_PATTERN.exec(trimmed);
  if (!match) {
    throw new Error(`${envName} 格式无效: "${trimmed}"（应为 24 小时制 HH:MM，例如 05:00，或留空/off 关闭）`);
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const formatted = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  return { hour, minute, formatted };
}

export function validateTimeZone(raw, envName = "FEISHU_DAILY_RESET_TZ") {
  const tz = String(raw ?? "").trim() || DEFAULT_DAILY_RESET_TZ;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(0);
  } catch (error) {
    if (error instanceof RangeError) {
      throw new Error(`${envName} 时区无效: "${tz}"（请填写合法的 IANA 时区名称，例如 Asia/Shanghai）`);
    }
    throw error;
  }
  return tz;
}

export function getResetCycleKey(timestampMs, { hour, minute, timeZone }) {
  const parts = getFormatter(timeZone).formatToParts(new Date(timestampMs));
  const map = {};
  for (const part of parts) {
    if (part.type !== "literal") {
      map[part.type] = part.value;
    }
  }
  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  let localHour = Number(map.hour);
  if (localHour === 24) localHour = 0;
  const localMinute = Number(map.minute);

  if (localHour * 60 + localMinute >= hour * 60 + minute) {
    return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  const prev = new Date(Date.UTC(year, month - 1, day - 1));
  return `${String(prev.getUTCFullYear()).padStart(4, "0")}-${String(prev.getUTCMonth() + 1).padStart(2, "0")}-${String(prev.getUTCDate()).padStart(2, "0")}`;
}

export function formatDailyResetNotice({ time, timeZone }) {
  return `🌅 已跨过每日重置时间（${time} ${timeZone}），已自动开启全新会话（如需回到旧线程可发送 /sessions 查看并用 /resume 恢复）。`;
}

function readStateFile(filePath) {
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    if (!raw || typeof raw !== "object") return null;
    const defaultCycle = typeof raw.defaultCycle === "string" && CYCLE_KEY_PATTERN.test(raw.defaultCycle)
      ? raw.defaultCycle
      : undefined;
    const chats = {};
    if (raw.chats && typeof raw.chats === "object") {
      for (const [key, val] of Object.entries(raw.chats)) {
        if (val && typeof val === "object" && typeof val.cycle === "string" && CYCLE_KEY_PATTERN.test(val.cycle)) {
          chats[key] = {
            cycle: val.cycle,
            updatedAt: Number.isFinite(val.updatedAt) ? val.updatedAt : 0,
          };
        }
      }
    }
    return { version: 1, defaultCycle, chats };
  } catch {
    return null;
  }
}

function writeStateFile(filePath, state, logError) {
  try {
    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = resolve(dir, `.${DAILY_RESET_STATE_FILENAME}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (error) {
    logError?.(error, { phase: "persist_state", filePath });
  }
}

export function createDailyResetTracker({
  dailyReset,
  stateFile,
  now = () => Date.now(),
  logEvent,
  logError,
} = {}) {
  const cfg = dailyReset && dailyReset.enabled
    ? {
        enabled: true,
        time: dailyReset.time,
        hour: dailyReset.hour,
        minute: dailyReset.minute,
        timeZone: dailyReset.timeZone || DEFAULT_DAILY_RESET_TZ,
        notify: dailyReset.notify !== false,
      }
    : {
        enabled: false,
        time: dailyReset?.time ?? null,
        hour: dailyReset?.hour ?? null,
        minute: dailyReset?.minute ?? null,
        timeZone: dailyReset?.timeZone || DEFAULT_DAILY_RESET_TZ,
        notify: dailyReset?.notify !== false,
      };

  if (!cfg.enabled) {
    return {
      enabled: false,
      config: cfg,
      markCurrentCycle() {},
      async checkAndReset() {
        return { reset: false, reason: "disabled" };
      },
    };
  }

  const statePath = stateFile ? resolve(dirname(stateFile), DAILY_RESET_STATE_FILENAME) : undefined;
  const loaded = statePath ? readStateFile(statePath) : null;
  const state = loaded ?? { version: 1, defaultCycle: undefined, chats: {} };

  if (!state.defaultCycle) {
    state.defaultCycle = getResetCycleKey(now(), cfg);
    if (statePath) {
      writeStateFile(statePath, state, logError);
    }
  }

  const persist = () => {
    if (statePath) {
      writeStateFile(statePath, state, logError);
    }
  };

  const pendingByChat = new Map();

  function markCurrentCycle(chatKey, ts = now()) {
    const cycle = getResetCycleKey(ts, cfg);
    state.chats[chatKey] = { cycle, updatedAt: ts };
    persist();
    return cycle;
  }

  async function runCheck(chatKey, { manager, hasPendingInteraction, onReset } = {}) {
    const ts = now();
    const currentCycle = getResetCycleKey(ts, cfg);
    const previousCycle = state.chats[chatKey]?.cycle ?? state.defaultCycle;

    if (!(currentCycle > previousCycle)) {
      if (!state.chats[chatKey]) {
        state.chats[chatKey] = { cycle: currentCycle, updatedAt: ts };
        persist();
      }
      return { reset: false, reason: "same_cycle", currentCycle, previousCycle };
    }

    const snap = manager?.snapshot?.(chatKey);
    const queueLen = manager?.listQueue?.(chatKey)?.items?.length ?? 0;
    const isBusy = Boolean(snap?.turn) || queueLen > 0 || Boolean(hasPendingInteraction?.());
    if (isBusy) {
      return { reset: false, reason: "busy", currentCycle, previousCycle };
    }

    if (!snap?.state?.activeSessionId) {
      state.chats[chatKey] = { cycle: currentCycle, updatedAt: ts };
      persist();
      return { reset: false, reason: "no_active_session", currentCycle, previousCycle };
    }

    try {
      await manager.newSession(chatKey);
    } catch (error) {
      logError?.(error, { phase: "new_session", chatKey, previousCycle, currentCycle });
      return { reset: false, reason: "error", error };
    }

    state.chats[chatKey] = { cycle: currentCycle, updatedAt: ts };
    persist();

    logEvent?.({
      chatKey,
      previousCycle,
      currentCycle,
      time: cfg.time,
      timeZone: cfg.timeZone,
      notify: cfg.notify,
    });

    if (onReset) {
      await onReset({
        previousCycle,
        currentCycle,
        notice: cfg.notify ? formatDailyResetNotice(cfg) : undefined,
      });
    }

    return { reset: true, previousCycle, currentCycle };
  }

  async function checkAndReset(chatKey, options) {
    while (pendingByChat.has(chatKey)) {
      await pendingByChat.get(chatKey);
    }
    const task = runCheck(chatKey, options);
    pendingByChat.set(chatKey, task);
    try {
      return await task;
    } finally {
      if (pendingByChat.get(chatKey) === task) {
        pendingByChat.delete(chatKey);
      }
    }
  }

  return {
    enabled: true,
    config: cfg,
    markCurrentCycle,
    checkAndReset,
  };
}
