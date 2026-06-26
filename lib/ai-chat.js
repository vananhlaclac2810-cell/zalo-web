// AI Chat via Groq. Runs AFTER auto-reply: only when no /command rule matched.
// Replies only when the message relates to the user-configured allowed topics;
// otherwise the model returns SKIP and we send nothing.

import { ThreadType } from "zca-js";
import { getAiChatConfig } from "./db.js";
import { getContentsForAi } from "./knowledge.js";
import { addLog } from "./activity-log.js";
import { normalize } from "./auto-reply.js";

const MAX_DETAIL_TEXT = 400; // truncate long text for log summaries

function isValidKey(key) {
  const k = String(key || "").trim();
  // OpenRouter keys start with sk-or-, legacy Groq keys with gsk_.
  return (k.startsWith("sk-or-") || k.startsWith("gsk_")) && k.length >= 20;
}

// AI provider: OpenRouter (free models). Groq free hit a 6000 tokens/minute
// wall that an active group overran (429 on most messages). OpenRouter free
// models give ~1000 requests/day with no tight per-minute token cap. Free
// endpoints can 429 "rate-limited upstream" momentarily, so we fail over down
// the list until one answers (gemma-4-31b is the most reliable in testing).
const LLM_URL = "https://openrouter.ai/api/v1/chat/completions";
const LLM_MODELS = [
  "google/gemma-4-31b-it:free",
  "google/gemma-4-26b-a4b-it:free",
  "qwen/qwen3-next-80b-a3b-instruct:free",
  "meta-llama/llama-3.3-70b-instruct:free",
];

// Signals that a GROUP message is actually a question / help request worth an
// AI call (diacritic-stripped, lowercased). Without this, the bot called the
// LLM on every message — including moms chatting with each other — which blew
// the OpenRouter free rate limit (429). Adapted from the Render bot's
// isQuestion, minus its broad length-based catch-all so we stay conservative.
const QUESTION_SIGNALS = [
  "tai sao", "vi sao", "the nao", "lam sao", "lam the nao", "nhu the nao",
  "bao nhieu", "bao lau", "khi nao", "o dau", "co nen", "nen khong",
  "duoc khong", "co sao", "phai lam", "lam gi", "cach nao", "co cach nao",
  "cho hoi", "cho em hoi", "cho minh hoi", "cho m hoi", "cho chi hoi",
  "tu van", "hoi chut", "hoi xiu", "hoi ti", "ai biet", "co ai biet",
  "co me nao", "me nao biet", "me nao oi", "cac me oi", "cac me cho",
  "moi nguoi oi", "giup em", "giup minh", "giup voi", "giup chi",
  "can tu van", "xin tu van", "nho tu van", "nho cac me",
  "be bi", "con bi", "tre bi", "be hay", "con hay", "be sot", "con sot",
  "be quay", "con quay", "be bieng", "con bieng", "be nha em", "con nha em",
  "may thang", "may tuoi", "duoc a", "the a", "gi a", "gi the", "khong a",
  "sao a", "nao a", "tot khong", "co tot", "an toan khong", "co can",
  "co the cho", "roi chua", "dc chua", "dc khong", "dc ko", "duoc ko",
  "co bi", "bi sao", "cach gi", "the ko", "hay ko", "phai ko",
];

/** Is this text likely a real question / help request (vs idle chatter)? */
export function isLikelyQuestion(text) {
  const t = String(text == null ? "" : text);
  if (!t.trim()) return false;
  if (t.includes("?") || t.includes("？")) return true;
  const norm = " " + normalize(t) + " ";
  return QUESTION_SIGNALS.some((s) => norm.includes(s));
}
const LLM_HEADERS_EXTRA = {
  "HTTP-Referer": "https://thieuvananh.vn",
  "X-Title": "Zalo Web Maya",
};
const SKIP_TOKEN = "SKIP";

/**
 * Call the LLM, trying each free model in turn. Free OpenRouter endpoints can
 * return 429 ("rate-limited upstream") momentarily, so on any non-OK status we
 * fall through to the next model. Returns { content, model, error }; never throws.
 */
export async function callLLM(key, messages, { temperature = 0.6, max_tokens = 512 } = {}) {
  let lastErr = "Không gọi được model nào.";
  for (const model of LLM_MODELS) {
    let res;
    try {
      res = await fetch(LLM_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${String(key).trim()}`,
          "Content-Type": "application/json",
          ...LLM_HEADERS_EXTRA,
        },
        body: JSON.stringify({ model, messages, temperature, max_tokens }),
      });
    } catch (err) {
      lastErr = `Lỗi mạng: ${err?.message || err}`;
      continue;
    }
    if (res.ok) {
      const data = await res.json().catch(() => null);
      const content = String(data?.choices?.[0]?.message?.content || "").trim();
      return { content, model, error: null };
    }
    const text = await res.text().catch(() => "");
    lastErr = `HTTP ${res.status} (${model}): ${String(text).slice(0, 160)}`;
  }
  return { content: null, model: null, error: lastErr };
}

let configCache = null;

/** Read DB config into the in-memory cache. */
export function loadConfig() {
  configCache = getAiChatConfig();
  return configCache;
}

/** Reload after the user saves the config form. */
export function refreshConfig() {
  configCache = getAiChatConfig();
  return configCache;
}

function getConfig() {
  if (!configCache) loadConfig();
  return configCache;
}

/** Ready only when all three fields have non-empty (trimmed) content. */
export function isAiChatReady() {
  const c = getConfig();
  return !!(
    c &&
    String(c.groqApiKey || "").trim() &&
    String(c.allowedTopics || "").trim() &&
    String(c.roleTone || "").trim()
  );
}

function buildSystemPrompt(c, knowledgeSection) {
  const knowledgeBlock = knowledgeSection ? `\n${knowledgeSection}\n` : "";
  const knowledgeRule = knowledgeSection
    ? "\n• Nếu có KHO TRI THỨC: ưu tiên thông tin trong tài liệu, không bịa."
    : "";
  return `${String(c.roleTone).trim()}

Các chủ đề bạn được phép trả lời (chỉ trả lời khi tin nhắn liên quan):
${String(c.allowedTopics).trim()}
${knowledgeBlock}
QUY TẮC BẮT BUỘC:
• Chỉ trả lời khi tin nhắn người dùng liên quan đến ít nhất một chủ đề ở trên.
• Nếu tin nhắn KHÔNG liên quan đến các chủ đề đó, trả lời ĐÚNG MỘT từ: ${SKIP_TOKEN} (không thêm ký tự nào khác).
• Khi trả lời: dùng tiếng Việt, ngắn gọn, đúng vai trò và giọng điệu đã mô tả.${knowledgeRule}`;
}

// The lightweight 8B model habitually tacks on a generic "nên tham khảo ý kiến
// bác sĩ / đi khám" sentence even though the system prompt forbids it. Drop any
// sentence that punts the user to a doctor/hospital/clinic — UNLESS it is tied
// to a genuine emergency sign, so real red-flag advice still gets through.
const DOCTOR_RE = /(bác\s*s[ĩỹi]|bệnh\s*viện|phòng\s*khám|cơ sở y tế|trung tâm y tế|đi\s*khám|thăm\s*khám|tham\s*khảo ý kiến|hỏi ý kiến|chuyên gia y tế|nhập viện)/i;
const DANGER_RE = /(co\s*giật|khó\s*thở|tím\s*tái|ngừng\s*thở|li\s*bì|lơ\s*mơ|sốt cao co giật)/i;

export function stripDoctorAdvice(text) {
  const raw = String(text == null ? "" : text);
  if (!DOCTOR_RE.test(raw)) return raw.trim();
  const sentences = raw.split(/(?<=[.!?…])\s+|\n+/);
  const kept = sentences.filter((s) => {
    if (!s.trim()) return false;
    if (!DOCTOR_RE.test(s)) return true; // normal sentence -> keep
    if (DANGER_RE.test(s)) return true; // doctor advice tied to an emergency -> keep
    return false; // generic "go see a doctor" -> drop
  });
  return kept.join(" ").replace(/\s{2,}/g, " ").trim();
}

/**
 * Ask Groq for a reply. Returns a detail object (never throws) so the caller
 * can log the prompt / response / error:
 *   { ready, reply, systemPrompt, rawResponse, skipped, error }
 */
export async function generateReply(userMessage) {
  const empty = { ready: false, reply: null, systemPrompt: null, rawResponse: null, skipped: false, error: null };
  if (!isAiChatReady()) return empty;

  const c = getConfig();

  // Optional knowledge-base injection.
  let knowledgeSection = "";
  if (c.useKnowledge && Array.isArray(c.knowledgeFileIds) && c.knowledgeFileIds.length) {
    try {
      knowledgeSection = getContentsForAi(c.knowledgeFileIds);
    } catch (err) {
      console.error("[ai-chat] getContentsForAi failed:", err?.message || err);
    }
  }

  const systemPrompt = buildSystemPrompt(c, knowledgeSection);

  const { content, error } = await callLLM(
    String(c.groqApiKey).trim(),
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: String(userMessage == null ? "" : userMessage) },
    ],
    { temperature: 0.6, max_tokens: 512 }
  );

  if (error) {
    return { ready: true, reply: null, systemPrompt, rawResponse: null, skipped: false, error };
  }

  const isSkip =
    !content || content.toUpperCase() === SKIP_TOKEN || content.toUpperCase().startsWith(SKIP_TOKEN);

  // Hard guarantee: strip any "go see a doctor" sentence the model slipped in.
  const cleaned = isSkip ? null : stripDoctorAdvice(content);

  return {
    ready: true,
    reply: cleaned || null, // if scrubbing emptied it, send nothing
    systemPrompt,
    rawResponse: content,
    skipped: isSkip || !cleaned,
    error: null,
  };
}

/**
 * Scope filter applied BEFORE Groq (after /command auto-reply):
 *  - allowedGroupId empty -> no group restriction (DM + all groups).
 *  - allowedGroupId = X   -> only group messages whose threadId === X.
 *  - allowedSenderIds []  -> any sender (within the chosen group, if any).
 *  - allowedSenderIds [..] -> only when message.data.uidFrom is in the list.
 */
export function shouldProcessMessage(message) {
  const c = getConfig();
  if (!c) return true;

  const allowedGroupId = String(c.allowedGroupId || "").trim();
  const allowedSenderIds = Array.isArray(c.allowedSenderIds) ? c.allowedSenderIds.map(String) : [];

  if (allowedGroupId) {
    if (message?.type !== ThreadType.Group) return false;
    if (String(message?.threadId) !== allowedGroupId) return false;
  }

  if (allowedSenderIds.length > 0) {
    const uid = String(message?.data?.uidFrom || "");
    if (!allowedSenderIds.includes(uid)) return false;
  }

  return true;
}

/**
 * Generic one-shot Groq completion using the configured API key (the one set
 * in the AI Chat tab). Used by other features (e.g. email "Học"). Throws if no
 * valid key.
 */
export async function rawComplete(systemPrompt, userPrompt) {
  const c = getConfig();
  const key = String(c?.groqApiKey || "").trim();
  if (!isValidKey(key)) {
    throw new Error("Chưa có API Key hợp lệ — cấu hình ở tab AI Chat trước.");
  }
  const { content, error } = await callLLM(
    key,
    [
      { role: "system", content: String(systemPrompt || "") },
      { role: "user", content: String(userPrompt || "") },
    ],
    { temperature: 0.4, max_tokens: 1024 }
  );
  if (error) throw new Error(error);
  return content || "";
}

function truncate(s, n = MAX_DETAIL_TEXT) {
  const str = String(s == null ? "" : s);
  return str.length > n ? str.slice(0, n) + "…" : str;
}

/**
 * Safe wrapper used by the listener. Applies the scope filter, validates the
 * Groq key, calls Groq, and logs every step to the activity log. Returns the
 * reply text to send, or null (never throws).
 */
export async function tryReply(userMessage, message) {
  try {
    // 1) scope filter (group / sender)
    if (message) {
      if (!shouldProcessMessage(message)) {
        addLog({
          event: "filter_skip",
          level: "warn",
          summary: "Không qua lọc nhóm/nick — không xử lý AI",
          detail: {
            threadId: message?.threadId,
            threadType: message?.type,
            senderId: message?.data?.uidFrom,
          },
        });
        return null;
      }
      addLog({
        event: "filter_pass",
        level: "info",
        summary: "Qua lọc nhóm/nick (chưa trả lời)",
        detail: {
          threadId: message?.threadId,
          threadType: message?.type,
          senderId: message?.data?.uidFrom,
        },
      });
    }

    // 1.5) In groups, only engage the AI on actual questions / help requests —
    // skip moms chatting with each other (saves API quota, stops butting in).
    if (message && message.type === ThreadType.Group && !isLikelyQuestion(userMessage)) {
      addLog({
        event: "filter_skip",
        level: "info",
        summary: "Không phải câu hỏi — bỏ qua, không gọi AI",
        detail: { text: truncate(userMessage, 120), threadId: message?.threadId },
      });
      return null;
    }

    // 2) readiness + key validity (no LLM call if the key is obviously wrong)
    if (!isAiChatReady()) {
      addLog({
        event: "ai_skip",
        level: "warn",
        summary: "AI Chat chưa sẵn sàng (thiếu key/chủ đề/vai trò) — KHÔNG gửi trả lời",
      });
      return null;
    }
    const c = getConfig();
    if (!isValidKey(c.groqApiKey)) {
      addLog({
        event: "ai_skip",
        level: "error",
        summary: "KHÔNG gửi trả lời — API key sai (cần sk-or-... của OpenRouter)",
        detail: { keyPreview: String(c.groqApiKey).slice(0, 8) },
      });
      return null;
    }

    // 3) call the LLM (OpenRouter free model with failover)
    addLog({ event: "ai_start", level: "info", summary: "Bắt đầu gọi AI (OpenRouter)" });
    const result = await generateReply(userMessage);

    if (result.systemPrompt) {
      addLog({
        event: "ai_prompt",
        level: "info",
        summary: "Prompt gửi LLM" + (c.useKnowledge ? " (có KHO TRI THỨC)" : ""),
        detail: { systemPrompt: result.systemPrompt, userMessage: String(userMessage || "") },
      });
    }

    if (result.error) {
      addLog({ event: "ai_error", level: "error", summary: result.error });
      return null;
    }

    if (result.skipped || !result.reply) {
      addLog({
        event: "ai_skip",
        level: "warn",
        summary: "LLM trả SKIP (tin lạc chủ đề) — không gửi",
        detail: { rawResponse: truncate(result.rawResponse) },
      });
      return null;
    }

    addLog({
      event: "ai_response",
      level: "ok",
      summary: "LLM đã trả lời: " + truncate(result.reply, 120),
      detail: { reply: result.reply },
    });
    return result.reply;
  } catch (err) {
    addLog({ event: "ai_error", level: "error", summary: "Groq lỗi: " + (err?.message || err) });
    console.error("[ai-chat] Groq lỗi:", err?.message || err);
    return null;
  }
}
