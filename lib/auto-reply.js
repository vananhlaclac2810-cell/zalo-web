// Auto-reply matching: Vietnamese normalization + rule selection.

import { listAutoReplyRules } from "./db.js";

/**
 * Lowercase + strip Vietnamese diacritics.
 * NFD decompose -> remove combining marks (U+0300–U+036F) -> lowercase -> đ→d.
 */
export function normalize(text) {
  return String(text == null ? "" : text)
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[đĐ]/g, "d")
    .trim();
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Word-aware containment for a single keyword.
 *  - multi-word phrase ("ho dom") -> plain substring is specific enough.
 *  - single token ("ho") -> require a word boundary so it doesn't match inside
 *    another word (e.g. "ho" must NOT fire on "kho", "cho", "nho").
 */
function containsKeyword(haystack, kw) {
  if (kw.includes(" ")) return haystack.includes(kw);
  return new RegExp("(^|[^a-z0-9])" + escapeRegExp(kw) + "([^a-z0-9]|$)").test(haystack);
}

/**
 * Does one rule match the incoming message text?
 * The `command` field may list SEVERAL trigger phrases separated by commas —
 * the rule fires if ANY of them matches. A leading "/" (slash-command
 * convention) is ignored, so natural keywords work without customers typing it.
 *  - normalize on  : both sides lowercased + de-diacritic'd before comparing.
 *  - matchAnywhere : message CONTAINS a keyword (word-boundary aware).
 *  - else (exact)  : message EQUALS a keyword.
 */
export function ruleMatches(rule, messageText) {
  if (!rule || !rule.command) return false;
  const useNorm = rule.normalize;
  const norm = (s) =>
    (useNorm ? normalize(s) : String(s == null ? "" : s).trim()).replace(/^\/+/, "").trim();

  const msg = norm(messageText);
  if (!msg) return false;

  const keywords = String(rule.command)
    .split(",")
    .map((k) => norm(k))
    .filter(Boolean);
  if (!keywords.length) return false;

  return keywords.some((kw) =>
    rule.matchAnywhere ? containsKeyword(msg, kw) : msg === kw
  );
}

/**
 * Find the best auto-reply for a message. When several rules match, the one
 * with the longest command (most specific) wins. Returns the matched rule or
 * null. Pass a rules array to avoid re-reading the DB, otherwise it loads them.
 */
export function findAutoReply(messageText, rules = null) {
  const all = rules || listAutoReplyRules();
  let best = null;
  for (const rule of all) {
    if (!ruleMatches(rule, messageText)) continue;
    if (!best || (rule.command || "").length > (best.command || "").length) {
      best = rule;
    }
  }
  return best;
}
