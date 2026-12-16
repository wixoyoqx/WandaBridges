import crypto from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { log } from "./wanda-core.js";
import { DEFAULT_WEIXIN_BASE_URL, DEFAULT_WEIXIN_CDN_BASE_URL } from "./config.js";

export const ILINK_PROTOCOL_VERSION = "2.4.10";
export const ILINK_APP_ID = "bot";
export const DEFAULT_BOT_AGENT = "Wanda/1.0.0";

export const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
export const DEFAULT_API_TIMEOUT_MS = 15_000;
export const DEFAULT_CONFIG_TIMEOUT_MS = 10_000;
export const STALE_TOKEN_ERRCODE = -14;

export const UploadMediaType = Object.freeze({
  IMAGE: 1,
  VIDEO: 2,
  FILE: 3,
  VOICE: 4,
});

export const MessageType = Object.freeze({
  NONE: 0,
  USER: 1,
  BOT: 2,
});

export const MessageItemType = Object.freeze({
  NONE: 0,
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
  TOOL_CALL_START: 11,
  TOOL_CALL_RESULT: 12,
});

export const MessageState = Object.freeze({
  NEW: 0,
  GENERATING: 1,
  FINISH: 2,
});

export const TypingStatus = Object.freeze({
  TYPING: 1,
  CANCEL: 2,
});

const LOSSLESS_ID_FIELDS = new Set(["message_id", "msg_id", "svr_id"]);
const CDN_UPLOAD_MAX_RETRIES = 3;
const CONFIG_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CONFIG_CACHE_INITIAL_RETRY_MS = 2_000;
const CONFIG_CACHE_MAX_RETRY_MS = 60 * 60 * 1000;

/** Encode semver as uint32 0x00MMNNPP for iLink-App-ClientVersion. */
export function buildClientVersion(version = ILINK_PROTOCOL_VERSION) {
  const parts = String(version)
    .split(".")
    .map((p) => parseInt(p, 10) || 0);
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const patch = parts[2] ?? 0;
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff);
}

const ILINK_APP_CLIENT_VERSION = buildClientVersion(ILINK_PROTOCOL_VERSION);

export function buildBaseInfo(botAgent = DEFAULT_BOT_AGENT) {
  return {
    channel_version: ILINK_PROTOCOL_VERSION,
    bot_agent: botAgent,
  };
}

/** X-WECHAT-UIN header: random uint32 -> decimal string -> base64. */
export function randomWechatUin() {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf8").toString("base64");
}

function ensureTrailingSlash(url) {
  return url.endsWith("/") ? url : `${url}/`;
}

export function buildCommonHeaders({ routeTag } = {}) {
  const headers = {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": String(ILINK_APP_CLIENT_VERSION),
  };
  if (routeTag) {
    headers.SKRouteTag = routeTag;
  }
  return headers;
}

export function buildPostHeaders({ token, routeTag } = {}) {
  const headers = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": randomWechatUin(),
    ...buildCommonHeaders({ routeTag }),
  };
  if (token?.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

/**
 * Quote uint64 message identifiers before JSON.parse sees them so >53-bit IDs
 * are preserved losslessly as strings without touching JSON string literals.
 */
export function parseWeixinApiJson(rawText) {
  let output = "";
  let index = 0;
  while (index < rawText.length) {
    if (rawText[index] !== "\"") {
      output += rawText[index++];
      continue;
    }

    const stringStart = index;
    index++;
    let escaped = false;
    while (index < rawText.length) {
      const ch = rawText[index++];
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        break;
      }
    }
    const stringToken = rawText.slice(stringStart, index);
    output += stringToken;

    let cursor = index;
    while (/\s/.test(rawText[cursor] ?? "")) cursor++;
    if (rawText[cursor] !== ":") continue;

    let key;
    try {
      key = JSON.parse(stringToken);
    } catch {
      continue;
    }
    if (typeof key !== "string" || !LOSSLESS_ID_FIELDS.has(key)) continue;

    output += rawText.slice(index, cursor + 1);
    cursor++;
    while (/\s/.test(rawText[cursor] ?? "")) {
      output += rawText[cursor++];
    }
    const numberStart = cursor;
    if (rawText[cursor] === "-") cursor++;
    while (/\d/.test(rawText[cursor] ?? "")) cursor++;
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === "-")) {
      output += `"${rawText.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(output);
}

/** Encrypt buffer with AES-128-ECB (PKCS7 padding). */
export function encryptAesEcb(plaintext, key) {
  const cipher = crypto.createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

/** Decrypt buffer with AES-128-ECB (PKCS7 padding). */
export function decryptAesEcb(ciphertext, key) {
  const decipher = crypto.createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** Compute AES-128-ECB ciphertext size (PKCS7 padding to 16-byte boundary). */
export function aesEcbPaddedSize(plaintextSize) {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

/**
 * Parse CDNMedia.aes_key into a raw 16-byte AES key.
 * Supports both encodings seen on the wire:
 * - base64(16 raw bytes)
 * - base64(32-char ASCII hex string)
 */
export function parseAesKey(aesKeyBase64) {
  const decoded = Buffer.from(String(aesKeyBase64 ?? ""), "base64");
  if (decoded.length === 16) {
    return decoded;
  }
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))) {
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  throw new Error(`无效的微信媒体 AES 密钥长度 (${decoded.length} bytes)`);
}

export function buildCdnDownloadUrl(encryptedQueryParam, cdnBaseUrl = DEFAULT_WEIXIN_CDN_BASE_URL) {
  return `${cdnBaseUrl.replace(/\/+$/, "")}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`;
}

export function buildCdnUploadUrl({ cdnBaseUrl = DEFAULT_WEIXIN_CDN_BASE_URL, uploadParam, filekey }) {
  return `${cdnBaseUrl.replace(/\/+$/, "")}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`;
}

function combineAbortSignals(internal, external) {
  if (!external) {
    return { signal: internal?.signal, cleanup: () => {} };
  }
  if (!internal) {
    return { signal: external, cleanup: () => {} };
  }
  if (external.aborted) {
    internal.abort();
    return { signal: internal.signal, cleanup: () => {} };
  }
  const onExternalAbort = () => internal.abort();
  external.addEventListener("abort", onExternalAbort, { once: true });
  return {
    signal: internal.signal,
    cleanup: () => external.removeEventListener("abort", onExternalAbort),
  };
}

export async function apiGetFetch({
  baseUrl = DEFAULT_WEIXIN_BASE_URL,
  endpoint,
  routeTag,
  timeoutMs,
  abortSignal,
  label = "apiGet",
  fetchFn = fetch,
}) {
  const url = new URL(endpoint, ensureTrailingSlash(baseUrl));
  const headers = buildCommonHeaders({ routeTag });
  const controller = timeoutMs && timeoutMs > 0 ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  const { signal, cleanup } = combineAbortSignals(controller, abortSignal);
  try {
    const res = await fetchFn(url.toString(), {
      method: "GET",
      headers,
      ...(signal ? { signal } : {}),
    });
    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`${label} HTTP ${res.status}: ${rawText.slice(0, 300)}`);
    }
    return rawText;
  } finally {
    if (timer) clearTimeout(timer);
    cleanup();
  }
}

export async function apiPostFetch({
  baseUrl = DEFAULT_WEIXIN_BASE_URL,
  endpoint,
  body,
  token,
  routeTag,
  timeoutMs,
  abortSignal,
  label = "apiPost",
  fetchFn = fetch,
}) {
  const url = new URL(endpoint, ensureTrailingSlash(baseUrl));
  const headers = buildPostHeaders({ token, routeTag });
  const controller = timeoutMs && timeoutMs > 0 ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  const { signal, cleanup } = combineAbortSignals(controller, abortSignal);
  try {
    const res = await fetchFn(url.toString(), {
      method: "POST",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`${label} HTTP ${res.status}: ${rawText.slice(0, 300)}`);
    }
    return rawText;
  } finally {
    if (timer) clearTimeout(timer);
    cleanup();
  }
}

export function generateClientId(prefix = "wanda-wx") {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
}

export function detectImageMimeType(buf) {
  if (!buf || buf.length < 4) return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return "image/gif";
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image/webp";
  }
  return "image/jpeg";
}

export function guessMimeFromFilename(filename = "") {
  const ext = String(filename).toLowerCase().split(".").pop() || "";
  const map = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    bmp: "image/bmp",
    pdf: "application/pdf",
    txt: "text/plain",
    md: "text/markdown",
    json: "application/json",
    csv: "text/csv",
    xml: "application/xml",
    html: "text/html",
    zip: "application/zip",
    tar: "application/x-tar",
    gz: "application/gzip",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ppt: "application/vnd.ms-powerpoint",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    mp4: "video/mp4",
    mov: "video/quicktime",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    silk: "audio/silk",
  };
  return map[ext] || "application/octet-stream";
}

/** Read a persisted JSON file safely; returns null when missing or invalid. */
function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonSecure(filePath, data) {
  if (!filePath) return;
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileSync(filePath, JSON.stringify(data), { mode: 0o600 });
    chmodSync(filePath, 0o600);
  } catch (error) {
    log("weixin_state_persist_error", {
      file: filePath,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function loadSyncBuf(syncBufFile) {
  const data = readJsonSafe(syncBufFile);
  return typeof data?.get_updates_buf === "string" ? data.get_updates_buf : "";
}

export function saveSyncBuf(syncBufFile, buf) {
  writeJsonSecure(syncBufFile, { get_updates_buf: String(buf ?? "") });
}

/**
 * High-level WeChat iLink Bot API client with persisted context_token map,
 * typing_ticket cache, AES-128-ECB CDN upload/download, and long-polling.
 */
export class WeixinApi {
  constructor(options = {}) {
    this.baseUrl = (options.baseUrl || DEFAULT_WEIXIN_BASE_URL).replace(/\/+$/, "");
    this.cdnBaseUrl = (options.cdnBaseUrl || DEFAULT_WEIXIN_CDN_BASE_URL).replace(/\/+$/, "");
    this.token = options.token || "";
    this.routeTag = options.routeTag || undefined;
    this.enableTyping = options.enableTyping !== false;
    this.contextTokensFile = options.contextTokensFile || undefined;
    this.fetchFn = options.fetchFn || fetch;

    this.contextTokens = new Map();
    this.typingCache = new Map(); // userId -> { ticket, nextFetchAt, retryDelayMs }

    this._restoreContextTokens();
  }

  _restoreContextTokens() {
    const raw = readJsonSafe(this.contextTokensFile);
    if (!raw || typeof raw !== "object") return;
    for (const [userId, token] of Object.entries(raw)) {
      if (typeof token === "string" && token) {
        this.contextTokens.set(userId, token);
      }
    }
  }

  _persistContextTokens() {
    if (!this.contextTokensFile) return;
    const obj = Object.fromEntries(this.contextTokens.entries());
    writeJsonSecure(this.contextTokensFile, obj);
  }

  setContextToken(userId, contextToken) {
    if (!userId || !contextToken) return;
    const prev = this.contextTokens.get(userId);
    if (prev === contextToken) return;
    this.contextTokens.set(userId, contextToken);
    this._persistContextTokens();
  }

  getContextToken(userId) {
    return this.contextTokens.get(userId);
  }

  async notifyStart() {
    try {
      const raw = await apiPostFetch({
        baseUrl: this.baseUrl,
        endpoint: "ilink/bot/msg/notifystart",
        body: { base_info: buildBaseInfo() },
        token: this.token,
        routeTag: this.routeTag,
        timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
        label: "notifyStart",
        fetchFn: this.fetchFn,
      });
      return raw ? JSON.parse(raw) : {};
    } catch (error) {
      log("weixin_notify_start_ignored", {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  async notifyStop() {
    try {
      const raw = await apiPostFetch({
        baseUrl: this.baseUrl,
        endpoint: "ilink/bot/msg/notifystop",
        body: { base_info: buildBaseInfo() },
        token: this.token,
        routeTag: this.routeTag,
        timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
        label: "notifyStop",
        fetchFn: this.fetchFn,
      });
      return raw ? JSON.parse(raw) : {};
    } catch (error) {
      log("weixin_notify_stop_ignored", {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  async getUpdates({ getUpdatesBuf = "", timeoutMs = DEFAULT_LONG_POLL_TIMEOUT_MS, abortSignal } = {}) {
    try {
      const raw = await apiPostFetch({
        baseUrl: this.baseUrl,
        endpoint: "ilink/bot/getupdates",
        body: {
          get_updates_buf: getUpdatesBuf,
          base_info: buildBaseInfo(),
        },
        token: this.token,
        routeTag: this.routeTag,
        timeoutMs,
        abortSignal,
        label: "getUpdates",
        fetchFn: this.fetchFn,
      });
      return parseWeixinApiJson(raw);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        return { ret: 0, msgs: [], get_updates_buf: getUpdatesBuf };
      }
      throw error;
    }
  }

  async getConfig(userId, contextToken) {
    const raw = await apiPostFetch({
      baseUrl: this.baseUrl,
      endpoint: "ilink/bot/getconfig",
      body: {
        ilink_user_id: userId,
        context_token: contextToken ?? this.getContextToken(userId),
        base_info: buildBaseInfo(),
      },
      token: this.token,
      routeTag: this.routeTag,
      timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
      label: "getConfig",
      fetchFn: this.fetchFn,
    });
    return JSON.parse(raw);
  }

  async getTypingTicket(userId, contextToken) {
    if (!this.enableTyping || !userId) return "";
    const now = Date.now();
    const entry = this.typingCache.get(userId);
    if (entry && now < entry.nextFetchAt) {
      return entry.ticket;
    }

    let fetched = false;
    try {
      const resp = await this.getConfig(userId, contextToken);
      if (resp?.ret === 0) {
        const ticket = typeof resp.typing_ticket === "string" ? resp.typing_ticket : "";
        this.typingCache.set(userId, {
          ticket,
          nextFetchAt: now + Math.max(60_000, Math.random() * CONFIG_CACHE_TTL_MS),
          retryDelayMs: CONFIG_CACHE_INITIAL_RETRY_MS,
        });
        fetched = true;
      }
    } catch {
      // Ignore typing ticket fetch failures
    }

    if (!fetched) {
      const prevDelay = entry?.retryDelayMs ?? CONFIG_CACHE_INITIAL_RETRY_MS;
      const nextDelay = Math.min(prevDelay * 2, CONFIG_CACHE_MAX_RETRY_MS);
      this.typingCache.set(userId, {
        ticket: entry?.ticket || "",
        nextFetchAt: now + (entry ? nextDelay : CONFIG_CACHE_INITIAL_RETRY_MS),
        retryDelayMs: nextDelay,
      });
    }

    return this.typingCache.get(userId)?.ticket || "";
  }

  async sendTyping(userId, status = TypingStatus.TYPING, contextToken) {
    if (!this.enableTyping || !userId) return;
    const ticket = await this.getTypingTicket(userId, contextToken);
    if (!ticket) return;
    try {
      await apiPostFetch({
        baseUrl: this.baseUrl,
        endpoint: "ilink/bot/sendtyping",
        body: {
          ilink_user_id: userId,
          typing_ticket: ticket,
          status,
          base_info: buildBaseInfo(),
        },
        token: this.token,
        routeTag: this.routeTag,
        timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
        label: "sendTyping",
        fetchFn: this.fetchFn,
      });
    } catch {
      // Best-effort typing indicator
    }
  }

  async sendItem(userId, item, options = {}) {
    const contextToken = options.contextToken ?? this.getContextToken(userId);
    const clientId = options.clientId || generateClientId();
    const raw = await apiPostFetch({
      baseUrl: this.baseUrl,
      endpoint: "ilink/bot/sendmessage",
      body: {
        msg: {
          from_user_id: "",
          to_user_id: userId,
          client_id: clientId,
          message_type: MessageType.BOT,
          message_state: MessageState.FINISH,
          item_list: [item],
          ...(contextToken ? { context_token: contextToken } : {}),
        },
        base_info: buildBaseInfo(),
      },
      token: this.token,
      routeTag: this.routeTag,
      timeoutMs: options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
      label: "sendMessage",
      fetchFn: this.fetchFn,
    });
    const resp = raw ? parseWeixinApiJson(raw) : {};
    if (resp?.ret && resp.ret !== 0) {
      throw new Error(`sendMessage ret=${resp.ret} errmsg=${resp.errmsg || "(none)"}`);
    }
    return {
      clientId,
      messageId: resp?.message_id || clientId,
    };
  }

  async sendText(userId, text, options = {}) {
    const content = String(text ?? "");
    if (!content) return null;
    return this.sendItem(
      userId,
      {
        type: MessageItemType.TEXT,
        text_item: { text: content },
      },
      options,
    );
  }

  async uploadMediaBuffer(userId, buffer, mediaType) {
    const plaintext = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const rawsize = plaintext.length;
    const rawfilemd5 = crypto.createHash("md5").update(plaintext).digest("hex");
    const filesize = aesEcbPaddedSize(rawsize);
    const filekey = crypto.randomBytes(16).toString("hex");
    const aeskeyBuf = crypto.randomBytes(16);
    const aeskeyHex = aeskeyBuf.toString("hex");

    const uploadRespRaw = await apiPostFetch({
      baseUrl: this.baseUrl,
      endpoint: "ilink/bot/getuploadurl",
      body: {
        filekey,
        media_type: mediaType,
        to_user_id: userId,
        rawsize,
        rawfilemd5,
        filesize,
        no_need_thumb: true,
        aeskey: aeskeyHex,
        base_info: buildBaseInfo(),
      },
      token: this.token,
      routeTag: this.routeTag,
      timeoutMs: DEFAULT_API_TIMEOUT_MS,
      label: "getUploadUrl",
      fetchFn: this.fetchFn,
    });
    const uploadResp = JSON.parse(uploadRespRaw);
    const uploadFullUrl = uploadResp?.upload_full_url?.trim();
    const uploadParam = uploadResp?.upload_param?.trim();
    if (!uploadFullUrl && !uploadParam) {
      throw new Error("微信 getUploadUrl 未返回可用的上传地址（缺少 upload_full_url / upload_param）");
    }

    const cdnUrl = uploadFullUrl || buildCdnUploadUrl({
      cdnBaseUrl: this.cdnBaseUrl,
      uploadParam,
      filekey,
    });
    const ciphertext = encryptAesEcb(plaintext, aeskeyBuf);

    let downloadParam;
    let lastError;
    for (let attempt = 1; attempt <= CDN_UPLOAD_MAX_RETRIES; attempt++) {
      try {
        const res = await this.fetchFn(cdnUrl, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: new Uint8Array(ciphertext),
        });
        if (res.status >= 400 && res.status < 500) {
          const errMsg = res.headers.get("x-error-message") || (await res.text());
          throw new Error(`CDN upload client error ${res.status}: ${errMsg}`);
        }
        if (res.status !== 200) {
          const errMsg = res.headers.get("x-error-message") || `HTTP ${res.status}`;
          throw new Error(`CDN upload server error: ${errMsg}`);
        }
        downloadParam = res.headers.get("x-encrypted-param") || "";
        if (!downloadParam) {
          throw new Error("CDN 上传响应缺少 x-encrypted-param 请求头");
        }
        break;
      } catch (error) {
        lastError = error;
        if (error instanceof Error && error.message.includes("client error")) {
          throw error;
        }
      }
    }

    if (!downloadParam) {
      throw lastError instanceof Error ? lastError : new Error("CDN 媒体上传失败");
    }

    return {
      filekey,
      downloadEncryptedQueryParam: downloadParam,
      aeskeyHex,
      aesKeyBase64: Buffer.from(aeskeyHex, "utf8").toString("base64"),
      fileSize: rawsize,
      fileSizeCiphertext: filesize,
    };
  }

  async sendImage(userId, buffer, options = {}) {
    const uploaded = await this.uploadMediaBuffer(userId, buffer, UploadMediaType.IMAGE);
    return this.sendItem(
      userId,
      {
        type: MessageItemType.IMAGE,
        image_item: {
          media: {
            encrypt_query_param: uploaded.downloadEncryptedQueryParam,
            aes_key: uploaded.aesKeyBase64,
            encrypt_type: 1,
          },
          mid_size: uploaded.fileSizeCiphertext,
        },
      },
      options,
    );
  }

  async sendVideo(userId, buffer, options = {}) {
    const uploaded = await this.uploadMediaBuffer(userId, buffer, UploadMediaType.VIDEO);
    return this.sendItem(
      userId,
      {
        type: MessageItemType.VIDEO,
        video_item: {
          media: {
            encrypt_query_param: uploaded.downloadEncryptedQueryParam,
            aes_key: uploaded.aesKeyBase64,
            encrypt_type: 1,
          },
          video_size: uploaded.fileSizeCiphertext,
        },
      },
      options,
    );
  }

  async sendFile(userId, buffer, filename, options = {}) {
    const uploaded = await this.uploadMediaBuffer(userId, buffer, UploadMediaType.FILE);
    return this.sendItem(
      userId,
      {
        type: MessageItemType.FILE,
        file_item: {
          media: {
            encrypt_query_param: uploaded.downloadEncryptedQueryParam,
            aes_key: uploaded.aesKeyBase64,
            encrypt_type: 1,
          },
          file_name: filename || "attachment",
          len: String(uploaded.fileSize),
        },
      },
      options,
    );
  }

  async downloadMedia({ encryptQueryParam, fullUrl, aesKeyBase64, aesKeyHex, maxBytes }) {
    const url = fullUrl?.trim()
      ? fullUrl.trim()
      : encryptQueryParam
        ? buildCdnDownloadUrl(encryptQueryParam, this.cdnBaseUrl)
        : "";
    if (!url) {
      throw new Error("媒体缺少下载地址（full_url / encrypt_query_param）");
    }

    const res = await this.fetchFn(url, { method: "GET" });
    if (!res.ok) {
      throw new Error(`微信 CDN 下载失败 (${res.status})`);
    }

    const contentLength = Number(res.headers.get("content-length") || "0");
    if (maxBytes && contentLength > maxBytes + 64) {
      throw new Error(`文件过大（超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限）`);
    }

    const rawBytes = Buffer.from(await res.arrayBuffer());
    if (maxBytes && rawBytes.length > maxBytes + 64) {
      throw new Error(`文件过大（超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限）`);
    }

    let keyBuf = null;
    if (aesKeyHex && /^[0-9a-fA-F]{32}$/.test(aesKeyHex)) {
      keyBuf = Buffer.from(aesKeyHex, "hex");
    } else if (aesKeyBase64) {
      keyBuf = parseAesKey(aesKeyBase64);
    }

    const plaintext = keyBuf ? decryptAesEcb(rawBytes, keyBuf) : rawBytes;
    if (maxBytes && plaintext.length > maxBytes) {
      throw new Error(`文件过大（超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限）`);
    }
    return plaintext;
  }
}
