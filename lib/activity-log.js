// Activity log for the AI debug flow. Persists to SQLite (capped 500 rows) and
// pushes each new entry to the frontend via Socket.IO.

import { insertActivityLog, getActivityLogs } from "./db.js";

let emitter = null;

/** Register a function (e.g. io.emit bound to 'activity-log') for realtime push. */
export function setEmitter(fn) {
  emitter = typeof fn === "function" ? fn : null;
}

export function addLog({ event, level = "info", summary, detail = null }) {
  let saved = null;
  try {
    saved = insertActivityLog({ event, level, summary, detail });
  } catch (err) {
    console.error("[activity-log] insert failed:", err?.message || err);
  }

  const tag =
    level === "error" ? "ERR " : level === "warn" ? "WARN" : level === "ok" ? "OK  " : "INFO";
  console.log(`[log:${tag}] ${event} — ${summary}`);

  if (saved && emitter) {
    try {
      emitter(saved);
    } catch (err) {
      console.error("[activity-log] emit failed:", err?.message || err);
    }
  }
  return saved;
}

export function getRecentLogs(limit) {
  return getActivityLogs(limit);
}
