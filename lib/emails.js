// Email module backed by the Google Workspace CLI (`gws`). Reads Gmail via
// `gws gmail users messages list/get`, and "learns" the profile of important
// emails from the hearted-signals table using Groq.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { listImportantSignals } from "./db.js";
import { rawComplete } from "./ai-chat.js";

const BODY_CAP = 8000;

function resolveGwsBin() {
  if (process.env.GWS_BIN) return process.env.GWS_BIN;
  if (process.platform === "win32") {
    const p = path.join(os.homedir(), "AppData", "Roaming", "npm", "gws.exe");
    if (existsSync(p)) return p;
    return "gws.exe";
  }
  return "gws";
}
const GWS_BIN = resolveGwsBin();

/** Run a gws command (array args). Resolves parsed JSON, rejects with .gwsError on API errors. */
export function runGws(args, opts = {}) {
  return new Promise((resolve, reject) => {
    let proc;
    try {
      proc = spawn(GWS_BIN, args, { windowsHide: true, ...opts });
    } catch (err) {
      return reject(err);
    }
    let out = "";
    let errOut = "";
    proc.stdout.on("data", (d) => (out += d));
    proc.stderr.on("data", (d) => (errOut += d));
    proc.on("error", (err) => {
      if (err.code === "ENOENT") {
        reject(new Error("Không tìm thấy gws CLI. Cài @googleworkspace/cli và đảm bảo gws trên PATH."));
      } else {
        reject(err);
      }
    });
    proc.on("close", (code) => {
      let json = null;
      try {
        json = JSON.parse(out.trim() || "null");
      } catch {
        /* not JSON */
      }
      if (json && json.error) {
        const e = new Error(json.error.message || "gws error");
        e.gwsError = json.error; // { code, message, reason }
        return reject(e);
      }
      if (code !== 0 && !json) {
        return reject(new Error(errOut.trim() || `gws kết thúc với mã ${code}`));
      }
      resolve(json);
    });
  });
}

export function isAuthError(err) {
  return err?.gwsError?.code === 401 || err?.gwsError?.reason === "authError";
}

/** Send a plain-text email from the authenticated Gmail account via gws. */
export async function sendEmail(to, subject, text) {
  const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
  const encodedSubject = "=?UTF-8?B?" + b64(String(subject || "")) + "?=";
  const mime = [
    `To: ${to}`,
    `Subject: ${encodedSubject}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    b64(String(text || "")),
  ].join("\r\n");
  const raw = Buffer.from(mime, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return runGws([
    "gmail",
    "users",
    "messages",
    "send",
    "--params",
    JSON.stringify({ userId: "me" }),
    "--json",
    JSON.stringify({ raw }),
  ]);
}

// ---- Gmail parsing ---------------------------------------------------------

function decodeB64Url(data) {
  try {
    return Buffer.from(String(data || "").replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  } catch {
    return "";
  }
}

function findPart(payload, mime) {
  if (!payload) return "";
  if (payload.mimeType === mime && payload.body?.data) return decodeB64Url(payload.body.data);
  if (Array.isArray(payload.parts)) {
    for (const p of payload.parts) {
      const r = findPart(p, mime);
      if (r) return r;
    }
  }
  return "";
}

function extractBody(payload) {
  const plain = findPart(payload, "text/plain");
  if (plain) return plain.trim();
  const html = findPart(payload, "text/html");
  if (html) {
    return html
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  if (payload?.body?.data) return decodeB64Url(payload.body.data).trim();
  return "";
}

function header(headers, name) {
  const h = (headers || []).find((x) => String(x.name).toLowerCase() === name.toLowerCase());
  return h ? h.value : "";
}

function extractEmail(from) {
  const m = String(from || "").match(/<([^>]+)>/);
  if (m) return m[1].trim().toLowerCase();
  const m2 = String(from || "").match(/[\w.+-]+@[\w.-]+\.\w+/);
  return m2 ? m2[0].toLowerCase() : String(from || "").trim().toLowerCase();
}

function parseMessage(msg) {
  if (!msg) return null;
  const headers = msg.payload?.headers || [];
  const from = header(headers, "From");
  return {
    id: msg.id,
    from,
    fromEmail: extractEmail(from),
    subject: header(headers, "Subject"),
    date: header(headers, "Date"),
    snippet: msg.snippet || "",
    body: extractBody(msg.payload).slice(0, BODY_CAP),
  };
}

async function getEmail(id) {
  const res = await runGws([
    "gmail",
    "users",
    "messages",
    "get",
    "--params",
    JSON.stringify({ userId: "me", id, format: "full" }),
  ]);
  return parseMessage(res);
}

/** List recent emails with full parsed content. { emails, nextPageToken }. */
export async function listEmails({ max = 10, pageToken = null } = {}) {
  const params = { userId: "me", maxResults: Math.max(1, Math.min(50, Number(max) || 10)) };
  if (pageToken) params.pageToken = pageToken;

  const listRes = await runGws([
    "gmail",
    "users",
    "messages",
    "list",
    "--params",
    JSON.stringify(params),
  ]);

  const ids = (listRes?.messages || []).map((m) => m.id);
  const emails = (await Promise.all(ids.map((id) => getEmail(id).catch(() => null)))).filter(Boolean);
  return { emails, nextPageToken: listRes?.nextPageToken || null };
}

// ---- learn -----------------------------------------------------------------

function parseJsonLenient(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Build the "important email profile" sentence:
 *  - senders: code-extracted unique sender emails
 *  - subjectTopics / bodyTopics: summarized by the LLM
 */
export async function learnFromSignals() {
  const signals = listImportantSignals();
  if (!signals.length) {
    return { learnedText: "Chưa có email nào được đánh dấu quan trọng để học." };
  }

  const senders = [...new Set(signals.map((s) => s.senderEmail).filter(Boolean))];
  const subjects = signals.map((s) => s.subject).filter(Boolean);
  const bodies = signals
    .map((s) => String(s.body || "").replace(/\s+/g, " ").slice(0, 400))
    .filter(Boolean);

  const system =
    "Bạn là trợ lý phân tích email. Tóm tắt thành các CHỦ ĐỀ ngắn gọn bằng tiếng Việt (vài cụm từ, phân tách bằng dấu phẩy). CHỈ trả về JSON.";
  const user =
    `Tóm tắt chủ đề chung cho 2 nhóm dưới đây.\n\n` +
    `DANH SÁCH SUBJECT:\n${subjects.join("\n") || "(trống)"}\n\n` +
    `DANH SÁCH NỘI DUNG:\n${bodies.join("\n---\n") || "(trống)"}\n\n` +
    `Trả về đúng JSON: {"subjectTopics":"...","bodyTopics":"..."}`;

  let subjectTopics = "(chưa tổng hợp được)";
  let bodyTopics = "(chưa tổng hợp được)";
  const raw = await rawComplete(system, user);
  const parsed = parseJsonLenient(raw);
  if (parsed) {
    if (parsed.subjectTopics) subjectTopics = String(parsed.subjectTopics).trim();
    if (parsed.bodyTopics) bodyTopics = String(parsed.bodyTopics).trim();
  }

  const learnedText =
    `Những email quan trọng là email có người gửi nằm trong danh sách ${senders.join(", ")} ` +
    `và subject thuộc những chủ đề sau ${subjectTopics} ` +
    `và nội dung thuộc những chủ đề sau ${bodyTopics}.`;

  return { learnedText };
}
