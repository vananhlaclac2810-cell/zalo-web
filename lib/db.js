// SQLite persistence using Node's built-in node:sqlite (DatabaseSync).
//
// NOTE on dependency choice: the original spec calls for the `sqlite3` npm
// package, but that is a native add-on with no prebuilt binaries for Node 24
// on Windows (it would require Visual Studio build tools). Node 24 ships a
// stable built-in SQLite (`node:sqlite`) that needs no compilation. Because
// every SQLite call in this app is isolated inside this single module, swapping
// the driver here keeps the rest of the codebase identical to the spec.

import { DatabaseSync } from "node:sqlite";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
// Defaults to data/zalo.db; override with ZALO_DB_PATH (used by tests so they
// never touch the live database).
export const DB_PATH = process.env.ZALO_DB_PATH || path.join(__dirname, "..", "data", "zalo.db");

let db = null;

/** Normalize a timestamp to milliseconds (Zalo sometimes returns seconds). */
export function normalizeTs(ts) {
  let n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return Date.now();
  if (n < 1e12) n = n * 1000; // seconds -> ms
  return Math.round(n);
}

export function initDb() {
  mkdirSync(path.join(__dirname, "..", "data"), { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY,
      thread_type INTEGER NOT NULL DEFAULT 0,
      title TEXT,
      avatar TEXT,
      last_message TEXT,
      last_message_at INTEGER,
      updated_at INTEGER NOT NULL
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      content TEXT NOT NULL,
      is_self INTEGER NOT NULL DEFAULT 0,
      sender_id TEXT,
      sender_name TEXT,
      sender_avatar TEXT,
      msg_type TEXT,
      ts INTEGER NOT NULL,
      raw_json TEXT,
      FOREIGN KEY (thread_id) REFERENCES threads(id)
    );
  `);

  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_messages_thread_ts ON messages(thread_id, ts);"
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS auto_reply_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      command TEXT NOT NULL,
      match_anywhere INTEGER NOT NULL DEFAULT 1,
      normalize INTEGER NOT NULL DEFAULT 1,
      reply_text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_chat_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      groq_api_key TEXT NOT NULL DEFAULT '',
      allowed_topics TEXT NOT NULL DEFAULT '',
      role_tone TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
  `);
  db.exec(`
    INSERT OR IGNORE INTO ai_chat_config (id, groq_api_key, allowed_topics, role_tone)
    VALUES (1, '', '', '');
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      original_name TEXT NOT NULL,
      file_ext TEXT NOT NULL,
      content_md TEXT NOT NULL,
      file_size INTEGER NOT NULL DEFAULT 0,
      char_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event TEXT NOT NULL,
      level TEXT NOT NULL DEFAULT 'info',
      summary TEXT NOT NULL,
      detail TEXT,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_otp_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      otp_enabled INTEGER NOT NULL DEFAULT 0,
      otp_zalo_id TEXT NOT NULL DEFAULT '',
      otp_email TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
  `);
  db.exec(`
    INSERT OR IGNORE INTO auth_otp_config (id, otp_enabled, otp_zalo_id, otp_email)
    VALUES (1, 0, '', '');
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS backup_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      github_enabled INTEGER NOT NULL DEFAULT 0,
      github_repo TEXT NOT NULL DEFAULT '',
      github_token TEXT NOT NULL DEFAULT '',
      github_branch TEXT NOT NULL DEFAULT 'main',
      gdrive_enabled INTEGER NOT NULL DEFAULT 0,
      gdrive_folder_id TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
  `);
  db.exec(`
    INSERT OR IGNORE INTO backup_config (id) VALUES (1);
  `);

  // Append-only history of backup runs (manual + scheduled). CRUD-able from UI.
  db.exec(`
    CREATE TABLE IF NOT EXISTS backup_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      status TEXT NOT NULL DEFAULT 'success',
      trigger TEXT NOT NULL DEFAULT 'manual',
      message TEXT NOT NULL DEFAULT '',
      github_ok INTEGER,
      gdrive_ok INTEGER,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      notified TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS tunnel_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0,
      notify_zalo_id TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
  `);
  db.exec(`
    INSERT OR IGNORE INTO tunnel_config (id, enabled, notify_zalo_id) VALUES (1, 0, '');
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS email_important_signals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT NOT NULL UNIQUE,
      sender_email TEXT NOT NULL DEFAULT '',
      subject TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS email_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      load_count INTEGER NOT NULL DEFAULT 10,
      learned_text TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
  `);
  db.exec(`
    INSERT OR IGNORE INTO email_config (id, load_count, learned_text) VALUES (1, 10, '');
  `);

  // ---- Loky Food: menu-management tables ----------------------------------
  // Timestamps use INTEGER epoch-seconds to match the rest of this app
  // (the spec's DATETIME columns map cleanly onto the same fmtEpoch helper).
  db.exec(`
    CREATE TABLE IF NOT EXISTS dishes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      cooking_method TEXT,
      note TEXT,
      tags TEXT,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS ingredients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dish_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      quantity TEXT,
      note TEXT,
      FOREIGN KEY (dish_id) REFERENCES dishes(id) ON DELETE CASCADE
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS menus (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      meal_time TEXT NOT NULL,
      dish_ids TEXT,
      note TEXT,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS menu_ingredients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      menu_id INTEGER NOT NULL,
      dish_id INTEGER NOT NULL,
      ingredient_name TEXT NOT NULL,
      quantity TEXT,
      note TEXT,
      FOREIGN KEY (menu_id) REFERENCES menus(id) ON DELETE CASCADE,
      FOREIGN KEY (dish_id) REFERENCES dishes(id) ON DELETE CASCADE
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS menu_feedbacks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      meal_time TEXT,
      dish_id INTEGER NOT NULL,
      dish_name TEXT NOT NULL DEFAULT '',
      user_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
      UNIQUE (dish_id, user_id, date),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS menu_confirmations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
      UNIQUE (date, user_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_menus_date ON menus(date);");
  db.exec("CREATE INDEX IF NOT EXISTS idx_menus_date_meal ON menus(date, meal_time);");
  db.exec("CREATE INDEX IF NOT EXISTS idx_ingredients_dish ON ingredients(dish_id);");
  db.exec("CREATE INDEX IF NOT EXISTS idx_menu_ingredients_menu ON menu_ingredients(menu_id);");

  // Loky Food — chat-agent config (singleton). The LLM key itself is reused from
  // ai_chat_config; this only stores WHERE it listens and HOW it behaves.
  db.exec(`
    CREATE TABLE IF NOT EXISTS menu_agent_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0,
      group_id TEXT NOT NULL DEFAULT '',
      sender_ids TEXT NOT NULL DEFAULT '[]',
      topics TEXT NOT NULL DEFAULT 'Trao đổi về thực đơn, nấu ăn và dinh dưỡng',
      soul TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
  `);
  db.exec("INSERT OR IGNORE INTO menu_agent_config (id) VALUES (1);");

  // Migration-safe ALTERs for databases created by older versions. Each is
  // wrapped because "duplicate column" throws when the column already exists.
  for (const sql of [
    "ALTER TABLE threads ADD COLUMN avatar TEXT",
    "ALTER TABLE messages ADD COLUMN sender_id TEXT",
    "ALTER TABLE messages ADD COLUMN sender_avatar TEXT",
    "ALTER TABLE ai_chat_config ADD COLUMN allowed_group_id TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE ai_chat_config ADD COLUMN allowed_sender_ids TEXT NOT NULL DEFAULT '[]'",
    "ALTER TABLE ai_chat_config ADD COLUMN use_knowledge INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE ai_chat_config ADD COLUMN knowledge_file_ids TEXT NOT NULL DEFAULT '[]'",
    "ALTER TABLE tunnel_config ADD COLUMN remote_reset_enabled INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE tunnel_config ADD COLUMN remote_reset_commands TEXT NOT NULL DEFAULT '/reset'",
    "ALTER TABLE auth_otp_config ADD COLUMN tailscale_only INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE backup_config ADD COLUMN schedule_enabled INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE backup_config ADD COLUMN schedule_interval_hours INTEGER NOT NULL DEFAULT 24",
    "ALTER TABLE backup_config ADD COLUMN notify_enabled INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE backup_config ADD COLUMN notify_email TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE backup_config ADD COLUMN notify_zalo_id TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE backup_config ADD COLUMN notify_on TEXT NOT NULL DEFAULT 'all'",
    "ALTER TABLE backup_config ADD COLUMN last_run_at INTEGER NOT NULL DEFAULT 0",
    // Loky Food agent: which engine drives it + LLM creds (opencode/Gemini).
    "ALTER TABLE menu_agent_config ADD COLUMN engine TEXT NOT NULL DEFAULT 'opencode'",
    "ALTER TABLE menu_agent_config ADD COLUMN api_key TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE menu_agent_config ADD COLUMN model TEXT NOT NULL DEFAULT 'google/gemini-2.5-flash'",
  ]) {
    try {
      db.exec(sql);
    } catch {
      /* column already exists — ignore */
    }
  }

  return db;
}

function ensureDb() {
  if (!db) throw new Error("initDb() must be called before using the database");
  return db;
}

/** Expose the shared connection to sibling DB modules (e.g. lib/menu-db.js). */
export function getDb() {
  return ensureDb();
}

// ---- row mappers -----------------------------------------------------------

function mapThread(row) {
  if (!row) return null;
  return {
    id: row.id,
    threadType: row.thread_type ?? 0,
    title: row.title || null,
    avatar: row.avatar || null,
    lastMessage: row.last_message || null,
    lastMessageAt: row.last_message_at || null,
    updatedAt: row.updated_at || null,
  };
}

function mapMessage(row) {
  if (!row) return null;
  return {
    id: row.id,
    threadId: row.thread_id,
    content: row.content,
    isSelf: row.is_self === 1,
    senderId: row.sender_id || null,
    senderName: row.sender_name || null,
    senderAvatar: row.sender_avatar || null,
    msgType: row.msg_type || null,
    ts: row.ts,
  };
}

// ---- threads ---------------------------------------------------------------

export function listThreads({ recentOnly = true } = {}) {
  const d = ensureDb();
  const where = recentOnly
    ? `WHERE last_message IS NOT NULL
         OR id IN (SELECT DISTINCT thread_id FROM messages)`
    : "";
  const rows = d
    .prepare(
      `SELECT * FROM threads
       ${where}
       ORDER BY COALESCE(last_message_at, updated_at) DESC`
    )
    .all();
  return rows.map(mapThread);
}

export function getThread(id) {
  const d = ensureDb();
  return mapThread(d.prepare("SELECT * FROM threads WHERE id = ?").get(id));
}

/**
 * Insert or update a thread. title/avatar are preserved when null is passed.
 * last_message/last_message_at only advance forward (older batches never
 * clobber a newer preview).
 */
export function upsertThread({
  id,
  threadType = 0,
  title = null,
  avatar = null,
  lastMessage = null,
  lastMessageAt = null,
}) {
  if (!id) return;
  const d = ensureDb();
  const now = Date.now();
  d.prepare(
    `INSERT INTO threads (id, thread_type, title, avatar, last_message, last_message_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       thread_type = excluded.thread_type,
       title  = COALESCE(excluded.title, threads.title),
       avatar = COALESCE(excluded.avatar, threads.avatar),
       last_message = CASE
         WHEN excluded.last_message_at IS NULL THEN threads.last_message
         WHEN excluded.last_message_at >= COALESCE(threads.last_message_at, 0)
           THEN COALESCE(excluded.last_message, threads.last_message)
         ELSE threads.last_message END,
       last_message_at = CASE
         WHEN excluded.last_message_at IS NULL THEN threads.last_message_at
         WHEN excluded.last_message_at >= COALESCE(threads.last_message_at, 0)
           THEN excluded.last_message_at
         ELSE threads.last_message_at END,
       updated_at = excluded.updated_at`
  ).run(
    id,
    threadType,
    title,
    avatar,
    lastMessage,
    lastMessageAt,
    now
  );
}

/** Update only title/avatar/type of an EXISTING thread (used by catalog sync). */
export function updateThreadMetaIfExists(id, { title = null, avatar = null, threadType = null } = {}) {
  if (!id) return false;
  const d = ensureDb();
  const res = d
    .prepare(
      `UPDATE threads SET
         title  = COALESCE(?, title),
         avatar = COALESCE(?, avatar),
         thread_type = COALESCE(?, thread_type),
         updated_at = ?
       WHERE id = ?`
    )
    .run(title, avatar, threadType, Date.now(), id);
  return res.changes > 0;
}

// ---- messages --------------------------------------------------------------

export function getThreadMessages(threadId, limit = 500) {
  const d = ensureDb();
  // Take the most recent `limit` rows, then return them oldest-first for display.
  const rows = d
    .prepare(
      `SELECT * FROM (
         SELECT * FROM messages WHERE thread_id = ? ORDER BY ts DESC LIMIT ?
       ) ORDER BY ts ASC`
    )
    .all(threadId, limit);
  return rows.map(mapMessage);
}

export function insertMessage({
  id,
  threadId,
  content,
  isSelf = false,
  senderId = null,
  senderName = null,
  senderAvatar = null,
  msgType = null,
  ts,
  rawJson = null,
}) {
  if (!id || !threadId) return false;
  const d = ensureDb();
  const res = d
    .prepare(
      `INSERT OR IGNORE INTO messages
         (id, thread_id, content, is_self, sender_id, sender_name, sender_avatar, msg_type, ts, raw_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      String(id),
      String(threadId),
      content == null ? "" : String(content),
      isSelf ? 1 : 0,
      senderId,
      senderName,
      senderAvatar,
      msgType,
      normalizeTs(ts),
      rawJson
    );
  return res.changes > 0;
}

/** Patch sender_avatar on a stored message after enrichment. */
export function updateMessageAvatar(id, senderAvatar) {
  if (!id || !senderAvatar) return;
  const d = ensureDb();
  d.prepare("UPDATE messages SET sender_avatar = ? WHERE id = ? AND (sender_avatar IS NULL OR sender_avatar = '')").run(
    senderAvatar,
    String(id)
  );
}

/**
 * Recreate / refresh thread rows from the messages table. Used after login so
 * the sidebar shows every conversation that has stored messages, even if a
 * thread row was never created. title/avatar are preserved.
 */
export function rebuildThreadsFromMessages() {
  const d = ensureDb();
  const rows = d
    .prepare(
      `SELECT m.thread_id AS id, m.content AS last_message, m.ts AS last_message_at
       FROM messages m
       INNER JOIN (
         SELECT thread_id, MAX(ts) AS maxts FROM messages GROUP BY thread_id
       ) latest
         ON latest.thread_id = m.thread_id AND latest.maxts = m.ts
       GROUP BY m.thread_id`
    )
    .all();

  for (const r of rows) {
    upsertThread({
      id: r.id,
      lastMessage: r.last_message,
      lastMessageAt: r.last_message_at,
    });
  }
  return rows.length;
}

export function countMessages() {
  const d = ensureDb();
  const r = d.prepare("SELECT COUNT(*) AS c FROM messages").get();
  return r?.c ?? 0;
}

// ---- auto-reply rules ------------------------------------------------------

function mapRule(row) {
  if (!row) return null;
  return {
    id: row.id,
    command: row.command,
    matchAnywhere: row.match_anywhere === 1,
    normalize: row.normalize === 1,
    replyText: row.reply_text,
    createdAt: row.created_at,
  };
}

export function listAutoReplyRules() {
  const d = ensureDb();
  const rows = d
    .prepare("SELECT * FROM auto_reply_rules ORDER BY created_at DESC")
    .all();
  return rows.map(mapRule);
}

export function getAutoReplyRule(id) {
  const d = ensureDb();
  return mapRule(d.prepare("SELECT * FROM auto_reply_rules WHERE id = ?").get(Number(id)));
}

export function createAutoReplyRule({ command, matchAnywhere = true, normalize = true, replyText }) {
  const d = ensureDb();
  const res = d
    .prepare(
      `INSERT INTO auto_reply_rules (command, match_anywhere, normalize, reply_text, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(command, matchAnywhere ? 1 : 0, normalize ? 1 : 0, replyText, Date.now());
  return getAutoReplyRule(Number(res.lastInsertRowid));
}

export function updateAutoReplyRule(id, { command, matchAnywhere, normalize, replyText }) {
  const d = ensureDb();
  const res = d
    .prepare(
      `UPDATE auto_reply_rules SET
         command = COALESCE(?, command),
         match_anywhere = COALESCE(?, match_anywhere),
         normalize = COALESCE(?, normalize),
         reply_text = COALESCE(?, reply_text)
       WHERE id = ?`
    )
    .run(
      command ?? null,
      matchAnywhere == null ? null : matchAnywhere ? 1 : 0,
      normalize == null ? null : normalize ? 1 : 0,
      replyText ?? null,
      Number(id)
    );
  if (res.changes === 0) return null;
  return getAutoReplyRule(id);
}

export function deleteAutoReplyRule(id) {
  const d = ensureDb();
  const res = d.prepare("DELETE FROM auto_reply_rules WHERE id = ?").run(Number(id));
  return res.changes > 0;
}

// ---- AI chat config (singleton row id=1) -----------------------------------

function parseSenderIds(raw) {
  try {
    const arr = JSON.parse(raw || "[]");
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}

export function getAiChatConfig() {
  const d = ensureDb();
  const row = d.prepare("SELECT * FROM ai_chat_config WHERE id = 1").get();
  if (!row) {
    return {
      groqApiKey: "",
      allowedTopics: "",
      roleTone: "",
      allowedGroupId: "",
      allowedSenderIds: [],
      updatedAt: 0,
    };
  }
  return {
    groqApiKey: row.groq_api_key || "",
    allowedTopics: row.allowed_topics || "",
    roleTone: row.role_tone || "",
    allowedGroupId: row.allowed_group_id || "",
    allowedSenderIds: parseSenderIds(row.allowed_sender_ids),
    useKnowledge: row.use_knowledge === 1,
    knowledgeFileIds: parseSenderIds(row.knowledge_file_ids).map(Number).filter((n) => !Number.isNaN(n)),
    updatedAt: row.updated_at || 0,
  };
}

export function saveAiChatConfig({
  groqApiKey = "",
  allowedTopics = "",
  roleTone = "",
  allowedGroupId = "",
  allowedSenderIds = [],
  useKnowledge = false,
  knowledgeFileIds = [],
}) {
  const d = ensureDb();
  const senderIdsJson = JSON.stringify(
    Array.isArray(allowedSenderIds) ? allowedSenderIds.map(String) : []
  );
  const knowledgeIdsJson = JSON.stringify(
    Array.isArray(knowledgeFileIds) ? knowledgeFileIds.map(Number).filter((n) => !Number.isNaN(n)) : []
  );
  d.prepare(
    `UPDATE ai_chat_config
       SET groq_api_key = ?, allowed_topics = ?, role_tone = ?,
           allowed_group_id = ?, allowed_sender_ids = ?,
           use_knowledge = ?, knowledge_file_ids = ?, updated_at = ?
     WHERE id = 1`
  ).run(
    groqApiKey,
    allowedTopics,
    roleTone,
    String(allowedGroupId || ""),
    senderIdsJson,
    useKnowledge ? 1 : 0,
    knowledgeIdsJson,
    Math.floor(Date.now() / 1000)
  );
  return getAiChatConfig();
}

// ---- knowledge files -------------------------------------------------------

function mapKnowledgeMeta(row) {
  if (!row) return null;
  return {
    id: row.id,
    originalName: row.original_name,
    fileExt: row.file_ext,
    charCount: row.char_count || 0,
    fileSize: row.file_size || 0,
    createdAt: row.created_at || 0,
  };
}

export function getAllKnowledgeFiles() {
  const d = ensureDb();
  const rows = d
    .prepare(
      "SELECT id, original_name, file_ext, char_count, file_size, created_at FROM knowledge_files ORDER BY created_at DESC"
    )
    .all();
  return rows.map(mapKnowledgeMeta);
}

export function getKnowledgeFileById(id) {
  const d = ensureDb();
  const row = d.prepare("SELECT * FROM knowledge_files WHERE id = ?").get(Number(id));
  if (!row) return null;
  return { ...mapKnowledgeMeta(row), contentMd: row.content_md || "" };
}

export function getKnowledgeFilesByIds(ids) {
  const d = ensureDb();
  const nums = (Array.isArray(ids) ? ids : []).map(Number).filter((n) => !Number.isNaN(n));
  if (!nums.length) return [];
  const placeholders = nums.map(() => "?").join(",");
  const rows = d
    .prepare(`SELECT * FROM knowledge_files WHERE id IN (${placeholders})`)
    .all(...nums);
  return rows.map((row) => ({ ...mapKnowledgeMeta(row), contentMd: row.content_md || "" }));
}

export function createKnowledgeFile({ originalName, fileExt, contentMd, fileSize = 0 }) {
  const d = ensureDb();
  const charCount = String(contentMd || "").length;
  const res = d
    .prepare(
      `INSERT INTO knowledge_files (original_name, file_ext, content_md, file_size, char_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      String(originalName || "untitled"),
      String(fileExt || ""),
      String(contentMd || ""),
      Number(fileSize) || 0,
      charCount,
      Math.floor(Date.now() / 1000)
    );
  return getKnowledgeFileById(Number(res.lastInsertRowid));
}

export function deleteKnowledgeFile(id) {
  const d = ensureDb();
  const res = d.prepare("DELETE FROM knowledge_files WHERE id = ?").run(Number(id));
  return res.changes > 0;
}

// ---- activity logs ---------------------------------------------------------

const MAX_LOGS = 500;

export function insertActivityLog({ event, level = "info", summary, detail = null }) {
  const d = ensureDb();
  const detailJson = detail == null ? null : typeof detail === "string" ? detail : JSON.stringify(detail);
  const res = d
    .prepare(
      `INSERT INTO activity_logs (event, level, summary, detail, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(String(event || ""), String(level || "info"), String(summary || ""), detailJson, Math.floor(Date.now() / 1000));

  // Keep only the newest MAX_LOGS rows.
  d.prepare(
    `DELETE FROM activity_logs
     WHERE id NOT IN (SELECT id FROM activity_logs ORDER BY id DESC LIMIT ?)`
  ).run(MAX_LOGS);

  const row = d.prepare("SELECT * FROM activity_logs WHERE id = ?").get(Number(res.lastInsertRowid));
  return mapActivityLog(row);
}

function mapActivityLog(row) {
  if (!row) return null;
  let detail = null;
  if (row.detail) {
    try {
      detail = JSON.parse(row.detail);
    } catch {
      detail = row.detail;
    }
  }
  return {
    id: row.id,
    event: row.event,
    level: row.level,
    summary: row.summary,
    detail,
    createdAt: row.created_at || 0,
  };
}

export function getActivityLogs(limit = 150) {
  const d = ensureDb();
  const rows = d
    .prepare("SELECT * FROM activity_logs ORDER BY id DESC LIMIT ?")
    .all(Math.max(1, Math.min(500, Number(limit) || 150)));
  return rows.map(mapActivityLog);
}

export function clearActivityLogs() {
  const d = ensureDb();
  d.prepare("DELETE FROM activity_logs").run();
  return true;
}

// ---- users (auth) ----------------------------------------------------------

function mapUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    passwordHash: row.password_hash,
    updatedAt: row.updated_at || 0,
  };
}

export function countUsers() {
  const d = ensureDb();
  return d.prepare("SELECT COUNT(*) AS c FROM users").get()?.c ?? 0;
}

export function getUserByUsername(username) {
  const d = ensureDb();
  return mapUser(d.prepare("SELECT * FROM users WHERE username = ?").get(String(username || "")));
}

export function getUserById(id) {
  const d = ensureDb();
  return mapUser(d.prepare("SELECT * FROM users WHERE id = ?").get(Number(id)));
}

export function createUser(username, passwordHash) {
  const d = ensureDb();
  const res = d
    .prepare("INSERT INTO users (username, password_hash, updated_at) VALUES (?, ?, ?)")
    .run(String(username), String(passwordHash), Math.floor(Date.now() / 1000));
  return getUserById(Number(res.lastInsertRowid));
}

export function updateUserPassword(id, passwordHash) {
  const d = ensureDb();
  const res = d
    .prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?")
    .run(String(passwordHash), Math.floor(Date.now() / 1000), Number(id));
  return res.changes > 0;
}

export function getOtpConfig() {
  const d = ensureDb();
  const row = d.prepare("SELECT * FROM auth_otp_config WHERE id = 1").get();
  if (!row) return { otpEnabled: false, otpZaloId: "", otpEmail: "", tailscaleOnly: false };
  return {
    otpEnabled: row.otp_enabled === 1,
    otpZaloId: row.otp_zalo_id || "",
    otpEmail: row.otp_email || "",
    tailscaleOnly: row.tailscale_only === 1,
  };
}

export function saveOtpConfig({ otpEnabled = false, otpZaloId = "", otpEmail = "", tailscaleOnly = false }) {
  const d = ensureDb();
  d.prepare(
    "UPDATE auth_otp_config SET otp_enabled = ?, otp_zalo_id = ?, otp_email = ?, tailscale_only = ?, updated_at = ? WHERE id = 1"
  ).run(
    otpEnabled ? 1 : 0,
    String(otpZaloId || ""),
    String(otpEmail || ""),
    tailscaleOnly ? 1 : 0,
    Math.floor(Date.now() / 1000)
  );
  return getOtpConfig();
}

// ---- tunnel config (singleton row id=1) ------------------------------------

export function getTunnelConfig() {
  const d = ensureDb();
  const row = d.prepare("SELECT * FROM tunnel_config WHERE id = 1").get();
  if (!row) {
    return { enabled: false, notifyZaloId: "", remoteResetEnabled: false, remoteResetCommands: "/reset" };
  }
  return {
    enabled: row.enabled === 1,
    notifyZaloId: row.notify_zalo_id || "",
    remoteResetEnabled: row.remote_reset_enabled === 1,
    remoteResetCommands: row.remote_reset_commands || "/reset",
  };
}

export function saveTunnelConfig({
  enabled = false,
  notifyZaloId = "",
  remoteResetEnabled = false,
  remoteResetCommands = "/reset",
}) {
  const d = ensureDb();
  d.prepare(
    `UPDATE tunnel_config
       SET enabled = ?, notify_zalo_id = ?, remote_reset_enabled = ?, remote_reset_commands = ?, updated_at = ?
     WHERE id = 1`
  ).run(
    enabled ? 1 : 0,
    String(notifyZaloId || ""),
    remoteResetEnabled ? 1 : 0,
    String(remoteResetCommands || "/reset"),
    Math.floor(Date.now() / 1000)
  );
  return getTunnelConfig();
}

// ---- email: important signals + config -------------------------------------

function mapSignal(row) {
  if (!row) return null;
  return {
    id: row.id,
    messageId: row.message_id,
    senderEmail: row.sender_email || "",
    subject: row.subject || "",
    body: row.body || "",
    createdAt: row.created_at || 0,
  };
}

export function listImportantSignals() {
  const d = ensureDb();
  return d
    .prepare("SELECT * FROM email_important_signals ORDER BY created_at DESC")
    .all()
    .map(mapSignal);
}

export function addImportantSignal({ messageId, senderEmail = "", subject = "", body = "" }) {
  if (!messageId) return false;
  const d = ensureDb();
  d.prepare(
    `INSERT INTO email_important_signals (message_id, sender_email, subject, body, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(message_id) DO UPDATE SET
       sender_email = excluded.sender_email,
       subject = excluded.subject,
       body = excluded.body`
  ).run(
    String(messageId),
    String(senderEmail || ""),
    String(subject || ""),
    String(body || "").slice(0, 8000),
    Math.floor(Date.now() / 1000)
  );
  return true;
}

export function removeImportantSignal(messageId) {
  const d = ensureDb();
  const res = d.prepare("DELETE FROM email_important_signals WHERE message_id = ?").run(String(messageId));
  return res.changes > 0;
}

export function getEmailConfig() {
  const d = ensureDb();
  const row = d.prepare("SELECT * FROM email_config WHERE id = 1").get();
  if (!row) return { loadCount: 10, learnedText: "" };
  return { loadCount: row.load_count || 10, learnedText: row.learned_text || "" };
}

export function saveEmailConfig({ loadCount, learnedText } = {}) {
  const d = ensureDb();
  d.prepare(
    `UPDATE email_config
       SET load_count = COALESCE(?, load_count),
           learned_text = COALESCE(?, learned_text),
           updated_at = ?
     WHERE id = 1`
  ).run(
    loadCount == null ? null : Number(loadCount),
    learnedText == null ? null : String(learnedText),
    Math.floor(Date.now() / 1000)
  );
  return getEmailConfig();
}

// ---- backup config + DB checkpoint -----------------------------------------

export function getBackupConfig() {
  const d = ensureDb();
  const row = d.prepare("SELECT * FROM backup_config WHERE id = 1").get();
  if (!row) {
    return {
      githubEnabled: false,
      githubRepo: "",
      githubToken: "",
      githubBranch: "main",
      gdriveEnabled: false,
      gdriveFolderId: "",
      scheduleEnabled: false,
      scheduleIntervalHours: 24,
      notifyEnabled: false,
      notifyEmail: "",
      notifyZaloId: "",
      notifyOn: "all",
      lastRunAt: 0,
    };
  }
  return {
    githubEnabled: row.github_enabled === 1,
    githubRepo: row.github_repo || "",
    githubToken: row.github_token || "",
    githubBranch: row.github_branch || "main",
    gdriveEnabled: row.gdrive_enabled === 1,
    gdriveFolderId: row.gdrive_folder_id || "",
    scheduleEnabled: row.schedule_enabled === 1,
    scheduleIntervalHours: row.schedule_interval_hours || 24,
    notifyEnabled: row.notify_enabled === 1,
    notifyEmail: row.notify_email || "",
    notifyZaloId: row.notify_zalo_id || "",
    notifyOn: row.notify_on === "error" ? "error" : "all",
    lastRunAt: row.last_run_at || 0,
  };
}

/** Update ONLY the schedule + notification columns (leaves git/drive untouched). */
export function saveBackupSchedule({
  scheduleEnabled = false,
  scheduleIntervalHours = 24,
  notifyEnabled = false,
  notifyEmail = "",
  notifyZaloId = "",
  notifyOn = "all",
}) {
  const d = ensureDb();
  const hours = Math.max(1, Math.min(720, Math.round(Number(scheduleIntervalHours) || 24)));
  d.prepare(
    `UPDATE backup_config SET
       schedule_enabled = ?, schedule_interval_hours = ?,
       notify_enabled = ?, notify_email = ?, notify_zalo_id = ?, notify_on = ?, updated_at = ?
     WHERE id = 1`
  ).run(
    scheduleEnabled ? 1 : 0,
    hours,
    notifyEnabled ? 1 : 0,
    String(notifyEmail || "").trim(),
    String(notifyZaloId || "").trim(),
    notifyOn === "error" ? "error" : "all",
    Math.floor(Date.now() / 1000)
  );
  return getBackupConfig();
}

/** Stamp the moment a backup run started (epoch seconds) — drives the scheduler. */
export function setBackupLastRun(tsMs = Date.now()) {
  const d = ensureDb();
  d.prepare("UPDATE backup_config SET last_run_at = ? WHERE id = 1").run(
    Math.floor((Number(tsMs) || Date.now()) / 1000)
  );
}

// ---- backup logs (CRUD history) --------------------------------------------

const MAX_BACKUP_LOGS = 200;

function mapBackupLog(row) {
  if (!row) return null;
  return {
    id: row.id,
    status: row.status || "success",
    trigger: row.trigger || "manual",
    message: row.message || "",
    githubOk: row.github_ok == null ? null : row.github_ok === 1,
    gdriveOk: row.gdrive_ok == null ? null : row.gdrive_ok === 1,
    durationMs: row.duration_ms || 0,
    notified: row.notified || "",
    note: row.note || "",
    createdAt: row.created_at || 0,
  };
}

export function insertBackupLog({
  status = "success",
  trigger = "manual",
  message = "",
  githubOk = null,
  gdriveOk = null,
  durationMs = 0,
  notified = "",
}) {
  const d = ensureDb();
  const res = d
    .prepare(
      `INSERT INTO backup_logs (status, trigger, message, github_ok, gdrive_ok, duration_ms, notified, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      String(status || "success"),
      String(trigger || "manual"),
      String(message || ""),
      githubOk == null ? null : githubOk ? 1 : 0,
      gdriveOk == null ? null : gdriveOk ? 1 : 0,
      Number(durationMs) || 0,
      String(notified || ""),
      Math.floor(Date.now() / 1000)
    );
  // Keep only the newest MAX_BACKUP_LOGS rows.
  d.prepare(
    `DELETE FROM backup_logs
     WHERE id NOT IN (SELECT id FROM backup_logs ORDER BY id DESC LIMIT ?)`
  ).run(MAX_BACKUP_LOGS);
  return mapBackupLog(d.prepare("SELECT * FROM backup_logs WHERE id = ?").get(Number(res.lastInsertRowid)));
}

export function listBackupLogs(limit = 100) {
  const d = ensureDb();
  const rows = d
    .prepare("SELECT * FROM backup_logs ORDER BY id DESC LIMIT ?")
    .all(Math.max(1, Math.min(MAX_BACKUP_LOGS, Number(limit) || 100)));
  return rows.map(mapBackupLog);
}

export function getBackupLog(id) {
  const d = ensureDb();
  return mapBackupLog(d.prepare("SELECT * FROM backup_logs WHERE id = ?").get(Number(id)));
}

export function setBackupLogNotified(id, notified) {
  const d = ensureDb();
  d.prepare("UPDATE backup_logs SET notified = ? WHERE id = ?").run(String(notified || ""), Number(id));
}

export function updateBackupLogNote(id, note) {
  const d = ensureDb();
  const res = d.prepare("UPDATE backup_logs SET note = ? WHERE id = ?").run(String(note || ""), Number(id));
  if (res.changes === 0) return null;
  return getBackupLog(id);
}

export function deleteBackupLog(id) {
  const d = ensureDb();
  return d.prepare("DELETE FROM backup_logs WHERE id = ?").run(Number(id)).changes > 0;
}

export function clearBackupLogs() {
  const d = ensureDb();
  d.prepare("DELETE FROM backup_logs").run();
  return true;
}

export function saveBackupConfig({
  githubEnabled = false,
  githubRepo = "",
  githubToken = "",
  githubBranch = "main",
  gdriveEnabled = false,
  gdriveFolderId = "",
}) {
  const d = ensureDb();
  d.prepare(
    `UPDATE backup_config SET
       github_enabled = ?, github_repo = ?, github_token = ?, github_branch = ?,
       gdrive_enabled = ?, gdrive_folder_id = ?, updated_at = ?
     WHERE id = 1`
  ).run(
    githubEnabled ? 1 : 0,
    String(githubRepo || ""),
    String(githubToken || ""),
    String(githubBranch || "main").trim() || "main",
    gdriveEnabled ? 1 : 0,
    String(gdriveFolderId || ""),
    Math.floor(Date.now() / 1000)
  );
  return getBackupConfig();
}

/** Flush the WAL into the main .db file so a file-copy backup is consistent. */
export function checkpointDb() {
  if (!db) return;
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch (err) {
    console.error("[db] checkpoint failed:", err?.message || err);
  }
}

export function closeDb() {
  if (db) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    db = null;
  }
}
