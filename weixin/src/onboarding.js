import QRCode from "qrcode";
import {
  DEFAULT_WEIXIN_BASE_URL,
  DEFAULT_WEIXIN_BOT_TYPE,
  isValidWeixinUserId,
} from "./config.js";
import { apiGetFetch, apiPostFetch } from "./ilink-api.js";

export const QR_LONG_POLL_TIMEOUT_MS = 35_000;
export const DEFAULT_QR_LOGIN_TIMEOUT_MS = 8 * 60 * 1000;
export const MAX_QR_REFRESH_COUNT = 3;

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
 * Merge a newly obtained ilink_user_id into an existing comma-separated WEIXIN_ALLOWED_USER_IDS string.
 */
export function mergeAllowedUserIds(existingRaw, newUserId) {
  const list = [];
  const seen = new Set();

  for (const part of String(existingRaw ?? "").split(",")) {
    const id = part.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      list.push(id);
    }
  }

  const candidate = String(newUserId ?? "").trim();
  if (candidate && isValidWeixinUserId(candidate) && !seen.has(candidate)) {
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
 * Format user-friendly Chinese error messages for WeChat QR login errors.
 */
export function formatLoginError(error) {
  const code = error?.code;
  const message = error instanceof Error ? error.message : String(error);
  switch (code) {
    case "abort":
      return "已取消微信扫码连接。";
    case "timeout":
      return "等待微信扫码超时，请重新运行 `wanda-weixin qr` 生成新二维码。";
    case "expired":
      return "二维码多次过期失效，请重新运行 `wanda-weixin qr` 再试。";
    case "verify_code_blocked":
      return "配对验证码多次输入错误，请稍后重新运行 `wanda-weixin qr`。";
    default:
      return `微信扫码连接失败: ${message}`;
  }
}

function makeCodedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeCodedError("abort", "Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeCodedError("abort", "Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function fetchBotQrCode({
  baseUrl = DEFAULT_WEIXIN_BASE_URL,
  botType = DEFAULT_WEIXIN_BOT_TYPE,
  localTokenList = [],
  routeTag,
  abortSignal,
  fetchFn = fetch,
} = {}) {
  const raw = await apiPostFetch({
    baseUrl,
    endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
    body: { local_token_list: localTokenList },
    routeTag,
    timeoutMs: 15_000,
    abortSignal,
    label: "getBotQrCode",
    fetchFn,
  });
  const parsed = JSON.parse(raw);
  if (!parsed?.qrcode || !parsed?.qrcode_img_content) {
    throw new Error("微信服务端未返回有效的二维码数据（qrcode / qrcode_img_content）");
  }
  return {
    qrcode: String(parsed.qrcode),
    qrcodeUrl: String(parsed.qrcode_img_content),
  };
}

export async function pollBotQrStatus({
  baseUrl = DEFAULT_WEIXIN_BASE_URL,
  qrcode,
  verifyCode,
  routeTag,
  timeoutMs = QR_LONG_POLL_TIMEOUT_MS,
  abortSignal,
  fetchFn = fetch,
}) {
  let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
  if (verifyCode) {
    endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`;
  }
  try {
    const raw = await apiGetFetch({
      baseUrl,
      endpoint,
      routeTag,
      timeoutMs,
      abortSignal,
      label: "getQrCodeStatus",
      fetchFn,
    });
    return JSON.parse(raw);
  } catch (error) {
    if (abortSignal?.aborted) {
      throw makeCodedError("abort", "Aborted");
    }
    if (error instanceof Error && error.name === "AbortError") {
      return { status: "wait" };
    }
    // Transient gateway/network timeout -> continue polling as "wait"
    return { status: "wait", _transientError: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Run WeChat iLink Bot QR-code login onboarding (matching Hermes / OpenClaw protocol).
 *
 * Handles:
 * - `wait`
 * - `scaned`
 * - `need_verifycode` (interactive pairing code prompt via `promptVerifyCode`)
 * - `verify_code_blocked` (auto-refresh QR)
 * - `scaned_but_redirect` (IDC redirect host switching)
 * - `binded_redirect` (bot already bound to this local token)
 * - `expired` (auto-refresh QR up to MAX_QR_REFRESH_COUNT times)
 * - `confirmed` -> returns `{ botToken, accountId, baseUrl, userId }`
 */
export async function runQrOnboarding(options = {}) {
  const {
    baseUrl = DEFAULT_WEIXIN_BASE_URL,
    botType = DEFAULT_WEIXIN_BOT_TYPE,
    localTokenList = [],
    routeTag,
    timeoutMs = DEFAULT_QR_LOGIN_TIMEOUT_MS,
    pollIntervalMs = 1000,
    pollTimeoutMs = QR_LONG_POLL_TIMEOUT_MS,
    signal,
    fetchFn = fetch,
    renderQrFn = renderTerminalQr,
    onQrRendered,
    onStatus,
    promptVerifyCode,
  } = options;

  const fixedBaseUrl = baseUrl.replace(/\/+$/, "");

  const renderAndEmit = async (qrUrl, refreshIndex) => {
    let qrText = "";
    try {
      qrText = await renderQrFn(qrUrl);
    } catch {
      qrText = "";
    }
    onQrRendered?.({
      url: qrUrl,
      qrText,
      refreshIndex,
      maxRefreshes: MAX_QR_REFRESH_COUNT,
    });
  };

  let qr = await fetchBotQrCode({
    baseUrl: fixedBaseUrl,
    botType,
    localTokenList,
    routeTag,
    abortSignal: signal,
    fetchFn,
  });
  let currentBaseUrl = fixedBaseUrl;
  let refreshCount = 1;
  let scannedNotified = false;
  let pendingVerifyCode;

  await renderAndEmit(qr.qrcodeUrl, refreshCount);

  const deadline = Date.now() + Math.max(timeoutMs, 1000);

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw makeCodedError("abort", "Aborted");
    }

    const statusResp = await pollBotQrStatus({
      baseUrl: currentBaseUrl,
      qrcode: qr.qrcode,
      verifyCode: pendingVerifyCode,
      routeTag,
      timeoutMs: pollTimeoutMs,
      abortSignal: signal,
      fetchFn,
    });

    const status = statusResp?.status || "wait";

    switch (status) {
      case "wait": {
        onStatus?.({ status: "wait" });
        break;
      }

      case "scaned": {
        if (pendingVerifyCode) {
          pendingVerifyCode = undefined;
          onStatus?.({ status: "verify_code_accepted" });
        }
        if (!scannedNotified) {
          scannedNotified = true;
          onStatus?.({ status: "scaned" });
        }
        break;
      }

      case "scaned_but_redirect": {
        const redirectHost = String(statusResp.redirect_host ?? "").trim();
        if (redirectHost) {
          currentBaseUrl = redirectHost.startsWith("http")
            ? redirectHost.replace(/\/+$/, "")
            : `https://${redirectHost}`;
          onStatus?.({ status: "redirect", redirectHost });
        }
        break;
      }

      case "need_verifycode": {
        const isRetry = Boolean(pendingVerifyCode);
        if (!promptVerifyCode) {
          throw new Error("微信端要求输入配对验证码，但当前非交互终端无法输入。请在交互式终端中运行 `wanda-weixin qr`。");
        }
        onStatus?.({ status: "need_verifycode", isRetry });
        const code = String((await promptVerifyCode({ isRetry })) ?? "").trim();
        if (signal?.aborted) {
          throw makeCodedError("abort", "Aborted");
        }
        pendingVerifyCode = code;
        continue;
      }

      case "verify_code_blocked": {
        pendingVerifyCode = undefined;
        onStatus?.({ status: "verify_code_blocked" });
        refreshCount++;
        if (refreshCount > MAX_QR_REFRESH_COUNT) {
          throw makeCodedError("verify_code_blocked", "Too many invalid verification codes");
        }
        qr = await fetchBotQrCode({
          baseUrl: fixedBaseUrl,
          botType,
          localTokenList,
          routeTag,
          abortSignal: signal,
          fetchFn,
        });
        currentBaseUrl = fixedBaseUrl;
        scannedNotified = false;
        await renderAndEmit(qr.qrcodeUrl, refreshCount);
        break;
      }

      case "expired": {
        pendingVerifyCode = undefined;
        refreshCount++;
        if (refreshCount > MAX_QR_REFRESH_COUNT) {
          throw makeCodedError("expired", "QR code expired repeatedly");
        }
        onStatus?.({ status: "expired", refreshIndex: refreshCount, maxRefreshes: MAX_QR_REFRESH_COUNT });
        qr = await fetchBotQrCode({
          baseUrl: fixedBaseUrl,
          botType,
          localTokenList,
          routeTag,
          abortSignal: signal,
          fetchFn,
        });
        currentBaseUrl = fixedBaseUrl;
        scannedNotified = false;
        await renderAndEmit(qr.qrcodeUrl, refreshCount);
        break;
      }

      case "binded_redirect": {
        onStatus?.({ status: "binded_redirect" });
        return {
          alreadyConnected: true,
        };
      }

      case "confirmed": {
        const accountId = String(statusResp.ilink_bot_id ?? "").trim();
        const botToken = String(statusResp.bot_token ?? "").trim();
        if (!accountId || !botToken) {
          throw new Error("微信端已确认，但未返回完整的机器人凭证（ilink_bot_id / bot_token）");
        }
        const resolvedBaseUrl = String(statusResp.baseurl ?? "").trim().replace(/\/+$/, "") || fixedBaseUrl;
        const userId = String(statusResp.ilink_user_id ?? "").trim() || undefined;
        onStatus?.({ status: "confirmed", accountId, userId });
        return {
          alreadyConnected: false,
          botToken,
          accountId,
          baseUrl: resolvedBaseUrl,
          userId,
        };
      }

      default:
        break;
    }

    if (pollIntervalMs > 0) {
      await sleep(pollIntervalMs, signal);
    }
  }

  throw makeCodedError("timeout", "QR login timed out");
}
