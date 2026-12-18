import { extname } from "node:path";
import { parseQuotedMessageItems } from "./message-parser.js";
import { log } from "./wanda-core.js";

const FEISHU_FILE_TYPE_BY_EXT = {
  ".opus": "opus",
  ".mp4": "mp4",
  ".pdf": "pdf",
  ".doc": "doc",
  ".docx": "doc",
  ".xls": "xls",
  ".xlsx": "xls",
  ".ppt": "ppt",
  ".pptx": "ppt",
};

export const FEISHU_MAX_FILE_BYTES = 30 * 1024 * 1024;
export const FEISHU_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export function feishuFileTypeFor(filename) {
  const ext = extname(filename || "").toLowerCase();
  return FEISHU_FILE_TYPE_BY_EXT[ext] ?? "stream";
}

function assertOk(res, action) {
  if (!res) {
    throw new Error(`Feishu ${action} returned empty response`);
  }
  if (typeof res.code === "number" && res.code !== 0) {
    throw new Error(`Feishu ${action} failed (code=${res.code}): ${res.msg || "unknown error"}`);
  }
  return res;
}

function formatMaxBytesLimit(maxBytes) {
  if (maxBytes >= 1024 * 1024) {
    return `${Math.round(maxBytes / 1024 / 1024)} MB`;
  }
  return `${Math.max(1, Math.round(maxBytes / 1024))} KB`;
}

async function readResourceStream(res, maxBytes) {
  if (!res || typeof res.getReadableStream !== "function") {
    throw new Error("飞书资源下载未返回可读流");
  }
  const stream = res.getReadableStream();
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (maxBytes && total > maxBytes) {
      stream.destroy();
      throw new Error(`附件体积超过限制（最大 ${formatMaxBytesLimit(maxBytes)}）`);
    }
    chunks.push(buf);
  }
  const contentType = res.headers?.["content-type"] || res.headers?.["Content-Type"] || "";
  return {
    data: Buffer.concat(chunks),
    mimeType: String(contentType).split(";")[0].trim(),
  };
}

export class FeishuApi {
  constructor(client, options = {}) {
    this.client = client;
    this.enableReactions = options.enableReactions !== false;
  }

  async sendCard(chatId, card, replyToMessageId) {
    const content = JSON.stringify(card);
    if (replyToMessageId) {
      try {
        const res = await this.client.im.v1.message.reply({
          path: { message_id: replyToMessageId },
          data: { msg_type: "interactive", content },
        });
        assertOk(res, "message.reply(card)");
        return res.data?.message_id;
      } catch {
        // Fallback to direct chat message if replied message was recalled/unavailable
      }
    }
    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        msg_type: "interactive",
        content,
      },
    });
    assertOk(res, "message.create(card)");
    return res.data?.message_id;
  }

  async patchCard(messageId, card) {
    const res = await this.client.im.v1.message.patch({
      path: { message_id: messageId },
      data: {
        content: JSON.stringify(card),
      },
    });
    assertOk(res, "message.patch(card)");
  }

  async sendText(chatId, text, replyToMessageId) {
    const content = JSON.stringify({ text: String(text ?? "") });
    if (replyToMessageId) {
      try {
        const res = await this.client.im.v1.message.reply({
          path: { message_id: replyToMessageId },
          data: { msg_type: "text", content },
        });
        assertOk(res, "message.reply(text)");
        return res.data?.message_id;
      } catch {
        // Fall through
      }
    }
    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        msg_type: "text",
        content,
      },
    });
    assertOk(res, "message.create(text)");
    return res.data?.message_id;
  }

  async sendImage(chatId, buffer) {
    if (buffer.length > FEISHU_MAX_IMAGE_BYTES) {
      throw new Error(`图片超过飞书 10 MB 限制 (${(buffer.length / 1024 / 1024).toFixed(1)} MB)`);
    }
    const uploaded = await this.client.im.v1.image.create({
      data: {
        image_type: "message",
        image: buffer,
      },
    });
    const imageKey = uploaded?.image_key ?? uploaded?.data?.image_key;
    if (!imageKey) {
      throw new Error("飞书图片上传未返回 image_key");
    }
    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        msg_type: "image",
        content: JSON.stringify({ image_key: imageKey }),
      },
    });
    assertOk(res, "message.create(image)");
    return res.data?.message_id;
  }

  async sendFile(chatId, buffer, filename) {
    if (buffer.length > FEISHU_MAX_FILE_BYTES) {
      throw new Error(`文件超过飞书 30 MB 限制 (${(buffer.length / 1024 / 1024).toFixed(1)} MB)`);
    }
    const fileType = feishuFileTypeFor(filename);
    const uploaded = await this.client.im.v1.file.create({
      data: {
        file_type: fileType,
        file_name: filename,
        file: buffer,
      },
    });
    const fileKey = uploaded?.file_key ?? uploaded?.data?.file_key;
    if (!fileKey) {
      throw new Error("飞书文件上传未返回 file_key");
    }
    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        msg_type: "file",
        content: JSON.stringify({ file_key: fileKey }),
      },
    });
    assertOk(res, "message.create(file)");
    return res.data?.message_id;
  }

  async downloadMessageResource(messageId, fileKey, type, maxBytes) {
    const res = await this.client.im.v1.messageResource.get({
      path: {
        message_id: messageId,
        file_key: fileKey,
      },
      params: { type },
    });
    return readResourceStream(res, maxBytes);
  }

  async downloadImageByKey(imageKey, maxBytes) {
    const res = await this.client.im.v1.image.get({
      path: { image_key: imageKey },
    });
    return readResourceStream(res, maxBytes);
  }

  async getMessageContext(messageId, options = {}) {
    try {
      const res = await this.client.im.v1.message.get({
        path: { message_id: messageId },
      });
      return parseQuotedMessageItems(res?.data?.items, messageId, options.maxImages ?? 5);
    } catch {
      return { text: undefined, images: [], truncatedImages: 0 };
    }
  }

  async getMessageSnippet(messageId) {
    const ctx = await this.getMessageContext(messageId);
    return ctx.text;
  }

  async addReaction(messageId, emojiType = "OnIt") {
    if (!this.enableReactions || !messageId) return undefined;
    try {
      const res = await this.client.im.v1.messageReaction.create({
        path: { message_id: messageId },
        data: {
          reaction_type: { emoji_type: emojiType },
        },
      });
      return res?.data?.reaction_id;
    } catch (error) {
      log("feishu_reaction_skipped", { error: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  async deleteReaction(messageId, reactionId) {
    if (!this.enableReactions || !messageId || !reactionId) return;
    try {
      await this.client.im.v1.messageReaction.delete({
        path: { message_id: messageId, reaction_id: reactionId },
      });
    } catch {
      // Best effort
    }
  }
}
