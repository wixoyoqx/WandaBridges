import { MessageItemType, MessageType } from "./ilink-api.js";

const DEDUP_TTL_MS = 10 * 60 * 1000;
const DEDUP_MAX_SIZE = 2000;

export class EventDeduplicator {
  constructor(ttlMs = DEDUP_TTL_MS, maxSize = DEDUP_MAX_SIZE) {
    this.ttlMs = ttlMs;
    this.maxSize = maxSize;
    this.seen = new Map();
  }

  /** Returns true if key has already been seen within TTL. */
  isDuplicate(key, now = Date.now()) {
    if (!key) return false;
    const prev = this.seen.get(key);
    if (prev !== undefined && now - prev < this.ttlMs) {
      return true;
    }
    this.seen.set(key, now);
    if (this.seen.size > this.maxSize) {
      for (const [k, ts] of this.seen) {
        if (now - ts >= this.ttlMs || this.seen.size > this.maxSize) {
          this.seen.delete(k);
        }
        if (this.seen.size <= this.maxSize * 0.8) break;
      }
    }
    return false;
  }
}

export function getWeixinMessageId(msg) {
  const top = String(msg?.message_id ?? "").trim();
  if (top) return top;
  if (msg?.seq != null) return `seq:${msg.seq}`;
  for (const item of msg?.item_list ?? []) {
    const itemId = String(item?.msg_id ?? "").trim();
    if (itemId) return itemId;
  }
  return "";
}

function summarizeItem(item) {
  if (!item) return "";
  if (item.type === MessageItemType.TEXT && item.text_item?.text != null) {
    return String(item.text_item.text).trim();
  }
  if (item.type === MessageItemType.VOICE && item.voice_item?.text) {
    return String(item.voice_item.text).trim();
  }
  switch (item.type) {
    case MessageItemType.IMAGE:
      return "[图片]";
    case MessageItemType.VOICE:
      return "[语音]";
    case MessageItemType.FILE:
      return item.file_item?.file_name ? `[文件: ${item.file_item.file_name}]` : "[文件]";
    case MessageItemType.VIDEO:
      return "[视频]";
    default:
      return "";
  }
}

function extractRefQuote(itemList) {
  for (const item of itemList) {
    const ref = item?.ref_msg;
    if (!ref) continue;
    const parts = [];
    if (ref.title && String(ref.title).trim()) {
      parts.push(String(ref.title).trim());
    }
    if (ref.message_item) {
      const inner = summarizeItem(ref.message_item);
      if (inner && !parts.includes(inner)) {
        parts.push(inner);
      }
    }
    if (parts.length) {
      return parts.join("\n");
    }
  }
  return "";
}

/**
 * Parse a raw WeChat iLink `WeixinMessage` object from `getupdates` into a normalized structure.
 */
export function parseWeixinMessage(msg) {
  if (!msg || typeof msg !== "object") return null;

  const userId = String(msg.from_user_id ?? "").trim();
  if (!userId) return null;

  const messageType = Number(msg.message_type ?? MessageType.NONE);
  const messageId = getWeixinMessageId(msg);
  const contextToken = String(msg.context_token ?? "").trim();
  const groupId = String(msg.group_id ?? "").trim();
  const itemList = Array.isArray(msg.item_list) ? msg.item_list : [];

  const textParts = [];
  const images = [];
  const files = [];

  for (const item of itemList) {
    if (!item || typeof item !== "object") continue;

    if (item.type === MessageItemType.TEXT && item.text_item?.text != null) {
      const t = String(item.text_item.text).trim();
      if (t) textParts.push(t);
      continue;
    }

    if (item.type === MessageItemType.VOICE && item.voice_item) {
      const transcript = String(item.voice_item.text ?? "").trim();
      if (transcript) {
        textParts.push(transcript);
      } else if (item.voice_item.media?.encrypt_query_param || item.voice_item.media?.full_url) {
        files.push({
          kind: "voice",
          fileName: "voice.silk",
          encryptQueryParam: item.voice_item.media.encrypt_query_param || "",
          fullUrl: item.voice_item.media.full_url || "",
          aesKeyBase64: item.voice_item.media.aes_key || "",
        });
      }
      continue;
    }

    if (item.type === MessageItemType.IMAGE && item.image_item) {
      const media = item.image_item.media;
      if (media?.encrypt_query_param || media?.full_url) {
        images.push({
          encryptQueryParam: media.encrypt_query_param || "",
          fullUrl: media.full_url || "",
          aesKeyHex: item.image_item.aeskey || "",
          aesKeyBase64: media.aes_key || "",
        });
      }
      continue;
    }

    if (item.type === MessageItemType.FILE && item.file_item) {
      const media = item.file_item.media;
      if (media?.encrypt_query_param || media?.full_url) {
        files.push({
          kind: "file",
          fileName: String(item.file_item.file_name || "attachment").trim() || "attachment",
          encryptQueryParam: media.encrypt_query_param || "",
          fullUrl: media.full_url || "",
          aesKeyBase64: media.aes_key || "",
        });
      }
      continue;
    }

    if (item.type === MessageItemType.VIDEO && item.video_item) {
      const media = item.video_item.media;
      if (media?.encrypt_query_param || media?.full_url) {
        files.push({
          kind: "video",
          fileName: "video.mp4",
          encryptQueryParam: media.encrypt_query_param || "",
          fullUrl: media.full_url || "",
          aesKeyBase64: media.aes_key || "",
        });
      }
    }
  }

  const quote = extractRefQuote(itemList);

  return {
    messageId,
    seq: msg.seq,
    userId,
    groupId,
    isUserMessage: messageType === MessageType.USER,
    messageType,
    contextToken,
    createTimeMs: msg.create_time_ms,
    text: textParts.join("\n").trim(),
    quote,
    images,
    files,
  };
}
