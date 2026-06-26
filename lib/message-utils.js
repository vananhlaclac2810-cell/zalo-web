// Helpers to turn a raw zca-js Message into a flat, storable record.

import { ThreadType } from "zca-js";
import { normalizeTs } from "./db.js";

const TYPE_PLACEHOLDER = {
  "chat.photo": "[Hình ảnh]",
  "chat.sticker": "[Sticker]",
  "chat.voice": "[Tin nhắn thoại]",
  "chat.video.msg": "[Video]",
  "share.file": "[Tập tin]",
  "chat.gif": "[GIF]",
  "chat.recommended": "[Danh thiếp]",
  "chat.location.new": "[Vị trí]",
  "chat.doodle": "[Hình vẽ]",
};

/**
 * Pull human-readable text out of a Zalo message content, which may be a plain
 * string or an attachment/other object.
 */
export function extractMessageText(content, msgType) {
  if (content == null) return TYPE_PLACEHOLDER[msgType] || "[Tin nhắn]";
  if (typeof content === "string") return content;

  if (typeof content === "object") {
    const title = typeof content.title === "string" ? content.title.trim() : "";
    const desc =
      typeof content.description === "string" ? content.description.trim() : "";
    if (title && desc && desc !== title) return `${title} — ${desc}`;
    if (title) return title;
    if (desc) return desc;
    if (typeof content.href === "string" && content.href) return content.href;
  }

  return TYPE_PLACEHOLDER[msgType] || "[Tin nhắn]";
}

/**
 * Flatten a raw zca-js Message (UserMessage | GroupMessage) into the shape we
 * store and broadcast. Returns null if the message is unusable.
 */
export function normalizeIncomingMessage(message) {
  if (!message || !message.data) return null;
  const data = message.data;

  const id = data.msgId || data.cliMsgId;
  const threadId = message.threadId || data.idTo;
  if (!id || !threadId) return null;

  const threadType =
    message.type === ThreadType.Group ? ThreadType.Group : ThreadType.User;

  return {
    id: String(id),
    threadId: String(threadId),
    threadType,
    isSelf: message.isSelf === true,
    content: extractMessageText(data.content, data.msgType),
    senderId: data.uidFrom ? String(data.uidFrom) : null,
    senderName: data.dName || null,
    msgType: data.msgType || null,
    ts: normalizeTs(data.ts),
    raw: data,
  };
}
