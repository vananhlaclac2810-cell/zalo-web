// History syncing: group chat history, the realtime `old_messages` stream, and
// a fast batch writer. The cardinal rule (learned from real hangs): never call
// getUserInfo / resolveThreadMeta per message inside a batch.

import { ThreadType } from "zca-js";
import { insertMessage, upsertThread } from "./db.js";
import { normalizeIncomingMessage } from "./message-utils.js";

const HISTORY_COOLDOWN = 5 * 60 * 1000; // 5 min per thread
const OLD_MSG_DEBOUNCE = 800; // ms

const historySyncAt = new Map(); // threadId -> last sync ts
let initialSyncDone = false;
let oldMsgListenerAttached = false;
let oldMsgBuffer = [];
let oldMsgTimer = null;

function safeJson(obj) {
  try {
    return JSON.stringify(obj);
  } catch {
    return null;
  }
}

/**
 * Fast path: store many raw messages with NO per-message network calls. Avatars
 * are enriched later, at display time. Returns { stored, threads: string[] }.
 */
export function storeMessagesBatch(rawMessages, { storeRaw = false } = {}) {
  let stored = 0;
  const touched = new Map(); // threadId -> { threadType, lastMessage, lastMessageAt }
  const normalized = [];

  for (const raw of rawMessages || []) {
    const n = normalizeIncomingMessage(raw);
    if (!n) continue;
    normalized.push(n);

    const cur = touched.get(n.threadId);
    if (!cur || n.ts > cur.lastMessageAt) {
      touched.set(n.threadId, {
        threadType: n.threadType,
        lastMessage: n.content,
        lastMessageAt: n.ts,
      });
    }
  }

  // Create thread rows FIRST (messages.thread_id has a FK to threads.id).
  for (const [threadId, t] of touched) {
    upsertThread({
      id: threadId,
      threadType: t.threadType,
      lastMessage: t.lastMessage,
      lastMessageAt: t.lastMessageAt,
    });
  }

  // Then insert the messages.
  for (const n of normalized) {
    const ok = insertMessage({
      id: n.id,
      threadId: n.threadId,
      content: n.content,
      isSelf: n.isSelf,
      senderId: n.senderId,
      senderName: n.senderName,
      senderAvatar: null,
      msgType: n.msgType,
      ts: n.ts,
      rawJson: storeRaw ? safeJson(n.raw) : null,
    });
    if (ok) stored++;
  }

  return { stored, threads: [...touched.keys()] };
}

/** Group-only: pull up to `count` recent messages via the official API. */
export async function fetchGroupHistory(api, groupId, count = 50) {
  try {
    const res = await api.getGroupChatHistory(groupId, count);
    const msgs = res?.groupMsgs || [];
    return storeMessagesBatch(msgs);
  } catch (err) {
    console.error("[chat-history] getGroupChatHistory failed:", err?.message || err);
    return { stored: 0, threads: [] };
  }
}

/**
 * Best-effort history sync when a user opens a thread. Groups use the official
 * API; 1-1 chats have no per-thread history endpoint in zca-js (only what is
 * already stored + the old_messages stream). 5-minute cooldown per thread.
 */
export async function syncHistoryForThread(api, threadId, threadType) {
  if (!api || !threadId) return null;
  const last = historySyncAt.get(threadId) || 0;
  if (Date.now() - last < HISTORY_COOLDOWN) return null;
  historySyncAt.set(threadId, Date.now());

  try {
    if (threadType === ThreadType.Group) {
      return await fetchGroupHistory(api, threadId, 50);
    }
  } catch (err) {
    console.error("[chat-history] syncHistoryForThread failed:", err?.message || err);
  }
  return null;
}

/** Debounced collector for the realtime old_messages stream. */
export function attachOldMessagesListener(api, onBatchStored) {
  if (oldMsgListenerAttached || !api?.listener) return;
  oldMsgListenerAttached = true;

  const flush = () => {
    oldMsgTimer = null;
    const batch = oldMsgBuffer;
    oldMsgBuffer = [];
    if (!batch.length) return;
    try {
      const result = storeMessagesBatch(batch);
      if (result.stored > 0) onBatchStored?.(result);
    } catch (err) {
      console.error("[chat-history] old_messages flush failed:", err?.message || err);
    }
  };

  api.listener.on("old_messages", (messages /*, type */) => {
    try {
      if (Array.isArray(messages) && messages.length) oldMsgBuffer.push(...messages);
      if (oldMsgTimer) clearTimeout(oldMsgTimer);
      oldMsgTimer = setTimeout(flush, OLD_MSG_DEBOUNCE);
    } catch (err) {
      console.error("[chat-history] old_messages handler failed:", err?.message || err);
    }
  });
}

/** Ask Zalo for old messages once per session (after cipher_key is ready). */
export function requestInitialHistorySync(api) {
  if (initialSyncDone || !api?.listener) return;
  initialSyncDone = true;
  try {
    api.listener.requestOldMessages(ThreadType.User);
    api.listener.requestOldMessages(ThreadType.Group);
  } catch (err) {
    console.error("[chat-history] requestOldMessages failed:", err?.message || err);
  }
}

/** Clear all per-session sync state (call on a fresh login). */
export function resetHistorySyncState() {
  historySyncAt.clear();
  initialSyncDone = false;
  oldMsgBuffer = [];
  if (oldMsgTimer) {
    clearTimeout(oldMsgTimer);
    oldMsgTimer = null;
  }
  // oldMsgListenerAttached intentionally left as-is: a new api object resets it
  // via the guard below.
  oldMsgListenerAttached = false;
}
