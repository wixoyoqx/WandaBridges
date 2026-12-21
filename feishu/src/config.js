import { homedir } from "node:os";
import { parseDailyResetTime, validateTimeZone } from "./daily-reset.js";
import { loadCoreRuntimeConfig, registerSecret } from "./wanda-core.js";

const FEISHU_SECRET_ENV_KEYS = [
  "FEISHU_APP_ID",
  "FEISHU_APP_SECRET",
  "FEISHU_ALLOWED_OPEN_IDS",
  "FEISHU_ENCRYPT_KEY",
  "FEISHU_VERIFICATION_TOKEN",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_ALLOWED_USER_IDS",
];

const OPEN_ID_PATTERN = /^ou_[a-zA-Z0-9_-]{8,128}$/;

function parseBool(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  throw new Error(`布尔配置值无效: ${normalized}`);
}

function parsePositiveInt(value, fallback, min, max, name) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const parsed = Number(String(value).trim());
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} 必须为 ${min} 到 ${max} 之间的整数`);
  }
  return parsed;
}

export function parseAllowedOpenIds(raw) {
  if (!raw || !String(raw).trim()) return new Set();
  const ids = String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const id of ids) {
    if (!OPEN_ID_PATTERN.test(id)) {
      throw new Error(`FEISHU_ALLOWED_OPEN_IDS 包含无效的 open_id 格式（应为 ou_ 开头）`);
    }
  }
  return new Set(ids);
}

/**
 * Strip Feishu & Telegram credentials before passing env to backend child processes.
 */
export function sanitizeFeishuChildEnv(env = process.env) {
  const clean = { ...env };
  for (const key of FEISHU_SECRET_ENV_KEYS) {
    delete clean[key];
  }
  for (const key of Object.keys(clean)) {
    if (key.startsWith("FEISHU_")) delete clean[key];
  }
  return clean;
}

export function loadFeishuConfig(env = process.env, home = homedir(), options = {}) {
  const appId = String(env.FEISHU_APP_ID ?? "").trim();
  const appSecret = String(env.FEISHU_APP_SECRET ?? "").trim();
  const domainRaw = String(env.FEISHU_DOMAIN ?? "feishu").trim().toLowerCase();
  if (domainRaw !== "feishu" && domainRaw !== "lark") {
    throw new Error("FEISHU_DOMAIN 仅支持 feishu 或 lark");
  }

  if (!options.allowMissingCredentials) {
    if (!appId || appId.includes("your_app_id")) {
      throw new Error("缺少 FEISHU_APP_ID，请在 ~/.wanda/feishu/.env 中填入飞书应用的 App ID");
    }
    if (!/^cli_[0-9a-fA-F]{16}$/.test(appId)) {
      throw new Error("FEISHU_APP_ID 格式无效（飞书自建应用 App ID 应为 cli_ 开头的 20 位字符串）");
    }
    if (!appSecret || appSecret.includes("your_app_secret")) {
      throw new Error("缺少 FEISHU_APP_SECRET，请在 ~/.wanda/feishu/.env 中填入飞书应用的 App Secret");
    }
  }

  if (appSecret && !appSecret.includes("your_app_secret")) {
    registerSecret(appSecret);
  }

  const allowedOpenIds = parseAllowedOpenIds(env.FEISHU_ALLOWED_OPEN_IDS);
  const allowGroup = parseBool(env.FEISHU_ALLOW_GROUP, false);
  const replyWithOpenIdHint = parseBool(env.FEISHU_OPEN_ID_HINT_WHEN_EMPTY, true);
  const streamThrottleMs = parsePositiveInt(env.FEISHU_STREAM_THROTTLE_MS, 1200, 300, 10000, "FEISHU_STREAM_THROTTLE_MS");
  const maxInboundBytes = parsePositiveInt(env.FEISHU_MAX_INBOUND_MB, 20, 1, 50, "FEISHU_MAX_INBOUND_MB") * 1024 * 1024;
  const enableReactions = parseBool(env.FEISHU_ENABLE_REACTIONS, true);

  const autoSkillEnabled = parseBool(env.FEISHU_AUTO_SKILL_ENABLED, true);
  const autoSkillModeRaw = String(env.FEISHU_AUTO_SKILL_MODE ?? "propose").trim().toLowerCase();
  if (autoSkillModeRaw !== "propose" && autoSkillModeRaw !== "auto_md") {
    throw new Error("FEISHU_AUTO_SKILL_MODE 仅支持 propose 或 auto_md");
  }
  const autoSkillMinTools = parsePositiveInt(env.FEISHU_AUTO_SKILL_MIN_TOOLS, 5, 1, 50, "FEISHU_AUTO_SKILL_MIN_TOOLS");
  const autoSkillCooldownSec = parsePositiveInt(env.FEISHU_AUTO_SKILL_COOLDOWN_SEC, 180, 0, 86400, "FEISHU_AUTO_SKILL_COOLDOWN_SEC");
  const autoSkillModel = String(env.FEISHU_AUTO_SKILL_MODEL ?? "gemini-4-hydrogen-medium").trim() || "gemini-4-hydrogen-medium";
  const autoSkillTimeoutMs = parsePositiveInt(env.FEISHU_AUTO_SKILL_TIMEOUT_SEC, 90, 15, 300, "FEISHU_AUTO_SKILL_TIMEOUT_SEC") * 1000;

  const dailyResetTime = parseDailyResetTime(env.FEISHU_DAILY_RESET_TIME, "FEISHU_DAILY_RESET_TIME");
  const dailyResetTz = validateTimeZone(env.FEISHU_DAILY_RESET_TZ, "FEISHU_DAILY_RESET_TZ");
  const dailyResetNotify = parseBool(env.FEISHU_DAILY_RESET_NOTIFY, true);

  // Default STATE_FILE and DEFAULT_CWD under WANDA_HOME so it never collides with Telegram Wanda.
  const wandaHomeRaw = (env.WANDA_HOME?.trim() || "~/.wanda").replace(/\/+$/, "");
  const coreEnv = {
    ...env,
    STATE_FILE: env.STATE_FILE?.trim() || `${wandaHomeRaw}/feishu/state/state.json`,
    DEFAULT_CWD: env.DEFAULT_CWD?.trim() || `${wandaHomeRaw}/workspace`,
    WANDA_HOME: wandaHomeRaw,
  };
  const core = loadCoreRuntimeConfig(coreEnv, home, { readOnly: options.readOnly });

  return {
    core,
    feishu: {
      appId,
      appSecret,
      domain: domainRaw,
      allowedOpenIds,
      allowGroup,
      replyWithOpenIdHint,
      streamThrottleMs,
      maxInboundBytes,
      enableReactions,
      autoSkill: {
        enabled: autoSkillEnabled,
        mode: autoSkillModeRaw,
        minTools: autoSkillMinTools,
        cooldownSec: autoSkillCooldownSec,
        model: autoSkillModel,
        timeoutMs: autoSkillTimeoutMs,
      },
      dailyReset: {
        enabled: Boolean(dailyResetTime),
        time: dailyResetTime ? dailyResetTime.formatted : null,
        hour: dailyResetTime ? dailyResetTime.hour : null,
        minute: dailyResetTime ? dailyResetTime.minute : null,
        timeZone: dailyResetTz,
        notify: dailyResetNotify,
      },
    },
  };
}
