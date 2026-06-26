// Central Zalo orchestration: login (QR + saved cookie), the realtime listener,
// persistence, and Socket.IO broadcasting.

import { Zalo, LoginQRCallbackEventType, ThreadType } from "zca-js";

import { loadCredentials, saveCredentials } from "./credentials.js";
import {
  listThreads,
  getThread,
  getThreadMessages,
  insertMessage,
  upsertThread,
  rebuildThreadsFromMessages,
} from "./db.js";
import { normalizeIncomingMessage } from "./message-utils.js";
import {
  resolveThreadMeta,
  resolveSenderAvatar,
  syncThreadCatalog,
  enrichMessagesForDisplay,
} from "./thread-meta.js";
import {
  attachOldMessagesListener,
  requestInitialHistorySync,
  syncHistoryForThread,
  resetHistorySyncState,
} from "./chat-history.js";
import { findAutoReply } from "./auto-reply.js";
import { tryReply as aiTryReply } from "./ai-chat.js";
import { handleMessage as menuAgentHandle, handleImage as menuAgentImage } from "./menu-agent.js";
import { addLog } from "./activity-log.js";
import { maybeHandleRemoteReset } from "./tunnel.js";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0";
const LANGUAGE = "vi";
const CATALOG_SYNC_DELAY = 8000; // ms after login

let zalo = new Zalo({ logging: false, checkUpdate: false, selfListen: true });
let api = null;
let io = null;
let loginInFlight = null;

const appState = {
  loggedIn: false,
  loggingIn: false,
  uid: null,
  displayName: null,
  myAvatar: null,
  qr: {
    status: "idle", // idle|loading|generated|scanned|confirming|expired|declined|error|done
    image: null,
    message: "",
    scannedName: null,
  },
};

// ---- wiring ----------------------------------------------------------------

export function setIo(ioInstance) {
  io = ioInstance;
}

export function getPublicState() {
  return {
    loggedIn: appState.loggedIn,
    loggingIn: appState.loggingIn,
    uid: appState.uid,
    displayName: appState.displayName,
    myAvatar: appState.myAvatar,
    qr: { ...appState.qr },
  };
}

export function getBootstrap() {
  return {
    ...getPublicState(),
    threads: listThreads({ recentOnly: true }),
  };
}

function broadcastState() {
  io?.emit("state", getPublicState());
}

function broadcastThreads() {
  io?.emit("threads", listThreads({ recentOnly: true }));
}

function setQr(patch) {
  appState.qr = { ...appState.qr, ...patch };
  broadcastState();
}

// ---- login: saved credentials ---------------------------------------------

export async function tryLoginWithSavedCredentials() {
  const credentials = loadCredentials();
  if (!credentials) {
    console.log("[zalo] Chưa có credential đã lưu — cần đăng nhập QR.");
    return false;
  }
  try {
    appState.loggingIn = true;
    broadcastState();
    const loggedApi = await zalo.login({
      imei: credentials.imei,
      cookie: credentials.cookie,
      userAgent: credentials.userAgent || USER_AGENT,
      language: credentials.language || LANGUAGE,
    });
    await finalizeLogin(loggedApi);
    console.log("[zalo] Đăng nhập lại bằng credential thành công.");
    return true;
  } catch (err) {
    appState.loggingIn = false;
    setQr({ status: "idle", image: null, message: "" });
    console.warn("[zalo] Đăng nhập bằng credential thất bại:", err?.message || err);
    return false;
  }
}

// ---- login: QR -------------------------------------------------------------

function handleLoginQREvent(event) {
  try {
    switch (event.type) {
      case LoginQRCallbackEventType.QRCodeGenerated:
        setQr({
          status: "generated",
          image: `data:image/png;base64,${event.data.image}`,
          message: "Quét mã QR bằng app Zalo trên điện thoại của bạn.",
          scannedName: null,
        });
        break;

      case LoginQRCallbackEventType.QRCodeScanned:
        setQr({
          status: "scanned",
          message: "Đã quét mã — vui lòng xác nhận trên điện thoại…",
          scannedName: event.data?.display_name || null,
        });
        break;

      case LoginQRCallbackEventType.QRCodeExpired:
        setQr({
          status: "expired",
          image: null,
          message: "Mã QR đã hết hạn. Bấm “Tạo lại QR” để thử lại.",
        });
        break;

      case LoginQRCallbackEventType.QRCodeDeclined:
        setQr({
          status: "declined",
          image: null,
          message: "Đăng nhập đã bị từ chối trên điện thoại.",
        });
        break;

      case LoginQRCallbackEventType.GotLoginInfo:
        saveCredentials({
          imei: event.data.imei,
          cookie: event.data.cookie,
          userAgent: event.data.userAgent || USER_AGENT,
          language: LANGUAGE,
        });
        setQr({ status: "confirming", message: "Đang hoàn tất đăng nhập…" });
        break;

      default:
        break;
    }
  } catch (err) {
    console.error("[zalo] handleLoginQREvent error:", err?.message || err);
  }
}

export function startQRLogin() {
  if (appState.loggedIn) return getPublicState();
  if (loginInFlight) return getPublicState();

  appState.loggingIn = true;
  setQr({ status: "loading", image: null, message: "Đang tạo mã QR…", scannedName: null });

  loginInFlight = zalo
    .loginQR({ userAgent: USER_AGENT, language: LANGUAGE }, handleLoginQREvent)
    .then(async (loggedApi) => {
      if (loggedApi) {
        await finalizeLogin(loggedApi);
        setQr({ status: "done", image: null, message: "" });
      } else {
        appState.loggingIn = false;
        setQr({ status: "error", image: null, message: "Không lấy được phiên đăng nhập." });
      }
    })
    .catch((err) => {
      appState.loggingIn = false;
      setQr({
        status: "error",
        image: null,
        message: `Đăng nhập thất bại: ${err?.message || err}`,
      });
      console.error("[zalo] loginQR failed:", err?.message || err);
    })
    .finally(() => {
      loginInFlight = null;
    });

  return getPublicState();
}

// ---- post-login ------------------------------------------------------------

async function finalizeLogin(loggedApi) {
  api = loggedApi;
  appState.loggedIn = true;
  appState.loggingIn = false;
  appState.uid = api.getOwnId();

  // Own profile (name + avatar) for the header and self bubbles.
  try {
    const res = await api.getUserInfo(appState.uid);
    const me = res?.changed_profiles?.[appState.uid];
    if (me) {
      appState.displayName = me.displayName || me.zaloName || appState.displayName;
      appState.myAvatar = me.avatar || appState.myAvatar;
    }
  } catch (err) {
    console.warn("[zalo] getUserInfo(self) failed:", err?.message || err);
  }

  resetHistorySyncState();
  setupListener();

  const restored = rebuildThreadsFromMessages();
  console.log(`[zalo] Khôi phục ${restored} cuộc trò chuyện từ DB.`);

  broadcastState();
  broadcastThreads();

  // Background metadata sync — never blocks login.
  setTimeout(async () => {
    try {
      const updated = await syncThreadCatalog(api);
      console.log(`[zalo] Cập nhật metadata cho ${updated || 0} cuộc trò chuyện.`);
      broadcastThreads();
    } catch (err) {
      console.error("[zalo] syncThreadCatalog failed:", err?.message || err);
    }
  }, CATALOG_SYNC_DELAY);
}

function setupListener() {
  if (!api?.listener) return;

  api.listener.on("message", (message) => {
    persistAndBroadcastMessage(message).catch((err) =>
      console.error("[zalo] persist message failed:", err?.message || err)
    );
  });

  attachOldMessagesListener(api, () => {
    broadcastThreads();
  });

  api.listener.on("cipher_key", () => {
    requestInitialHistorySync(api);
  });

  api.listener.on("connected", () => console.log("[zalo] listener connected."));
  api.listener.on("closed", (code, reason) =>
    console.warn(`[zalo] listener closed (${code}): ${reason}`)
  );
  api.listener.on("error", (err) =>
    console.error("[zalo] listener error:", err?.message || err)
  );

  api.listener.start({ retryOnClose: true });
}

async function persistAndBroadcastMessage(message) {
  const n = normalizeIncomingMessage(message);
  if (!n) return;

  // Ensure the thread row exists BEFORE inserting the message — messages.thread_id
  // has a FK to threads.id. Title/avatar are enriched a few lines below.
  upsertThread({
    id: n.threadId,
    threadType: n.threadType,
    lastMessage: n.content,
    lastMessageAt: n.ts,
  });

  // sender avatar (never allowed to crash the process)
  let senderAvatar = null;
  try {
    if (n.isSelf) {
      senderAvatar = appState.myAvatar || null;
    } else {
      senderAvatar = await resolveSenderAvatar(api, {
        threadId: n.threadId,
        threadType: n.threadType,
        senderId: n.senderId,
      });
    }
  } catch (err) {
    console.error("[zalo] resolveSenderAvatar failed:", err?.message || err);
  }

  insertMessage({
    id: n.id,
    threadId: n.threadId,
    content: n.content,
    isSelf: n.isSelf,
    senderId: n.senderId,
    senderName: n.senderName,
    senderAvatar,
    msgType: n.msgType,
    ts: n.ts,
    rawJson: JSON.stringify(n.raw),
  });

  // thread title/avatar (cached, single thread — cheap)
  let meta = { title: null, avatar: null };
  try {
    meta = await resolveThreadMeta(api, n.threadId, n.threadType);
  } catch (err) {
    console.error("[zalo] resolveThreadMeta failed:", err?.message || err);
  }

  upsertThread({
    id: n.threadId,
    threadType: n.threadType,
    title: meta.title,
    avatar: meta.avatar,
    lastMessage: n.content,
    lastMessageAt: n.ts,
  });

  const payload = {
    id: n.id,
    threadId: n.threadId,
    content: n.content,
    isSelf: n.isSelf,
    senderId: n.senderId,
    senderName: n.senderName,
    senderAvatar,
    msgType: n.msgType,
    ts: n.ts,
    threadType: n.threadType,
  };

  io?.emit("new-message", payload);
  const t = getThread(n.threadId);
  if (t) io?.emit("thread-refresh", t);
  broadcastThreads();

  // Remote tunnel-reset command — checked for ALL messages (DM/group, self or
  // not), because the configured nick may be this very account. The handler
  // enforces the uidFrom === notify_zalo_id security check itself.
  maybeHandleRemoteReset(n).catch((err) =>
    console.error("[zalo] remote reset failed:", err?.message || err)
  );

  // Bot logic only for messages from others (never our own / bot replies).
  if (!n.isSelf) {
    const isText = typeof n.raw?.content === "string";

    if (isText) {
      addLog({
        event: "message_in",
        level: "info",
        summary: `Tin đến: "${String(n.content).slice(0, 120)}"`,
        detail: {
          threadId: n.threadId,
          threadType: n.threadType,
          senderId: n.senderId,
          senderName: n.senderName,
        },
      });
    }

    // 1) fixed /command auto-reply takes priority
    let handled = false;
    try {
      handled = await maybeAutoReply(n);
    } catch (err) {
      console.error("[zalo] auto-reply failed:", err?.message || err);
    }

    // 1.5) Menu Agent — only in its configured group, from allowed commanders.
    // If it owns the message (right group/sender) it claims it so AI Chat below
    // never double-answers, even when the agent stays silent on off-topic text.
    if (!handled && isText) {
      try {
        handled = await menuAgentHandle(n);
      } catch (err) {
        console.error("[zalo] menu-agent failed:", err?.message || err);
      }
    }

    // 1.6) Menu Agent — IMAGE recognition: nhận diện món ăn từ ảnh (Gemini vision).
    const isImage = n.msgType === "chat.photo" && n.raw?.content?.href;
    if (!handled && isImage) {
      try {
        handled = await menuAgentImage(n);
      } catch (err) {
        console.error("[zalo] menu-agent image failed:", err?.message || err);
      }
    }

    // 2) otherwise, AI Chat — only for plain text messages
    if (!handled && isText) {
      try {
        const aiReply = await aiTryReply(n.content, message);
        if (aiReply) {
          // In groups, @tag the person we're answering (like the Dr.Maya bot).
          let text = aiReply;
          let mentions;
          const senderUid = message?.data?.uidFrom ? String(message.data.uidFrom) : "";
          const senderName = String(message?.data?.dName || "").trim();
          if (n.threadType === ThreadType.Group && senderUid && senderName) {
            const tag = "@" + senderName;
            text = `${tag} ${aiReply}`;
            mentions = [{ uid: senderUid, pos: 0, len: tag.length }];
          }
          await sendChatMessage({
            threadId: n.threadId,
            text,
            threadType: n.threadType,
            mentions,
          });
          addLog({
            event: "send_ok",
            level: "ok",
            summary: "Đã gửi trả lời AI qua Zalo",
            detail: { threadId: n.threadId, reply: aiReply },
          });
        }
      } catch (err) {
        console.error("[zalo] ai-chat failed:", err?.message || err);
      }
    }
  }
}

async function maybeAutoReply(n) {
  const rule = findAutoReply(n.content);
  if (!rule) return false;
  console.log(`[auto-reply] khớp lệnh "${rule.command}" → trả lời thread ${n.threadId}`);
  await sendChatMessage({
    threadId: n.threadId,
    text: rule.replyText,
    threadType: n.threadType,
  });
  addLog({
    event: "auto_reply",
    level: "ok",
    summary: `Khớp lệnh "${rule.command}" → đã trả lời cố định`,
    detail: { command: rule.command, reply: rule.replyText, threadId: n.threadId },
  });
  return true;
}

// ---- send ------------------------------------------------------------------

export async function sendChatMessage({ threadId, text, threadType, mentions }) {
  if (!api || !appState.loggedIn) throw new Error("Chưa đăng nhập Zalo.");
  if (!threadId || !text || !text.trim()) throw new Error("Thiếu nội dung hoặc thread.");

  const type = Number(threadType) === ThreadType.Group ? ThreadType.Group : ThreadType.User;
  // Plain string send, unless we have @mentions (group tag) — then use the
  // object form { msg, mentions } that zca-js requires for tagging people.
  const sendArg =
    Array.isArray(mentions) && mentions.length ? { msg: text, mentions } : text;
  const res = await api.sendMessage(sendArg, threadId, type);
  const msgId = res?.message?.msgId;
  const ts = Date.now();
  const id = msgId ? String(msgId) : `local-${ts}`;

  upsertThread({ id: threadId, threadType: type, lastMessage: text, lastMessageAt: ts });

  insertMessage({
    id,
    threadId,
    content: text,
    isSelf: true,
    senderId: appState.uid,
    senderName: appState.displayName,
    senderAvatar: appState.myAvatar,
    msgType: "chat.text",
    ts,
    rawJson: null,
  });

  const payload = {
    id,
    threadId,
    content: text,
    isSelf: true,
    senderId: appState.uid,
    senderName: appState.displayName,
    senderAvatar: appState.myAvatar,
    msgType: "chat.text",
    ts,
    threadType: type,
  };

  io?.emit("new-message", payload);
  const t = getThread(threadId);
  if (t) io?.emit("thread-refresh", t);
  broadcastThreads();

  return payload;
}

// ---- read ------------------------------------------------------------------

export async function getMessagesForThread(threadId) {
  const thread = getThread(threadId);
  const threadType = thread?.threadType ?? ThreadType.User;

  if (api && appState.loggedIn) {
    try {
      const synced = await syncHistoryForThread(api, threadId, threadType);
      if (synced?.stored > 0) broadcastThreads();
    } catch (err) {
      console.error("[zalo] syncHistoryForThread failed:", err?.message || err);
    }
  }

  const messages = getThreadMessages(threadId, 500);
  try {
    await enrichMessagesForDisplay(api, messages, {
      threadId,
      threadType,
      myAvatar: appState.myAvatar,
    });
  } catch (err) {
    console.error("[zalo] enrichMessagesForDisplay failed:", err?.message || err);
  }

  return { messages, myAvatar: appState.myAvatar };
}

export async function refreshThreads() {
  if (api && appState.loggedIn) {
    try {
      await syncThreadCatalog(api);
    } catch (err) {
      console.error("[zalo] refreshThreads/syncThreadCatalog failed:", err?.message || err);
    }
    rebuildThreadsFromMessages();
  }
  const threads = listThreads({ recentOnly: true });
  broadcastThreads();
  return threads;
}

export function isLoggedIn() {
  return appState.loggedIn;
}

// ---- groups & members (for AI Chat scope filter) ---------------------------

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** All groups the account is in → [{ id, name }] sorted A→Z (vi). */
export async function listGroups() {
  if (!api) return [];
  let ids = [];
  try {
    const all = await api.getAllGroups();
    ids = Object.keys(all?.gridVerMap || {});
  } catch (err) {
    console.error("[zalo] getAllGroups failed:", err?.message || err);
    return [];
  }

  const groups = [];
  // getGroupInfo MUST be batched (sending 500+ ids at once -> "Tham số không hợp lệ").
  for (const part of chunk(ids, 25)) {
    try {
      const res = await api.getGroupInfo(part);
      const map = res?.gridInfoMap || {};
      for (const [id, g] of Object.entries(map)) {
        groups.push({ id, name: g?.name || id });
      }
    } catch (err) {
      console.error("[zalo] getGroupInfo(batch) failed:", err?.message || err);
    }
  }

  groups.sort((a, b) => String(a.name).localeCompare(String(b.name), "vi"));
  return groups;
}

/** Look up a Zalo account by phone number → { uid, name } or null. */
function phoneVariants(p) {
  p = String(p || "").replace(/[\s.\-()]/g, "");
  const out = new Set();
  if (p) out.add(p);
  if (p.startsWith("0")) out.add("84" + p.slice(1));
  if (p.startsWith("+84")) out.add("84" + p.slice(3));
  if (p.startsWith("+")) out.add(p.slice(1));
  if (p.startsWith("84")) out.add("0" + p.slice(2));
  return [...out];
}

export async function lookupUidByPhone(phone) {
  if (!api) return null;
  try {
    const res = await api.getMultiUsersByPhones(phoneVariants(phone));
    for (const key of Object.keys(res || {})) {
      const u = res[key];
      if (u && u.uid) return { uid: String(u.uid), name: u.display_name || u.zalo_name || "" };
    }
  } catch (err) {
    console.error("[zalo] lookupUidByPhone failed:", err?.message || err);
  }
  return null;
}

/** Accept either a UID (long numeric) or a phone number → resolve to a UID. */
export async function resolveZaloRecipient(idOrPhone) {
  const s = String(idOrPhone || "").trim();
  if (!s) return null;
  if (/^\d{15,}$/.test(s)) return s; // already a UID
  const r = await lookupUidByPhone(s);
  return r ? r.uid : null;
}

/** Members of one group → [{ id, displayName, zaloName }]. */
export async function listGroupMembers(groupId) {
  if (!api || !groupId) return [];

  let g;
  try {
    const res = await api.getGroupInfo(groupId);
    g = res?.gridInfoMap?.[groupId];
  } catch (err) {
    console.error("[zalo] getGroupInfo(member) failed:", err?.message || err);
    return [];
  }
  if (!g) return [];

  const ids = new Set();
  const names = new Map(); // id -> { displayName, zaloName }

  for (const m of g.currentMems || []) {
    if (m?.id) {
      ids.add(String(m.id));
      names.set(String(m.id), { displayName: m.dName || null, zaloName: m.zaloName || null });
    }
  }
  for (const uid of g.memberIds || []) if (uid) ids.add(String(uid));
  // memVerList entries look like "uid_0" — strip the suffix.
  for (const v of g.memVerList || []) {
    if (v) ids.add(String(v).split("_")[0]);
  }

  const idList = [...ids].filter(Boolean);

  // Enrich names via getGroupMembersInfo (batch of 50).
  for (const part of chunk(idList, 50)) {
    try {
      const res = await api.getGroupMembersInfo(part);
      const profiles = res?.profiles || {};
      for (const [id, p] of Object.entries(profiles)) {
        names.set(String(id), {
          displayName: p.displayName || names.get(String(id))?.displayName || null,
          zaloName: p.zaloName || names.get(String(id))?.zaloName || null,
        });
      }
    } catch (err) {
      console.error("[zalo] getGroupMembersInfo(batch) failed:", err?.message || err);
    }
  }

  return idList.map((id) => ({
    id,
    displayName: names.get(id)?.displayName || null,
    zaloName: names.get(id)?.zaloName || null,
  }));
}
