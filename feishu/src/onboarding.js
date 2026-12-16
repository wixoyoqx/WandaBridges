import * as lark from "@larksuiteoapi/node-sdk";
import QRCode from "qrcode";

export const FEISHU_ACCOUNTS_DOMAIN = "accounts.feishu.cn";
export const LARK_ACCOUNTS_DOMAIN = "accounts.larksuite.com";

const OPEN_ID_PATTERN = /^ou_[a-zA-Z0-9_-]{8,128}$/;

/**
 * Minimum required Feishu tenant scopes, events, and callbacks for Wanda Feishu Bridge.
 * Keep in sync with API calls in `feishu-api.js` and handlers in `index.js`.
 */
export const WANDA_FEISHU_SCOPES = Object.freeze([
  "im:message",
  "im:message.p2p_msg:readonly",
  "im:message.group_at_msg:readonly",
  "im:message:send_as_bot",
  "im:message:update",
  "im:resource",
  "im:message.reactions:write_only",
]);

export const WANDA_FEISHU_EVENTS = Object.freeze([
  "im.message.receive_v1",
]);

export const WANDA_FEISHU_CALLBACKS = Object.freeze([
  "card.action.trigger",
]);

/**
 * Build the `addons` payload passed to `lark.registerApp()`.
 * By default `preset: false` uses the minimal bot base (bot capability + WebSocket long connection)
 * and requests only the exact permissions, events, and callbacks Wanda actually needs.
 */
export function buildWandaAddons(options = {}) {
  const { includeDefaultPreset = false } = options;
  return {
    preset: Boolean(includeDefaultPreset),
    scopes: {
      tenant: [...WANDA_FEISHU_SCOPES],
    },
    events: {
      items: {
        tenant: [...WANDA_FEISHU_EVENTS],
      },
    },
    callbacks: {
      items: [...WANDA_FEISHU_CALLBACKS],
    },
  };
}

/**
 * Build the `appPreset` payload for new app creation.
 * Keeps defaults concise ASCII so the QR code stays compact and easy to scan on any screen;
 * users can still customize the bot name/avatar on the phone confirmation page.
 */
export function buildWandaAppPreset(options = {}) {
  const name = String(options.name ?? "").trim() || "Wanda";
  const desc = String(options.desc ?? "").trim() || "Wanda AI Assistant";
  return { name, desc };
}

/**
 * Resolve the accounts domain host for `lark.registerApp()`.
 */
export function resolveAccountsDomain(domain) {
  const normalized = String(domain ?? "feishu").trim().toLowerCase();
  if (normalized === "lark") return LARK_ACCOUNTS_DOMAIN;
  if (normalized === "feishu" || !normalized) return FEISHU_ACCOUNTS_DOMAIN;
  throw new Error(`不支持的域名参数: ${domain}（仅支持 feishu 或 lark）`);
}

/**
 * Merge a newly obtained open_id into an existing comma-separated FEISHU_ALLOWED_OPEN_IDS string.
 */
export function mergeAllowedOpenIds(existingRaw, newOpenId) {
  const list = [];
  const seen = new Set();

  for (const part of String(existingRaw ?? "").split(",")) {
    const id = part.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      list.push(id);
    }
  }

  const candidate = String(newOpenId ?? "").trim();
  if (candidate && OPEN_ID_PATTERN.test(candidate) && !seen.has(candidate)) {
    seen.add(candidate);
    list.push(candidate);
  }

  return list.join(",");
}

/**
 * Mask a secret string for safe terminal logging.
 */
export function maskSecret(secret) {
  const s = String(secret ?? "");
  if (s.length <= 8) return "********";
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

/**
 * Format user-friendly Chinese error message for `lark.registerApp()` errors.
 */
export function formatRegistrationError(error) {
  const code = error?.code;
  const description = error?.description || (error instanceof Error ? error.message : String(error));
  switch (code) {
    case "access_denied":
      return "你已在飞书端取消或拒绝了授权，本次配置未修改。";
    case "expired_token":
      return "二维码已过期或等待超时，请重新运行命令生成新二维码。";
    case "abort":
      return "已取消扫码授权。";
    default:
      return code ? `扫码创建/授权失败 (${code}): ${description}` : `扫码创建/授权失败: ${description}`;
  }
}

/**
 * Render a URL as a compact, high-contrast terminal QR code (Unicode half-blocks).
 */
export async function renderTerminalQr(url) {
  return QRCode.toString(url, {
    type: "terminal",
    small: true,
    errorCorrectionLevel: "L",
  });
}

/**
 * Run Feishu/Lark QR code onboarding via official `lark.registerApp()` (RFC 8628 Device Flow).
 *
 * Supports two modes:
 * - Create new app (`mode: "create"`, default): sets `createOnly: true` + `appPreset` + `addons`.
 * - Update existing app (`mode: "update"`, requires `appId`): updates permissions/events/callbacks diff.
 */
export async function runQrOnboarding(options = {}) {
  const {
    mode = "create",
    appId: existingAppId,
    domain = "feishu",
    name,
    desc,
    includeDefaultPreset = false,
    signal,
    registerAppFn = lark.registerApp,
    renderQrFn = renderTerminalQr,
    onQrRendered,
    onStatus,
  } = options;

  const isUpdate = mode === "update";
  if (isUpdate) {
    const trimmedId = String(existingAppId ?? "").trim();
    if (!/^cli_[0-9a-fA-F]{16}$/.test(trimmedId)) {
      throw new Error("更新模式需要提供有效的飞书 App ID（以 cli_ 开头的 20 位字符串）");
    }
  }

  const accountsDomain = resolveAccountsDomain(domain);
  const addons = buildWandaAddons({ includeDefaultPreset });

  const registerOptions = {
    domain: accountsDomain,
    larkDomain: LARK_ACCOUNTS_DOMAIN,
    source: "wanda-feishu",
    signal,
    addons,
    onQRCodeReady(info) {
      Promise.resolve(renderQrFn(info.url))
        .then((qrText) => {
          onQrRendered?.({
            url: info.url,
            expireIn: info.expireIn,
            qrText,
          });
        })
        .catch(() => {
          onQrRendered?.({
            url: info.url,
            expireIn: info.expireIn,
            qrText: "",
          });
        });
    },
    onStatusChange(info) {
      onStatus?.(info);
    },
  };

  if (isUpdate) {
    registerOptions.appId = String(existingAppId).trim();
  } else {
    registerOptions.createOnly = true;
    registerOptions.appPreset = buildWandaAppPreset({ name, desc });
  }

  const result = await registerAppFn(registerOptions);
  if (!result?.client_id || !result?.client_secret) {
    throw new Error("飞书授权完成但未返回完整的应用凭证（client_id / client_secret）");
  }

  const resolvedBrand = result.user_info?.tenant_brand === "lark"
    ? "lark"
    : result.user_info?.tenant_brand === "feishu"
      ? "feishu"
      : domain === "lark"
        ? "lark"
        : "feishu";

  const openId = result.user_info?.open_id && OPEN_ID_PATTERN.test(result.user_info.open_id)
    ? result.user_info.open_id
    : undefined;

  return {
    appId: result.client_id,
    appSecret: result.client_secret,
    domain: resolvedBrand,
    openId,
  };
}
