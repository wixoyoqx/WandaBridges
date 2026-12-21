import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { parseDailyResetTime, validateTimeZone } from "./daily-reset.js";
import { expandPath, loadCoreRuntimeConfig, registerSecret } from "./wanda-core.js";

export const DEFAULT_WEIXIN_BASE_URL = "https://ilinkai.weixin.qq.com";
export const DEFAULT_WEIXIN_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
export const DEFAULT_WEIXIN_BOT_TYPE = "3";

const SECRET_ENV_KEYS = [
  "WEIXIN_BOT_TOKEN",
  "WEIXIN_ACCOUNT_ID",
  "WEIXIN_ALLOWED_USER_IDS",
  "WEIXIN_ROUTE_TAG",
  "FEISHU_APP_ID",
  "FEISHU_APP_SECRET",
  "FEISHU_ALLOWED_OPEN_IDS",
  "FEISHU_ENCRYPT_KEY",
  "FEISHU_VERIFICATION_TOKEN",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_ALLOWED_USER_IDS",
];

// WeChat iLink user IDs typically look like `xxxx@im.wechat` or alphanumeric/underscore/dot/hyphen/at strings.
const USER_ID_PATTERN = /^[a-zA-Z0-9_.@-]{3,160}$/;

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

function normalizeHttpUrl(raw, fallback, name) {
  const value = String(raw ?? "").trim() || fallback;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} 不是合法的 URL: ${value}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`${name} 仅支持 http/https 协议`);
  }
  return value.replace(/\/+$/, "");
}

export function isValidWeixinUserId(id) {
  return USER_ID_PATTERN.test(String(id ?? "").trim());
}

export function parseAllowedUserIds(raw) {
  if (!raw || !String(raw).trim()) return new Set();
  const ids = String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const id of ids) {
    if (!isValidWeixinUserId(id)) {
      throw new Error(`WEIXIN_ALLOWED_USER_IDS 包含无效的微信用户 ID 格式: ${id}`);
    }
  }
  return new Set(ids);
}

/**
 * Strip WeChat, Feishu & Telegram credentials before passing env to backend child processes.
 */
export function sanitizeWeixinChildEnv(env = process.env) {
  const clean = { ...env };
  for (const key of SECRET_ENV_KEYS) {
    delete clean[key];
  }
  for (const key of Object.keys(clean)) {
    if (key.startsWith("WEIXIN_") || key.startsWith("FEISHU_")) {
      delete clean[key];
    }
  }
  return clean;
}

export function loadWeixinConfig(env = process.env, home = homedir(), options = {}) {
  const botToken = String(env.WEIXIN_BOT_TOKEN ?? "").trim();
  const accountId = String(env.WEIXIN_ACCOUNT_ID ?? "").trim();
  const baseUrl = normalizeHttpUrl(env.WEIXIN_BASE_URL, DEFAULT_WEIXIN_BASE_URL, "WEIXIN_BASE_URL");
  const cdnBaseUrl = normalizeHttpUrl(
    env.WEIXIN_CDN_BASE_URL,
    DEFAULT_WEIXIN_CDN_BASE_URL,
    "WEIXIN_CDN_BASE_URL",
  );
  const botType = String(env.WEIXIN_BOT_TYPE ?? DEFAULT_WEIXIN_BOT_TYPE).trim() || DEFAULT_WEIXIN_BOT_TYPE;
  const routeTag = String(env.WEIXIN_ROUTE_TAG ?? "").trim() || undefined;

  if (!options.allowMissingCredentials) {
    if (!botToken) {
      throw new Error("缺少 WEIXIN_BOT_TOKEN，请运行 `wanda-weixin qr` 扫码绑定微信机器人");
    }
    if (!accountId) {
      throw new Error("缺少 WEIXIN_ACCOUNT_ID，请运行 `wanda-weixin qr` 扫码绑定微信机器人");
    }
  }

  if (botToken) {
    registerSecret(botToken);
  }

  const allowedUserIds = parseAllowedUserIds(env.WEIXIN_ALLOWED_USER_IDS);
  const enableTyping = parseBool(env.WEIXIN_ENABLE_TYPING, true);
  const replyWithUserIdHint = parseBool(env.WEIXIN_USER_ID_HINT_WHEN_EMPTY, true);
  const maxInboundBytes =
    parsePositiveInt(env.WEIXIN_MAX_INBOUND_MB, 20, 1, 50, "WEIXIN_MAX_INBOUND_MB") * 1024 * 1024;
  const pollTimeoutMs = parsePositiveInt(
    env.WEIXIN_POLL_TIMEOUT_MS,
    35_000,
    5_000,
    120_000,
    "WEIXIN_POLL_TIMEOUT_MS",
  );

  const dailyResetTime = parseDailyResetTime(env.WEIXIN_DAILY_RESET_TIME, "WEIXIN_DAILY_RESET_TIME");
  const dailyResetTz = validateTimeZone(env.WEIXIN_DAILY_RESET_TZ, "WEIXIN_DAILY_RESET_TZ");
  const dailyResetNotify = parseBool(env.WEIXIN_DAILY_RESET_NOTIFY, true);

  // Default STATE_FILE and DEFAULT_CWD under WANDA_HOME so it never collides with Telegram or Feishu Wanda.
  const wandaHomeRaw = (env.WANDA_HOME?.trim() || "~/.wanda").replace(/\/+$/, "");
  const stateFileRaw = env.STATE_FILE?.trim() || `${wandaHomeRaw}/weixin/state/state.json`;
  const coreEnv = {
    ...env,
    STATE_FILE: stateFileRaw,
    DEFAULT_CWD: env.DEFAULT_CWD?.trim() || `${wandaHomeRaw}/workspace`,
    WANDA_HOME: wandaHomeRaw,
  };
  const core = loadCoreRuntimeConfig(coreEnv, home, { readOnly: options.readOnly });
  const stateDir = dirname(expandPath(stateFileRaw, home));

  return {
    core,
    weixin: {
      botToken,
      accountId,
      baseUrl,
      cdnBaseUrl,
      botType,
      routeTag,
      allowedUserIds,
      enableTyping,
      replyWithUserIdHint,
      maxInboundBytes,
      pollTimeoutMs,
      stateDir,
      syncBufFile: resolve(stateDir, "sync-buf.json"),
      contextTokensFile: resolve(stateDir, "context-tokens.json"),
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
