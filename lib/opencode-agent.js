// Loky Food — OpenCode-driven chat agent ("brain" = opencode + Gemini).
//
// Instead of a hand-rolled LLM tool-loop, this drives a persistent `opencode
// serve` instance over its HTTP API:
//   1. spawn `opencode serve` once (no config file — that hangs in this TLS env;
//      Gemini key passed via env, model picked per-request),
//   2. create ONE session, allow the bash tool (PATCH permission via API, not a
//      config file), and PRIME it with Soul + task + the command list,
//   3. for each Zalo command from an allowed commander, POST the message; the
//      agent reads/writes the menu and SENDS its reply by running our workspace
//      scripts (reply.mjs / menu.mjs) which call back into this server's
//      token-protected internal endpoints.
//
// Auth/scope is handled by menu-agent.js (group + commanders); this module is
// only the engine. It never imports zalo-service (no cycle): replies go out via
// the internal endpoint which uses the Zalo client.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addLog } from "./activity-log.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const WORKSPACE_DIR = path.join(__dirname, "..", "agent-workspace");

// Shared secret the workspace scripts must present to the internal endpoints.
// Generated once per process; passed to opencode serve via env.
export const INTERNAL_TOKEN = crypto.randomBytes(24).toString("hex");

const DOW = ["Chủ nhật", "Thứ 2", "Thứ 3", "Thứ 4", "Thứ 5", "Thứ 6", "Thứ 7"];
const SERVE_READY_MS = 40000;
const PROMPT_TIMEOUT_MS = 150000;

let hostPort = Number(process.env.PORT) || 3789; // this server's port (for callbacks)
let serveProc = null;
let baseUrl = null;
let readyPromise = null;
let sessionId = null;
let primedSig = null; // signature of the priming context; reset session when it changes
let serveSig = null; // signature of the serve env (key/model); restart serve when it changes
let priming = false; // true while sending the setup turn — replies are dropped then
let queue = Promise.resolve(); // serialize prompts (one at a time per session)

export function setHostPort(port) {
  hostPort = Number(port) || hostPort;
}

/** True while priming a session — the internal reply endpoint drops sends then
 *  so a setup-turn "OK" never leaks to the group. */
export function isPriming() {
  return priming;
}

export function verifyInternalToken(req) {
  return String(req.headers["x-agent-token"] || "") === INTERNAL_TOKEN;
}

function todayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function weekdayVi(ymd) {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(ymd) ? new Date(ymd + "T00:00:00") : new Date();
  return DOW[d.getDay()];
}
function splitModel(model) {
  const s = String(model || "google/gemini-2.5-flash");
  const i = s.indexOf("/");
  return i < 0 ? { providerID: "google", modelID: s } : { providerID: s.slice(0, i), modelID: s.slice(i + 1) };
}

// ---- serve lifecycle -------------------------------------------------------

function serveEnv(cfg) {
  const key = String(cfg.apiKey || "").trim();
  return {
    ...process.env,
    GEMINI_API_KEY: key,
    GOOGLE_GENERATIVE_AI_API_KEY: key,
    AGENT_TOKEN: INTERNAL_TOKEN,
    AGENT_PORT: String(hostPort),
  };
}

function killServe() {
  if (serveProc) {
    try {
      serveProc.kill();
    } catch {
      /* ignore */
    }
  }
  serveProc = null;
  baseUrl = null;
  readyPromise = null;
  sessionId = null;
  primedSig = null;
  priming = false;
}

function ensureServe(cfg) {
  const sig = `${cfg.apiKey}|${cfg.model}`;
  if (serveSig && serveSig !== sig) killServe(); // key/model changed → fresh serve
  serveSig = sig;

  if (baseUrl && serveProc) return readyPromise;
  if (readyPromise) return readyPromise;

  readyPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("opencode serve không khởi động kịp")), SERVE_READY_MS);
    let proc;
    try {
      proc = spawn("opencode", ["serve", "--port", "0", "--hostname", "127.0.0.1"], {
        cwd: WORKSPACE_DIR,
        env: serveEnv(cfg),
        shell: true,
        windowsHide: true,
      });
    } catch (err) {
      clearTimeout(timer);
      return reject(err);
    }
    serveProc = proc;
    const onData = (d) => {
      const m = d.toString().match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m && !baseUrl) {
        baseUrl = `http://127.0.0.1:${m[1]}`;
        clearTimeout(timer);
        addLog({ event: "agent_serve", level: "ok", summary: "opencode serve sẵn sàng: " + baseUrl });
        resolve(baseUrl);
      }
    };
    proc.stdout.on("data", onData);
    proc.stderr.on("data", onData);
    proc.on("exit", (code) => {
      addLog({ event: "agent_serve", level: "warn", summary: `opencode serve thoát (code ${code})` });
      if (serveProc === proc) {
        serveProc = null;
        baseUrl = null;
        readyPromise = null;
        sessionId = null;
        primedSig = null;
      }
    });
  });
  return readyPromise;
}

async function api(method, pathname, body, timeoutMs = 60000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(baseUrl + pathname, {
      method,
      signal: ac.signal,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-json */
    }
    if (!res.ok) throw new Error(`opencode ${method} ${pathname} -> ${res.status}: ${text.slice(0, 200)}`);
    return json;
  } finally {
    clearTimeout(t);
  }
}

// ---- session priming -------------------------------------------------------

function primingSig(cfg) {
  return crypto.createHash("sha1").update(`${cfg.soul}||${cfg.topics}||${cfg.model}`).digest("hex");
}

function buildPriming(cfg) {
  const today = todayStr();
  const soul = String(cfg.soul || "").trim() || "Trợ lý kiêm chuyên gia dinh dưỡng cho bữa ăn gia đình: thân thiện, gọn gàng, thực tế.";
  return `THIẾT LẬP HỆ THỐNG (KHÔNG phải tin của người dùng) — hãy GHI NHỚ kỹ, và với riêng tin thiết lập này thì KHÔNG chạy bất kỳ lệnh nào. Các tin sau mới là yêu cầu thật.

VAI TRÒ (Soul):
${soul}

Bạn là AGENT TƯ VẤN & quản lý thực đơn gia đình (Loky Food), nhận lệnh qua nhóm chat Zalo. Bạn có thể đọc/ghi dữ liệu thực đơn THẬT và gửi tin trả lời bằng các LỆNH shell dưới đây (dùng công cụ bash).

BỐI CẢNH:
- Hôm nay: ${weekdayVi(today)}, ${today} (yyyy-mm-dd). Tự quy đổi "mai", "thứ 7 này"…
- Bữa: "Sáng" | "Trưa" | "Chiều". Tag món: #man #rau #trangmieng #embe #ba. Bữa Trưa/Chiều cân đối nên đủ #man + #rau + #trangmieng.

CHỦ ĐỀ ĐƯỢC PHÉP (ngoài các chủ đề này thì BỎ QUA, không trả lời):
${String(cfg.topics || "").trim()}

LỆNH ĐỌC/GHI THỰC ĐƠN — chạy "node menu.mjs <op> ...", kết quả in ra JSON:
- node menu.mjs today
- node menu.mjs day [yyyy-mm-dd]
- node menu.mjs week [yyyy-mm-dd]
- node menu.mjs search "<tên hoặc #tag>"
- node menu.mjs suggest <yyyy-mm-dd> <Bữa>        (gợi ý cân đối, tránh trùng 14 ngày; CHƯA lưu)
- node menu.mjs recent [days]
- node menu.mjs top
- node menu.mjs save <yyyy-mm-dd> <Bữa> <id,id,...> ["ghi chú"]   (lên/ghi đè bữa)
- node menu.mjs create "<tên món>" ["#tag #tag"] ["cách làm"]     (thêm món, trả id)
- node menu.mjs delete <yyyy-mm-dd> <Bữa>

‼️ CÁCH TRẢ LỜI — CỰC KỲ QUAN TRỌNG:
- Bạn KHÔNG có khả năng nói chuyện trực tiếp với người dùng. Văn bản bạn viết ra màn hình KHÔNG AI ĐỌC ĐƯỢC.
- Cách DUY NHẤT để người dùng nhận được câu trả lời là CHẠY LỆNH (công cụ bash):  node reply.mjs "<nội dung trả lời>"
- Vì vậy: với MỌI yêu cầu hợp chủ đề, bạn BẮT BUỘC phải kết thúc bằng việc chạy  node reply.mjs "..."  — nếu không, người dùng nhận được con số 0.

QUY TRÌNH mỗi tin người dùng:
1. Nếu lạc chủ đề → KHÔNG chạy lệnh nào, kết thúc im lặng.
2. Đọc dữ liệu cần thiết bằng  node menu.mjs ...  (đừng bịa id/nội dung).
3. GỢI Ý ≠ LƯU: chỉ save/delete khi người dùng ĐỒNG Ý rõ; nếu mơ hồ thì hỏi lại (bằng reply.mjs).
4. Gửi câu trả lời tiếng Việt NGẮN GỌN bằng  node reply.mjs "..."  (xác nhận ngày/bữa/món; bữa chính thiếu nhóm thì nhắc nhẹ).
5. SAU KHI đã chạy reply.mjs xong → DỪNG LẠI NGAY, không chạy thêm lệnh, không làm gì nữa, kết thúc lượt.`;
}

async function ensureSession(cfg) {
  await ensureServe(cfg);
  const sig = primingSig(cfg);
  if (sessionId && primedSig === sig) return sessionId;

  // (re)create a fresh session when soul/topics/model changed
  const session = await api("POST", "/session", { title: "Loky Food Agent" });
  sessionId = session?.id;
  if (!sessionId) throw new Error("không tạo được session opencode");

  // allow tools without a config file (PermissionRuleset = array of rules)
  await api("PATCH", `/session/${sessionId}`, {
    permission: [
      { permission: "bash", pattern: "*", action: "allow" },
      { permission: "edit", pattern: "*", action: "allow" },
      { permission: "webfetch", pattern: "*", action: "allow" },
    ],
  }).catch((err) => addLog({ event: "agent_serve", level: "warn", summary: "PATCH permission lỗi: " + err.message }));

  // Prime as its own turn (this reliably makes the model act on later messages).
  // Any reply the model emits now is dropped by the internal endpoint (isPriming).
  priming = true;
  try {
    await api(
      "POST",
      `/session/${sessionId}/message`,
      { model: splitModel(cfg.model), parts: [{ type: "text", text: buildPriming(cfg) }] },
      PROMPT_TIMEOUT_MS
    );
  } finally {
    priming = false;
  }
  primedSig = sig;
  addLog({ event: "agent_serve", level: "ok", summary: "Đã tạo + nạp Soul/nhiệm vụ cho session: " + sessionId });
  return sessionId;
}

// ---- public API ------------------------------------------------------------

/** Reset everything (call after config save so new key/soul take effect). */
export function reset() {
  killServe();
  serveSig = null;
}

/**
 * Handle one in-scope command message. Pumps the user's text into the opencode
 * session; the agent itself replies to the group via reply.mjs. Returns true
 * (the message is "owned" by the agent). Never throws.
 */
export async function handleMessage(n, cfg) {
  // serialize: opencode session processes one prompt at a time
  queue = queue.then(() => runOne(n, cfg)).catch(() => {});
  return queue.then(() => true);
}

async function runOne(n, cfg) {
  try {
    addLog({
      event: "agent_start",
      level: "info",
      summary: `Agent (opencode) nhận lệnh: "${String(n.content).slice(0, 120)}"`,
      detail: { threadId: n.threadId, senderId: n.senderId },
    });
    await ensureSession(cfg);
    const who = n.senderName ? String(n.senderName) : "Người dùng";
    const wrapper =
      `TIN NHẮN NGƯỜI DÙNG — từ ${who}: "${String(n.content || "")}"\n\n` +
      `→ Xử lý theo QUY TRÌNH: đọc dữ liệu bằng "node menu.mjs ...", rồi GỬI trả lời bằng "node reply.mjs \\"...\\"", xong thì DỪNG. ` +
      `Chỉ reply.mjs mới đến được người dùng. Lạc chủ đề → bỏ qua, không chạy gì.`;
    await api(
      "POST",
      `/session/${sessionId}/message`,
      { model: splitModel(cfg.model), parts: [{ type: "text", text: wrapper }] },
      PROMPT_TIMEOUT_MS
    );
    addLog({ event: "agent_reply", level: "ok", summary: "Agent (opencode) đã xử lý xong tin." });
  } catch (err) {
    // Do NOT push a fallback "error" message to the group: the agent usually
    // already sent its real reply via reply.mjs before any late abort, and a
    // second apology would just be noise. Log only.
    addLog({ event: "agent_error", level: "error", summary: "Agent (opencode) lỗi: " + (err?.message || err) });
  }
}
