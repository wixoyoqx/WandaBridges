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

/**
 * Strip @_user_1 style mention placeholders inserted by Feishu in group messages.
 */
export function stripFeishuMentions(text, mentions = []) {
  let out = String(text ?? "");
  for (const mention of mentions) {
    if (mention?.key) {
      out = out.split(mention.key).join("");
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

/**
 * Parse a Feishu rich-text ("post") payload into plain text + embedded image keys.
 */
export function parsePostContent(parsed) {
  const localeBlock = parsed?.zh_cn ?? parsed?.en_us ?? parsed;
  const lines = [];
  const imageKeys = [];

  if (localeBlock?.title) {
    lines.push(String(localeBlock.title).trim());
  }

  const paragraphs = Array.isArray(localeBlock?.content) ? localeBlock.content : [];
  for (const paragraph of paragraphs) {
    if (!Array.isArray(paragraph)) continue;
    const parts = [];
    for (const node of paragraph) {
      if (!node || typeof node !== "object") continue;
      if (node.tag === "text" && typeof node.text === "string") {
        parts.push(node.text);
      } else if (node.tag === "a" && typeof node.text === "string") {
        parts.push(node.href ? `[${node.text}](${node.href})` : node.text);
      } else if (node.tag === "at" && typeof node.user_name === "string") {
        parts.push(`@${node.user_name}`);
      } else if (node.tag === "code_block" && typeof node.text === "string") {
        const lang = node.language || "";
        parts.push(`\n\`\`\`${lang}\n${node.text}\n\`\`\`\n`);
      } else if (node.tag === "img" && typeof node.image_key === "string") {
        imageKeys.push(node.image_key);
      }
    }
    const line = parts.join("").trim();
    if (line) lines.push(line);
  }

  return {
    text: lines.join("\n").trim(),
    imageKeys,
  };
}

/**
 * Extract structured payload from a raw Feishu `im.message.receive_v1` event.
 */
export function parseFeishuMessageEvent(data) {
  const message = data?.message;
  const sender = data?.sender;
  if (!message || !sender) return null;

  const senderType = sender.sender_type;
  const openId = sender.sender_id?.open_id || "";
  const chatId = message.chat_id || "";
  const chatType = message.chat_type || "";
  const messageId = message.message_id || "";
  const messageType = message.message_type || "";
  const parentId = message.parent_id || "";
  const mentions = Array.isArray(message.mentions) ? message.mentions : [];

  let parsed = {};
  try {
    parsed = message.content ? JSON.parse(message.content) : {};
  } catch {
    parsed = {};
  }

  let text = "";
  const images = [];
  const files = [];

  if (messageType === "text") {
    text = typeof parsed.text === "string" ? parsed.text : "";
    if (chatType !== "p2p" && mentions.length) {
      text = stripFeishuMentions(text, mentions);
    } else {
      text = text.trim();
    }
  } else if (messageType === "post") {
    const post = parsePostContent(parsed);
    text = post.text;
    for (const imageKey of post.imageKeys) {
      images.push({ imageKey });
    }
  } else if (messageType === "image") {
    if (typeof parsed.image_key === "string" && parsed.image_key) {
      images.push({ imageKey: parsed.image_key });
    }
  } else if (messageType === "file") {
    if (typeof parsed.file_key === "string" && parsed.file_key) {
      files.push({
        fileKey: parsed.file_key,
        fileName: typeof parsed.file_name === "string" && parsed.file_name ? parsed.file_name : "attachment",
        resourceType: "file",
      });
    }
  } else if (messageType === "audio" || messageType === "media") {
    if (typeof parsed.file_key === "string" && parsed.file_key) {
      files.push({
        fileKey: parsed.file_key,
        fileName: typeof parsed.file_name === "string" && parsed.file_name
          ? parsed.file_name
          : messageType === "audio" ? "voice.opus" : "media.mp4",
        resourceType: "file",
      });
    }
  }

  return {
    eventId: data.event_id || messageId,
    senderType,
    openId,
    chatId,
    chatType,
    messageId,
    messageType,
    parentId,
    mentions,
    text,
    images,
    files,
  };
}
