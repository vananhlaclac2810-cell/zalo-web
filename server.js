// Zalo Web Chat — Express + Socket.IO + node:sqlite + zca-js.

// Silence only the node:sqlite "experimental" warning (kept tidy; everything
// else still warns normally). Must run before importing lib/db.js.
const __origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const msg = typeof warning === "string" ? warning : warning?.message;
  if (msg && msg.includes("SQLite")) return;
  return __origEmitWarning(warning, ...args);
};

import express from "express";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server as SocketIOServer } from "socket.io";
import multer from "multer";
import session from "express-session";
import crypto from "node:crypto";

import {
  initDb,
  listAutoReplyRules,
  createAutoReplyRule,
  updateAutoReplyRule,
  deleteAutoReplyRule,
  getAiChatConfig,
  saveAiChatConfig,
  clearActivityLogs,
  listImportantSignals,
  addImportantSignal,
  removeImportantSignal,
  getEmailConfig,
  saveEmailConfig,
  getOtpConfig,
  saveOtpConfig,
  getBackupConfig,
  saveBackupConfig,
  saveBackupSchedule,
  listBackupLogs,
  updateBackupLogNote,
  deleteBackupLog,
  clearBackupLogs,
} from "./lib/db.js";
import * as aiChat from "./lib/ai-chat.js";
import * as menuAgent from "./lib/menu-agent.js";
import * as opencodeAgent from "./lib/opencode-agent.js";
import { getMenuAgentConfig, agentMenuOp } from "./lib/menu-db.js";
import * as knowledge from "./lib/knowledge.js";
import * as tunnel from "./lib/tunnel.js";
import * as emailService from "./lib/emails.js";
import * as backup from "./lib/backup.js";
import { setEmitter, getRecentLogs } from "./lib/activity-log.js";
import { seedDefaultUser, verifyLogin, changePassword } from "./lib/auth.js";
import { registerPublicMenuRoutes, registerMenuRoutes } from "./lib/menu-routes.js";
import { ThreadType } from "zca-js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

const sessionMiddleware = session({
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex"),
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", maxAge: 7 * 24 * 60 * 60 * 1000 },
});
import {
  setIo,
  getBootstrap,
  getPublicState,
  startQRLogin,
  tryLoginWithSavedCredentials,
  getMessagesForThread,
  sendChatMessage,
  refreshThreads,
  isLoggedIn,
  listGroups,
  listGroupMembers,
  lookupUidByPhone,
  resolveZaloRecipient,
} from "./lib/zalo-service.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const PREFERRED_PORT = Number(process.env.PORT) || 3789;
const BIND_HOST = "0.0.0.0"; // accept localhost + Tailscale + LAN (login-gated)
const DISPLAY_HOST = "127.0.0.1";

// Never let a stray rejection/exception kill the process.
process.on("unhandledRejection", (err) => console.error("[server] unhandledRejection:", err));
process.on("uncaughtException", (err) => console.error("[server] uncaughtException:", err));

initDb();
aiChat.loadConfig();
seedDefaultUser();

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(sessionMiddleware);
app.use(express.static(PUBLIC_DIR));

const httpServer = http.createServer(app);
const io = new SocketIOServer(httpServer, { cors: { origin: "*" } });
io.engine.use(sessionMiddleware);
setIo(io);
setEmitter((log) => io.emit("activity-log", log));

tunnel.setEmitter((s) => io.emit("tunnel-state", s));
tunnel.setSender((zaloId, text) =>
  sendChatMessage({ threadId: String(zaloId), text, threadType: ThreadType.User })
);
tunnel.loadConfig();

// Loky Food chat agent: load its config and give it a way to reply on Zalo
// (injected so menu-agent.js never imports zalo-service.js — avoids a cycle).
menuAgent.loadConfig();
menuAgent.setSender((threadId, text, threadType) =>
  sendChatMessage({ threadId: String(threadId), text, threadType })
);

backup.setEmitter((evt) => {
  if (evt.type === "progress") io.emit("backup-progress", evt);
  else io.emit("backup-done", evt);
});

// Deliver backup notifications via email (gws) and/or Zalo (zca-js). Each channel
// is independent — a failure in one never blocks the other or the backup itself.
backup.setNotifier(async ({ email, zaloId, subject, text }) => {
  const done = [];
  const tasks = [];
  if (email) {
    tasks.push(
      emailService
        .sendEmail(email, subject, text)
        .then(() => done.push("email"))
        .catch((err) => console.error("[backup] email notify:", err?.message || err))
    );
  }
  if (zaloId) {
    tasks.push(
      (async () => {
        if (!isLoggedIn()) throw new Error("Zalo chưa đăng nhập");
        const recipient = await resolveZaloRecipient(zaloId);
        if (!recipient) throw new Error("Không resolve được nick/SĐT Zalo nhận thông báo");
        await sendChatMessage({ threadId: recipient, text, threadType: ThreadType.User });
        done.push("zalo");
      })().catch((err) => console.error("[backup] zalo notify:", err?.message || err))
    );
  }
  await Promise.allSettled(tasks);
  return done;
});

// Arm the periodic-backup timer from the persisted schedule (no-op if disabled).
backup.initScheduler();

// ---- Tailscale VPN gate ----------------------------------------------------

const vpnTokens = new Map(); // token -> expiresAt (ms)

function normIp(a) {
  a = String(a || "");
  return a.startsWith("::ffff:") ? a.slice(7) : a;
}
/** Tailscale assigns CGNAT range 100.64.0.0/10 (100.64.x – 100.127.x). */
function isTailscaleIp(a) {
  const parts = normIp(a).split(".");
  if (parts.length !== 4) return false;
  const o1 = Number(parts[0]);
  const o2 = Number(parts[1]);
  return o1 === 100 && o2 >= 64 && o2 <= 127;
}
/** True only when the connection arrived on / from a Tailscale IP. */
function isTailscaleRequest(req) {
  return isTailscaleIp(req.socket?.localAddress) || isTailscaleIp(req.socket?.remoteAddress);
}
function issueVpnToken() {
  const token = crypto.randomBytes(24).toString("hex");
  vpnTokens.set(token, Date.now() + 5 * 60 * 1000);
  return token;
}
function isValidVpnToken(token) {
  const exp = vpnTokens.get(token);
  if (!exp) return false;
  if (Date.now() > exp) {
    vpnTokens.delete(token);
    return false;
  }
  return true;
}

// ---- AUTH (public) ---------------------------------------------------------

app.get("/login", (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

// Issues a 5-minute token, but ONLY when reached via the Tailscale network.
app.get("/vpn-check", (req, res) => {
  if (!isTailscaleRequest(req)) {
    return res
      .status(403)
      .json({ ok: false, error: "Chỉ truy cập được /vpn-check qua mạng Tailscale (IP 100.x)." });
  }
  res.json({ ok: true, token: issueVpnToken(), expiresIn: 300 });
});

function otpMethods(cfg) {
  return { zalo: !!cfg.otpZaloId, email: !!cfg.otpEmail };
}

app.post("/api/auth/login", (req, res) => {
  const { username, password, vpnToken } = req.body || {};

  const otp = getOtpConfig();
  // Tailscale gate: when enabled, a valid VPN token (issued only over Tailscale) is required.
  if (otp.tailscaleOnly && !isValidVpnToken(vpnToken)) {
    return res.status(403).json({
      ok: false,
      vpnRequired: true,
      error: "Chỉ đăng nhập được khi truy cập qua mạng Tailscale (token VPN không hợp lệ hoặc hết hạn).",
    });
  }

  const user = verifyLogin(String(username || ""), String(password || ""));
  if (!user) return res.status(401).json({ ok: false, error: "Sai tên đăng nhập hoặc mật khẩu" });

  const methods = otpMethods(otp);
  // Require a 2nd factor only when OTP is on AND at least one channel is set.
  if (otp.otpEnabled && (methods.zalo || methods.email)) {
    req.session.pendingUser = { id: user.id, username: user.username };
    delete req.session.user;
    delete req.session.otp;
    return res.json({ ok: true, otpRequired: true, methods });
  }

  req.session.user = { id: user.id, username: user.username };
  delete req.session.pendingUser;
  res.json({ ok: true, username: user.username });
});

app.post("/api/auth/otp/send", async (req, res) => {
  try {
    if (!req.session?.pendingUser) return res.status(401).json({ ok: false, error: "Chưa đăng nhập mật khẩu" });
    const method = req.body?.method === "email" ? "email" : "zalo";
    const cfg = getOtpConfig();

    const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    const text = `Mã OTP đăng nhập Zalo Web của bạn là: ${code} (hết hạn sau 5 phút).`;

    if (method === "zalo") {
      if (!cfg.otpZaloId) return res.status(400).json({ ok: false, error: "Chưa cấu hình nick Zalo nhận OTP" });
      // Accept a UID or a phone number (auto-resolve phone -> UID).
      const recipient = await resolveZaloRecipient(cfg.otpZaloId);
      if (!recipient) {
        return res.status(400).json({
          ok: false,
          error: "Không tìm được tài khoản Zalo từ số/UID đã cấu hình (số phải là bạn bè & cho phép tìm qua SĐT).",
        });
      }
      await sendChatMessage({ threadId: recipient, text, threadType: ThreadType.User });
    } else {
      if (!cfg.otpEmail) return res.status(400).json({ ok: false, error: "Chưa cấu hình email nhận OTP" });
      await emailService.sendEmail(cfg.otpEmail, "Ma OTP dang nhap Zalo Web", text);
    }

    // Only remember the code once it was actually delivered.
    req.session.otp = { code, expiresAt: Date.now() + 5 * 60 * 1000, method };
    res.json({ ok: true, method });
  } catch (err) {
    const hint = emailService.isAuthError(err) ? " (gws chưa đăng nhập — chạy gws auth login)" : "";
    res.status(400).json({ ok: false, error: (err?.message || String(err)) + hint });
  }
});

app.post("/api/auth/otp/verify", (req, res) => {
  if (!req.session?.pendingUser) return res.status(401).json({ ok: false, error: "Chưa đăng nhập mật khẩu" });
  const otp = req.session.otp;
  if (!otp) return res.status(400).json({ ok: false, error: "Chưa gửi mã OTP" });
  if (Date.now() > otp.expiresAt) return res.status(400).json({ ok: false, error: "Mã OTP đã hết hạn" });
  if (String(req.body?.code || "").trim() !== otp.code) {
    return res.status(400).json({ ok: false, error: "Mã OTP không đúng" });
  }
  req.session.user = req.session.pendingUser;
  delete req.session.pendingUser;
  delete req.session.otp;
  res.json({ ok: true, username: req.session.user.username });
});

app.get("/api/auth/me", (req, res) => {
  if (req.session?.user) {
    return res.json({ authenticated: true, username: req.session.user.username });
  }
  if (req.session?.pendingUser) {
    return res.json({ authenticated: false, otpPending: true, methods: otpMethods(getOtpConfig()) });
  }
  res.json({ authenticated: false });
});

app.post("/api/auth/logout", (req, res) => {
  if (req.session) {
    req.session.destroy(() => res.json({ ok: true }));
  } else {
    res.json({ ok: true });
  }
});

// ---- Loky Food: PUBLIC cook view (no login) — must precede the auth gate ---
// The cook page (public/menu-view.html) is served by express.static above; these
// read-only endpoints + the /menu-today shortcut sit in front of the gate so the
// person cooking can open the menu without an account.
registerPublicMenuRoutes(app);

// ---- Loky Food AGENT internal endpoints (opencode workspace scripts) --------
// Called ONLY by agent-workspace/reply.mjs & menu.mjs, which the opencode agent
// runs. Protected by a per-process random token (in the opencode serve env) +
// loopback-only. Mounted before the gate so the scripts need no login.
function agentInternalGuard(req, res) {
  const ip = normIp(req.socket?.remoteAddress);
  const loopback = ip === "127.0.0.1" || ip === "::1";
  if (!loopback || !opencodeAgent.verifyInternalToken(req)) {
    res.status(403).json({ ok: false, error: "forbidden" });
    return false;
  }
  return true;
}

app.post("/api/internal/agent-reply", async (req, res) => {
  if (!agentInternalGuard(req, res)) return;
  const text = String(req.body?.text || "").trim();
  if (!text) return res.status(400).json({ ok: false, error: "Thiếu nội dung" });
  // Drop anything the model emits during the setup/priming turn (e.g. "OK").
  if (opencodeAgent.isPriming()) return res.json({ ok: true, dropped: true });
  const cfg = getMenuAgentConfig();
  if (!cfg.groupId) return res.status(400).json({ ok: false, error: "Chưa cấu hình nhóm" });
  try {
    await sendChatMessage({ threadId: String(cfg.groupId), text, threadType: ThreadType.Group });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

app.post("/api/internal/agent-menu", (req, res) => {
  if (!agentInternalGuard(req, res)) return;
  try {
    res.json(agentMenuOp(req.body?.op, req.body?.args || []));
  } catch (err) {
    res.status(400).json({ error: err?.message || String(err) });
  }
});

// ---- AUTH GATE — everything below requires a valid session -----------------

app.use((req, res, next) => {
  if (req.session?.user) return next();
  if (req.path.startsWith("/api/")) return res.status(401).json({ error: "Chưa đăng nhập" });
  return res.redirect("/login");
});

app.post("/api/auth/change-password", (req, res) => {
  const { currentPassword, newPassword, confirmPassword } = req.body || {};
  if (!newPassword || newPassword !== confirmPassword) {
    return res.status(400).json({ ok: false, error: "Mật khẩu mới và xác nhận không khớp" });
  }
  const result = changePassword(req.session.user.id, currentPassword, newPassword);
  if (!result.ok) return res.status(400).json({ ok: false, error: result.error });
  res.json({ ok: true });
});

app.get("/api/auth/otp-config", (req, res) => {
  res.json(getOtpConfig());
});

app.put("/api/auth/otp-config", (req, res) => {
  try {
    const config = saveOtpConfig({
      otpEnabled: req.body?.otpEnabled === true,
      otpZaloId: String(req.body?.otpZaloId || "").trim(),
      otpEmail: String(req.body?.otpEmail || "").trim(),
      tailscaleOnly: req.body?.tailscaleOnly === true,
    });
    res.json({ ok: true, config });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

// ---- REST API (protected) --------------------------------------------------

// Loky Food — menu-management CRUD (dishes / menus / feedback / confirm / stats).
// Behind the gate above, so every handler can trust req.session.user.
registerMenuRoutes(app);

app.get("/api/bootstrap", (req, res) => {
  res.json(getBootstrap());
});

app.post("/api/login/start", (req, res) => {
  try {
    const state = startQRLogin();
    res.json(state);
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err), state: getPublicState() });
  }
});

app.get("/api/messages/:threadId", async (req, res) => {
  try {
    const data = await getMessagesForThread(req.params.threadId);
    res.json(data);
  } catch (err) {
    console.error("[server] /api/messages error:", err?.message || err);
    res.status(500).json({ error: err?.message || String(err), messages: [] });
  }
});

app.post("/api/send", async (req, res) => {
  try {
    const { threadId, text, threadType } = req.body || {};
    const message = await sendChatMessage({ threadId, text, threadType });
    res.json({ ok: true, message });
  } catch (err) {
    console.error("[server] /api/send error:", err?.message || err);
    res.status(400).json({ ok: false, error: err?.message || String(err) });
  }
});

app.post("/api/threads/refresh", async (req, res) => {
  try {
    const threads = await refreshThreads();
    res.json({ ok: true, threads });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

// ---- auto-reply rules CRUD -------------------------------------------------

function sanitizeRule(body) {
  let command = String(body?.command || "").trim();
  if (command && !command.startsWith("/")) command = "/" + command;
  // collapse the bare-slash / multi-slash case to nothing
  const bare = command.replace(/^\/+/, "").trim();
  const replyText = String(body?.replyText || "").trim();
  return {
    command: bare ? "/" + bare : "",
    matchAnywhere: body?.matchAnywhere !== false, // default true
    normalize: body?.normalize !== false, // default true
    replyText,
  };
}

app.get("/api/auto-reply", (req, res) => {
  try {
    res.json({ rules: listAutoReplyRules() });
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err), rules: [] });
  }
});

app.post("/api/auto-reply", (req, res) => {
  try {
    const rule = sanitizeRule(req.body);
    if (!rule.command) return res.status(400).json({ ok: false, error: "Thiếu lệnh (vd: /menu)." });
    if (!rule.replyText) return res.status(400).json({ ok: false, error: "Thiếu nội dung trả lời." });
    const created = createAutoReplyRule(rule);
    res.json({ ok: true, rule: created });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

app.put("/api/auto-reply/:id", (req, res) => {
  try {
    const rule = sanitizeRule(req.body);
    if (!rule.command) return res.status(400).json({ ok: false, error: "Thiếu lệnh (vd: /menu)." });
    if (!rule.replyText) return res.status(400).json({ ok: false, error: "Thiếu nội dung trả lời." });
    const updated = updateAutoReplyRule(req.params.id, rule);
    if (!updated) return res.status(404).json({ ok: false, error: "Không tìm thấy quy tắc." });
    res.json({ ok: true, rule: updated });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

app.delete("/api/auto-reply/:id", (req, res) => {
  try {
    const ok = deleteAutoReplyRule(req.params.id);
    res.json({ ok });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

// ---- AI chat config --------------------------------------------------------

app.get("/api/ai-chat", (req, res) => {
  try {
    res.json({ config: getAiChatConfig(), ready: aiChat.isAiChatReady() });
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

app.post("/api/ai-chat", async (req, res) => {
  try {
    const groqApiKey = String(req.body?.groqApiKey || "").trim();
    const allowedTopics = String(req.body?.allowedTopics || "").trim();
    const roleTone = String(req.body?.roleTone || "").trim();

    if (!groqApiKey) return res.status(400).json({ ok: false, error: "Groq API Key là bắt buộc" });
    if (!allowedTopics)
      return res.status(400).json({ ok: false, error: "Các chủ đề cho phép trả lời không được để trống" });
    if (!roleTone)
      return res.status(400).json({ ok: false, error: "Vai trò và giọng điệu không được để trống" });

    const allowedGroupId = String(req.body?.allowedGroupId || "").trim();
    const allowedSenderIds = Array.isArray(req.body?.allowedSenderIds)
      ? req.body.allowedSenderIds.map(String).filter(Boolean)
      : [];

    const useKnowledge = req.body?.useKnowledge === true;
    const knowledgeFileIds = Array.isArray(req.body?.knowledgeFileIds)
      ? req.body.knowledgeFileIds.map(Number).filter((n) => !Number.isNaN(n))
      : [];
    if (useKnowledge && knowledgeFileIds.length === 0) {
      return res
        .status(400)
        .json({ ok: false, error: "Đã bật dùng tri thức nhưng chưa chọn file nào" });
    }

    saveAiChatConfig({
      groqApiKey,
      allowedTopics,
      roleTone,
      allowedGroupId,
      allowedSenderIds,
      useKnowledge,
      knowledgeFileIds,
    });
    await aiChat.refreshConfig();

    res.json({ ok: true, config: getAiChatConfig(), ready: aiChat.isAiChatReady() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

// ---- Zalo groups & members (for AI Chat scope filter) ----------------------

app.get("/api/zalo/groups", async (req, res) => {
  try {
    if (!isLoggedIn()) return res.status(401).json({ error: "Chưa đăng nhập Zalo", groups: [] });
    const groups = await listGroups();
    res.json({ groups });
  } catch (err) {
    console.error("[server] /api/zalo/groups error:", err?.message || err);
    res.status(500).json({ error: err?.message || String(err), groups: [] });
  }
});

app.get("/api/zalo/uid-by-phone", async (req, res) => {
  try {
    if (!isLoggedIn()) return res.status(401).json({ error: "Chưa đăng nhập Zalo" });
    const r = await lookupUidByPhone(String(req.query.phone || ""));
    if (!r) return res.json({ found: false });
    res.json({ found: true, uid: r.uid, name: r.name });
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

app.get("/api/zalo/groups/:groupId/members", async (req, res) => {
  try {
    if (!isLoggedIn()) return res.status(401).json({ error: "Chưa đăng nhập Zalo", members: [] });
    const members = await listGroupMembers(req.params.groupId);
    res.json({ members });
  } catch (err) {
    console.error("[server] /api/zalo/groups/:id/members error:", err?.message || err);
    res.status(500).json({ error: err?.message || String(err), members: [] });
  }
});

// ---- knowledge base --------------------------------------------------------

app.get("/api/knowledge", (req, res) => {
  try {
    res.json({ files: knowledge.listFiles() });
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err), files: [] });
  }
});

app.post("/api/knowledge", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ ok: false, error: "Thiếu file tải lên" });
    const file = await knowledge.addFile(req.file.buffer, req.file.originalname);
    res.status(201).json({ ok: true, file });
  } catch (err) {
    console.error("[server] /api/knowledge upload error:", err?.message || err);
    res.status(400).json({ ok: false, error: err?.message || String(err) });
  }
});

app.get("/api/knowledge/:id/content", (req, res) => {
  try {
    const file = knowledge.getFileContent(req.params.id);
    if (!file) return res.status(404).json({ error: "Không tìm thấy file" });
    res.json({ file });
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

app.delete("/api/knowledge/:id", (req, res) => {
  try {
    const ok = knowledge.removeFile(req.params.id);
    res.json({ ok });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

// ---- activity logs ---------------------------------------------------------

app.get("/api/logs", (req, res) => {
  try {
    const limit = Number(req.query.limit) || 150;
    res.json({ logs: getRecentLogs(limit) });
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err), logs: [] });
  }
});

app.delete("/api/logs", (req, res) => {
  try {
    clearActivityLogs();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

// ---- Cloudflare Tunnel -----------------------------------------------------

app.get("/api/tunnel/status", (req, res) => {
  res.json(tunnel.getStatus());
});

app.post("/api/tunnel/start", (req, res) => {
  try {
    const status = tunnel.startTunnel();
    res.json({ ok: true, status });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

app.post("/api/tunnel/stop", (req, res) => {
  try {
    tunnel.stopTunnel();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

app.put("/api/tunnel/config", (req, res) => {
  try {
    const status = tunnel.saveConfig({
      notifyZaloId: req.body?.notifyZaloId,
      remoteResetEnabled: req.body?.remoteResetEnabled,
      remoteResetCommands: req.body?.remoteResetCommands,
    });
    res.json({ ok: true, status });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

// ---- Emails (Google Workspace CLI) -----------------------------------------

app.get("/api/emails", async (req, res) => {
  try {
    const max = Number(req.query.max) || getEmailConfig().loadCount || 10;
    const pageToken = req.query.pageToken || null;
    const { emails, nextPageToken } = await emailService.listEmails({ max, pageToken });
    const importantIds = new Set(listImportantSignals().map((s) => s.messageId));
    res.json({
      emails: emails.map((e) => ({ ...e, important: importantIds.has(e.id) })),
      nextPageToken,
    });
  } catch (err) {
    if (emailService.isAuthError(err)) {
      return res.json({
        authError: true,
        message: "Chưa đăng nhập gws. Mở terminal chạy: gws auth login",
        emails: [],
        nextPageToken: null,
      });
    }
    console.error("[server] /api/emails error:", err?.message || err);
    res.status(500).json({ error: err?.message || String(err), emails: [] });
  }
});

app.get("/api/emails/important", (req, res) => {
  res.json({ signals: listImportantSignals() });
});

app.post("/api/emails/important", (req, res) => {
  try {
    const { messageId, senderEmail, subject, body } = req.body || {};
    if (!messageId) return res.status(400).json({ ok: false, error: "Thiếu messageId" });
    addImportantSignal({ messageId, senderEmail, subject, body });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

app.delete("/api/emails/important/:id", (req, res) => {
  try {
    removeImportantSignal(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

app.get("/api/emails/config", (req, res) => {
  res.json(getEmailConfig());
});

app.put("/api/emails/config", (req, res) => {
  try {
    const loadCount =
      req.body?.loadCount !== undefined
        ? Math.max(1, Math.min(50, Number(req.body.loadCount) || 10))
        : undefined;
    const learnedText = req.body?.learnedText !== undefined ? String(req.body.learnedText) : undefined;
    const config = saveEmailConfig({ loadCount, learnedText });
    res.json({ ok: true, config });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

app.post("/api/emails/learn", async (req, res) => {
  try {
    const result = await emailService.learnFromSignals();
    res.json({ ok: true, learnedText: result.learnedText });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || String(err) });
  }
});

// ---- Backup ----------------------------------------------------------------

app.get("/api/backup/status", (req, res) => {
  res.json(backup.getBackupState());
});

app.post("/api/backup/run", (req, res) => {
  // Fire-and-forget: returns immediately, progress streams over Socket.IO.
  const state = backup.runBackup();
  res.json({ ok: true, started: true, state });
});

app.get("/api/backup/config", (req, res) => {
  res.json({ ...getBackupConfig(), scheduleInfo: backup.getScheduleInfo() });
});

app.put("/api/backup/config", (req, res) => {
  try {
    const config = saveBackupConfig({
      githubEnabled: req.body?.githubEnabled === true,
      githubRepo: String(req.body?.githubRepo || "").trim(),
      githubToken: String(req.body?.githubToken || "").trim(),
      githubBranch: String(req.body?.githubBranch || "main").trim(),
      gdriveEnabled: req.body?.gdriveEnabled === true,
      gdriveFolderId: String(req.body?.gdriveFolderId || "").trim(),
    });
    res.json({ ok: true, config });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

// ---- Backup: schedule + notifications --------------------------------------

app.put("/api/backup/schedule", (req, res) => {
  try {
    saveBackupSchedule({
      scheduleEnabled: req.body?.scheduleEnabled === true,
      scheduleIntervalHours: Number(req.body?.scheduleIntervalHours) || 24,
      notifyEnabled: req.body?.notifyEnabled === true,
      notifyEmail: String(req.body?.notifyEmail || "").trim(),
      notifyZaloId: String(req.body?.notifyZaloId || "").trim(),
      notifyOn: req.body?.notifyOn === "error" ? "error" : "all",
    });
    backup.applySchedule(); // re-arm the timer with the new settings
    res.json({ ok: true, config: getBackupConfig(), scheduleInfo: backup.getScheduleInfo() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

// ---- Backup: run history (CRUD) --------------------------------------------

app.get("/api/backup/logs", (req, res) => {
  try {
    res.json({ logs: listBackupLogs(Number(req.query.limit) || 100) });
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err), logs: [] });
  }
});

app.put("/api/backup/logs/:id", (req, res) => {
  try {
    const updated = updateBackupLogNote(req.params.id, String(req.body?.note || ""));
    if (!updated) return res.status(404).json({ ok: false, error: "Không tìm thấy log." });
    res.json({ ok: true, log: updated });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

app.delete("/api/backup/logs/:id", (req, res) => {
  try {
    res.json({ ok: deleteBackupLog(req.params.id) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

app.delete("/api/backup/logs", (req, res) => {
  try {
    clearBackupLogs();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

// ---- Socket.IO -------------------------------------------------------------

io.on("connection", (socket) => {
  // Only authenticated sessions may receive Zalo state / threads / logs.
  if (!socket.request.session?.user) {
    socket.disconnect(true);
    return;
  }
  socket.emit("state", getPublicState());
  socket.emit("threads", getBootstrap().threads);
});

// Error handler (e.g. multer file-too-large).
app.use((err, req, res, next) => {
  if (!err) return next();
  const msg = err.code === "LIMIT_FILE_SIZE" ? "File quá lớn (tối đa 10MB)." : err.message || String(err);
  res.status(400).json({ ok: false, error: msg });
});

// ---- start (preferred port, fall back to a free one) -----------------------

function startServer() {
  return new Promise((resolve) => {
    httpServer.on("listening", () => resolve(httpServer.address().port));
    httpServer.on("error", (err) => {
      if (err.code === "EADDRINUSE") {
        console.warn(`[server] Port ${PREFERRED_PORT} đang bận — chuyển sang port trống.`);
        httpServer.listen(0, BIND_HOST);
      } else {
        console.error("[server] listen error:", err);
      }
    });
    httpServer.listen(PREFERRED_PORT, BIND_HOST);
  });
}

const port = await startServer();
tunnel.setPort(port);
opencodeAgent.setHostPort(port); // workspace scripts call back to this port
console.log("");
console.log("  Zalo Web Chat đang chạy");
console.log(`  Mở trình duyệt: http://${DISPLAY_HOST}:${port}`);
console.log("");

// Auto re-login with saved credentials (no QR if still valid).
tryLoginWithSavedCredentials().catch((err) =>
  console.error("[server] auto login failed:", err?.message || err)
);
