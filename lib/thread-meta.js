// Name + avatar resolution for threads and message senders.
//
// Stability rules baked in here:
//  - Per-id caches with a 1h TTL so we never hammer getUserInfo/getGroupInfo.
//  - Catalog sync only UPDATES threads that already exist (it never inserts the
//    user's entire friend/group list into the sidebar).
//  - Batch lookups are chunked; every network call is wrapped in try/catch.

import { ThreadType } from "zca-js";
import {
  listThreads,
  updateThreadMetaIfExists,
  updateMessageAvatar,
} from "./db.js";

const META_TTL = 60 * 60 * 1000; // 1 hour
const CHUNK = 50;

const userCache = new Map(); // userId -> { displayName, avatar, at }
const groupCache = new Map(); // groupId -> { name, avatar, at }
const aliasCache = new Map(); // userId -> alias

const fresh = (entry) => entry && Date.now() - entry.at < META_TTL;

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// ---- single-id lookups (cached) -------------------------------------------

async function fetchUser(api, userId) {
  if (fresh(userCache.get(userId))) return userCache.get(userId);
  try {
    const res = await api.getUserInfo(userId);
    const p = res?.changed_profiles?.[userId];
    if (p) {
      const entry = {
        displayName: p.displayName || p.zaloName || null,
        avatar: p.avatar || null,
        at: Date.now(),
      };
      userCache.set(userId, entry);
      return entry;
    }
  } catch (err) {
    console.error("[thread-meta] getUserInfo failed:", err?.message || err);
  }
  return userCache.get(userId) || null;
}

async function fetchGroup(api, groupId) {
  if (fresh(groupCache.get(groupId))) return groupCache.get(groupId);
  try {
    const res = await api.getGroupInfo(groupId);
    const g = res?.gridInfoMap?.[groupId];
    if (g) {
      const entry = {
        name: g.name || null,
        avatar: g.fullAvt || g.avt || null,
        at: Date.now(),
      };
      groupCache.set(groupId, entry);
      return entry;
    }
  } catch (err) {
    console.error("[thread-meta] getGroupInfo failed:", err?.message || err);
  }
  return groupCache.get(groupId) || null;
}

/** Resolve { title, avatar } for one thread. Cheap on cache hit. */
export async function resolveThreadMeta(api, threadId, threadType) {
  if (!api || !threadId) return { title: null, avatar: null };
  if (threadType === ThreadType.Group) {
    const g = await fetchGroup(api, threadId);
    return { title: g?.name || null, avatar: g?.avatar || null };
  }
  const u = await fetchUser(api, threadId);
  const alias = aliasCache.get(threadId);
  return { title: alias || u?.displayName || null, avatar: u?.avatar || null };
}

/**
 * Avatar for the sender of a non-self message.
 *  - DM: the avatar of the conversation partner (== thread avatar).
 *  - Group: the sender's own avatar (cached per senderId).
 * Always swallows errors and returns null on failure.
 */
export async function resolveSenderAvatar(api, { threadId, threadType, senderId }) {
  try {
    if (threadType === ThreadType.Group) {
      if (!senderId) return null;
      const u = await fetchUser(api, senderId);
      return u?.avatar || null;
    }
    const meta = await resolveThreadMeta(api, threadId, ThreadType.User);
    return meta.avatar || null;
  } catch (err) {
    console.error("[thread-meta] resolveSenderAvatar failed:", err?.message || err);
    return null;
  }
}

// ---- catalog sync (updates existing threads only) --------------------------

async function loadAliases(api) {
  try {
    const res = await api.getAliasList();
    for (const item of res?.items || []) {
      if (item?.userId && item?.alias) aliasCache.set(String(item.userId), item.alias);
    }
  } catch (err) {
    console.error("[thread-meta] getAliasList failed:", err?.message || err);
  }
}

async function loadFriends(api) {
  try {
    const friends = await api.getAllFriends();
    for (const f of friends || []) {
      if (!f?.userId) continue;
      userCache.set(String(f.userId), {
        displayName: f.displayName || f.zaloName || null,
        avatar: f.avatar || null,
        at: Date.now(),
      });
    }
  } catch (err) {
    console.error("[thread-meta] getAllFriends failed:", err?.message || err);
  }
}

/**
 * Refresh title/avatar for conversations that already exist in the DB. Runs in
 * the background after login. Never inserts new sidebar rows.
 */
export async function syncThreadCatalog(api) {
  if (!api) return;
  await loadAliases(api);
  await loadFriends(api);

  const threads = listThreads({ recentOnly: true });
  const userIds = threads
    .filter((t) => t.threadType !== ThreadType.Group)
    .map((t) => t.id);
  const groupIds = threads
    .filter((t) => t.threadType === ThreadType.Group)
    .map((t) => t.id);

  // Batch user lookups (only those not already cached fresh).
  const staleUsers = userIds.filter((id) => !fresh(userCache.get(id)));
  for (const part of chunk(staleUsers, CHUNK)) {
    try {
      const res = await api.getUserInfo(part);
      const profiles = res?.changed_profiles || {};
      for (const [uid, p] of Object.entries(profiles)) {
        userCache.set(uid, {
          displayName: p.displayName || p.zaloName || null,
          avatar: p.avatar || null,
          at: Date.now(),
        });
      }
    } catch (err) {
      console.error("[thread-meta] batch getUserInfo failed:", err?.message || err);
    }
  }

  // Batch group lookups.
  const staleGroups = groupIds.filter((id) => !fresh(groupCache.get(id)));
  for (const part of chunk(staleGroups, CHUNK)) {
    try {
      const res = await api.getGroupInfo(part);
      const map = res?.gridInfoMap || {};
      for (const [gid, g] of Object.entries(map)) {
        groupCache.set(gid, {
          name: g.name || null,
          avatar: g.fullAvt || g.avt || null,
          at: Date.now(),
        });
      }
    } catch (err) {
      console.error("[thread-meta] batch getGroupInfo failed:", err?.message || err);
    }
  }

  // Write resolved metadata back onto existing threads.
  let updated = 0;
  for (const t of threads) {
    if (t.threadType === ThreadType.Group) {
      const g = groupCache.get(t.id);
      if (g && updateThreadMetaIfExists(t.id, { title: g.name, avatar: g.avatar, threadType: ThreadType.Group }))
        updated++;
    } else {
      const u = userCache.get(t.id);
      const alias = aliasCache.get(t.id);
      const title = alias || u?.displayName || null;
      if ((title || u?.avatar) && updateThreadMetaIfExists(t.id, { title, avatar: u?.avatar || null, threadType: ThreadType.User }))
        updated++;
    }
  }
  return updated;
}

// ---- message enrichment ----------------------------------------------------

/**
 * Fill missing sender avatars on a list of messages for display.
 *  - self messages -> myAvatar
 *  - DM other -> thread avatar
 *  - group other -> per-sender avatar (one batched getUserInfo for all misses)
 * Uses module caches, so repeated opens of the same thread don't refetch.
 */
export async function enrichMessagesForDisplay(api, messages, { threadId, threadType, myAvatar }) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;

  let dmAvatar = null;
  if (threadType !== ThreadType.Group && api) {
    try {
      dmAvatar = (await resolveThreadMeta(api, threadId, ThreadType.User)).avatar;
    } catch {
      dmAvatar = null;
    }
  }

  // Collect group sender IDs that still need an avatar.
  if (threadType === ThreadType.Group && api) {
    const missing = new Set();
    for (const m of messages) {
      if (!m.isSelf && !m.senderAvatar && m.senderId && !fresh(userCache.get(m.senderId))) {
        missing.add(m.senderId);
      }
    }
    for (const part of chunk([...missing], CHUNK)) {
      try {
        const res = await api.getUserInfo(part);
        const profiles = res?.changed_profiles || {};
        for (const [uid, p] of Object.entries(profiles)) {
          userCache.set(uid, {
            displayName: p.displayName || p.zaloName || null,
            avatar: p.avatar || null,
            at: Date.now(),
          });
        }
      } catch (err) {
        console.error("[thread-meta] enrich batch failed:", err?.message || err);
      }
    }
  }

  for (const m of messages) {
    if (m.senderAvatar) continue;
    if (m.isSelf) {
      m.senderAvatar = myAvatar || null;
    } else if (threadType === ThreadType.Group) {
      const u = m.senderId ? userCache.get(m.senderId) : null;
      m.senderAvatar = u?.avatar || null;
      if (m.senderAvatar) updateMessageAvatar(m.id, m.senderAvatar);
    } else {
      m.senderAvatar = dmAvatar || null;
    }
  }

  return messages;
}

export function getCachedAlias(userId) {
  return aliasCache.get(String(userId)) || null;
}
