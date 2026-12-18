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

const QUOTED_TEXT_MAX_CHARS = 1500;
const CARD_DOWNGRADE_PLACEHOLDER = "请升级至最新版本客户端，以查看内容";
const CARD_MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\((img_[a-zA-Z0-9_-]+)\)/g;

function truncateText(text, maxChars) {
  if (!text) return undefined;
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

function collectMarkdownImageKeys(text, imageKeys) {
  if (typeof text !== "string" || !text) return;
  CARD_MARKDOWN_IMAGE_RE.lastIndex = 0;
  let match;
  while ((match = CARD_MARKDOWN_IMAGE_RE.exec(text)) !== null) {
    if (match[1]) imageKeys.add(match[1]);
  }
}

/**
 * Extract readable text and embedded image_keys from a Feishu interactive card JSON payload.
 */
export function extractInteractiveCardContent(parsed) {
  if (!parsed || typeof parsed !== "object") {
    return { text: undefined, imageKeys: [] };
  }

  const lines = [];
  const imageKeys = new Set();

  if (typeof parsed.title === "string" && parsed.title.trim()) {
    lines.push(parsed.title.trim());
  }

  function walk(node, depth) {
    if (!node || typeof node !== "object" || depth > 20) return;

    if (Array.isArray(node)) {
      for (const child of node) {
        walk(child, depth + 1);
      }
      return;
    }

    if (typeof node.image_key === "string" && node.image_key.trim()) {
      imageKeys.add(node.image_key.trim());
    }
    if (typeof node.img_key === "string" && node.img_key.trim()) {
      imageKeys.add(node.img_key.trim());
    }
    if (typeof node.markdown === "string") {
      collectMarkdownImageKeys(node.markdown, imageKeys);
    }
    if (typeof node.lark_md === "string") {
      collectMarkdownImageKeys(node.lark_md, imageKeys);
    }

    if (node.tag === "text" && typeof node.text === "string") {
      const t = node.text.trim();
      if (t) lines.push(t);
    } else if (node.tag === "a" && typeof node.text === "string") {
      const t = node.text.trim();
      if (t) {
        lines.push(node.href ? `[${t}](${node.href})` : t);
      }
    } else if (
      (node.tag === "plain_text" || node.tag === "lark_md" || node.tag === "markdown")
      && typeof node.content === "string"
    ) {
      if (node.tag !== "plain_text") {
        collectMarkdownImageKeys(node.content, imageKeys);
      }
      const t = node.content.trim();
      if (t) lines.push(t);
    }

    for (const [key, value] of Object.entries(node)) {
      if (value && typeof value === "object") {
        walk(value, depth + 1);
      } else if (key === "title" && depth > 0 && typeof value === "string" && value.trim()) {
        // Already handled plain string titles at root; skip non-root scalar strings unless tagged
      }
    }
  }

  walk(parsed, 0);

  const filteredLines = imageKeys.size > 0
    ? lines.filter((line) => line !== CARD_DOWNGRADE_PLACEHOLDER)
    : lines;

  const joined = filteredLines.join("\n").trim();
  if (!joined && imageKeys.size === 0) {
    return {
      text: truncateText(JSON.stringify(parsed), 400),
      imageKeys: [],
    };
  }

  return {
    text: truncateText(joined, QUOTED_TEXT_MAX_CHARS),
    imageKeys: [...imageKeys],
  };
}

/**
 * Parse a single Feishu message item returned by `im.v1.message.get`.
 */
export function parseQuotedMessageItem(item, fallbackMessageId) {
  const empty = { text: undefined, images: [] };
  if (!item?.body?.content) return empty;

  let parsed;
  try {
    parsed = typeof item.body.content === "string" ? JSON.parse(item.body.content) : item.body.content;
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== "object") return empty;

  const targetMessageId = item.message_id || fallbackMessageId || "";

  switch (item.msg_type) {
    case "text":
      return {
        text: typeof parsed.text === "string" ? truncateText(parsed.text.trim(), QUOTED_TEXT_MAX_CHARS) : undefined,
        images: [],
      };
    case "image":
      return {
        text: undefined,
        images: typeof parsed.image_key === "string" && parsed.image_key
          ? [{ messageId: targetMessageId, imageKey: parsed.image_key, msgType: "image" }]
          : [],
      };
    case "post": {
      const post = parsePostContent(parsed);
      return {
        text: post.text ? truncateText(post.text, QUOTED_TEXT_MAX_CHARS) : undefined,
        images: post.imageKeys.map((imageKey) => ({
          messageId: targetMessageId,
          imageKey,
          msgType: "post",
        })),
      };
    }
    case "interactive": {
      const card = extractInteractiveCardContent(parsed);
      return {
        text: card.text,
        images: card.imageKeys.map((imageKey) => ({
          messageId: targetMessageId,
          imageKey,
          msgType: "interactive",
        })),
      };
    }
    default:
      return empty;
  }
}

/**
 * Parse items returned by `im.v1.message.get` for a quoted/replied-to message.
 */
export function parseQuotedMessageItems(items, parentId, maxImages = 5) {
  if (!Array.isArray(items) || items.length === 0) {
    return { text: undefined, images: [], truncatedImages: 0 };
  }

  const isMergeForward = items.length > 1 && items[0]?.msg_type === "merge_forward";
  const targetItems = isMergeForward ? items.slice(1) : items.slice(0, 1);

  const textParts = [];
  const seenImageKeys = new Set();
  const images = [];
  let truncatedImages = 0;

  for (const item of targetItems) {
    const parsedItem = parseQuotedMessageItem(item, parentId);
    if (parsedItem.text) {
      textParts.push(parsedItem.text);
    }
    for (const img of parsedItem.images) {
      if (!img.imageKey || seenImageKeys.has(img.imageKey)) continue;
      seenImageKeys.add(img.imageKey);
      if (images.length < maxImages) {
        images.push({ ...img, fromMergeForward: isMergeForward });
      } else {
        truncatedImages += 1;
      }
    }
  }

  const combinedText = truncateText(textParts.join("\n").trim(), QUOTED_TEXT_MAX_CHARS);
  return {
    text: combinedText,
    images,
    truncatedImages,
  };
}
