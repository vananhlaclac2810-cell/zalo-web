// Cloudflare Quick Tunnel control + remote URL reset via Zalo chat command.
// Spawns `cloudflared tunnel --url ...`, parses the public trycloudflare.com
// URL, notifies a configured Zalo nick, and can re-roll the URL on command.
// Never auto-starts on server restart.

import { spawn } from "node:child_process";
import { getTunnelConfig, saveTunnelConfig } from "./db.js";

const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const RESET_TIMEOUT = 30000; // wait up to 30s for a new URL
const RESET_COOLDOWN = 10000; // ignore reset commands within 10s of the last

let appPort = 3789;
let emitter = null; // (status) => void  — Socket.IO push
let sender = null; // async (zaloId, text) => void  — send 1-1 Zalo message

const state = {
  status: "off", // off | starting | running | error
  url: null,
  errorMsg: null,
  notifyZaloId: "",
  remoteResetEnabled: false,
  remoteResetCommands: "/reset", // CSV
  proc: null,
  stopping: false,
  notified: false,
  resetting: false, // lock against overlapping resets
  lastResetAt: 0,
};

let pendingUrl = null; // { resolve, reject, timer } for the reset waiter

export function setPort(p) {
  appPort = Number(p) || appPort;
}
export function setEmitter(fn) {
  emitter = typeof fn === "function" ? fn : null;
}
export function setSender(fn) {
  sender = typeof fn === "function" ? fn : null;
}

export function loadConfig() {
  const cfg = getTunnelConfig();
  state.notifyZaloId = cfg.notifyZaloId || "";
  state.remoteResetEnabled = !!cfg.remoteResetEnabled;
  state.remoteResetCommands = cfg.remoteResetCommands || "/reset";
  state.status = "off"; // never auto-start
  return getStatus();
}

export function getStatus() {
  return {
    enabled: state.status === "running" || state.status === "starting",
    url: state.url,
    notifyZaloId: state.notifyZaloId,
    remoteResetEnabled: state.remoteResetEnabled,
    remoteResetCommands: state.remoteResetCommands,
    status: state.status,
    errorMsg: state.errorMsg,
  };
}

function pushState() {
  if (!emitter) return;
  try {
    emitter(getStatus());
  } catch (err) {
    console.error("[tunnel] emit failed:", err?.message || err);
  }
}

function persist() {
  saveTunnelConfig({
    enabled: state.status === "running" || state.status === "starting",
    notifyZaloId: state.notifyZaloId,
    remoteResetEnabled: state.remoteResetEnabled,
    remoteResetCommands: state.remoteResetCommands,
  });
}

export function saveConfig(partial = {}) {
  if (partial.notifyZaloId !== undefined) state.notifyZaloId = String(partial.notifyZaloId || "").trim();
  if (partial.remoteResetEnabled !== undefined) state.remoteResetEnabled = !!partial.remoteResetEnabled;
  if (partial.remoteResetCommands !== undefined) {
    state.remoteResetCommands = String(partial.remoteResetCommands || "").trim() || "/reset";
  }
  persist();
  pushState();
  return getStatus();
}

async function sendNotify(text) {
  if (!state.notifyZaloId || !sender) return;
  try {
    await sender(state.notifyZaloId, text);
  } catch (err) {
    console.error("[tunnel] Gửi tin Zalo thất bại:", err?.message || err);
  }
}

// ---- URL waiter (for reset) ------------------------------------------------

function settleUrlSuccess(url) {
  if (!pendingUrl) return;
  clearTimeout(pendingUrl.timer);
  const p = pendingUrl;
  pendingUrl = null;
  p.resolve(url);
}
function settleUrlError(err) {
  if (!pendingUrl) return;
  clearTimeout(pendingUrl.timer);
  const p = pendingUrl;
  pendingUrl = null;
  p.reject(err);
}
function waitForUrl(timeoutMs) {
  return new Promise((resolve, reject) => {
    if (state.url) return resolve(state.url);
    const timer = setTimeout(
      () => settleUrlError(new Error(`Hết thời gian chờ URL (${Math.round(timeoutMs / 1000)}s)`)),
      timeoutMs
    );
    pendingUrl = { resolve, reject, timer };
  });
}

// ---- process lifecycle (reused by ON / OFF / reset) ------------------------

async function onUrlFound(url) {
  if (state.url === url) return;
  state.url = url;
  state.status = "running";
  state.errorMsg = null;
  console.log("[tunnel] URL công khai:", url);
  persist();
  pushState();
  settleUrlSuccess(url);

  // Generic "tunnel on" notice — skipped during a reset (notified preset true).
  if (!state.notified && state.notifyZaloId && sender) {
    state.notified = true;
    await sendNotify(`🌐 Tunnel đã bật! Truy cập app Zalo Web của tôi tại: ${url}`);
    console.log("[tunnel] Đã gửi URL tới nick", state.notifyZaloId);
  }
}

function spawnProc() {
  let proc;
  try {
    proc = spawn("cloudflared", ["tunnel", "--url", `http://localhost:${appPort}`], {
      windowsHide: true,
    });
  } catch (err) {
    state.status = "error";
    state.errorMsg = `Không chạy được cloudflared: ${err?.message || err}`;
    state.proc = null;
    pushState();
    settleUrlError(new Error(state.errorMsg));
    return;
  }

  state.proc = proc;

  const handleData = (buf) => {
    const m = buf.toString().match(URL_RE);
    if (m) onUrlFound(m[0]);
  };
  if (proc.stdout) proc.stdout.on("data", handleData);
  if (proc.stderr) proc.stderr.on("data", handleData);

  proc.on("error", (err) => {
    if (proc !== state.proc) return; // stale process
    state.errorMsg =
      err.code === "ENOENT"
        ? "Chưa cài cloudflared. Hãy cài (brew install cloudflared / tải từ Cloudflare) rồi thử lại."
        : `Lỗi cloudflared: ${err?.message || err}`;
    state.status = "error";
    state.url = null;
    state.proc = null;
    console.error("[tunnel]", state.errorMsg);
    pushState();
    settleUrlError(new Error(state.errorMsg));
  });

  proc.on("exit", (code) => {
    if (proc !== state.proc) return; // stale (replaced/killed)
    state.proc = null;
    if (state.stopping) return;
    if (state.status !== "error") {
      state.status = "error";
      state.url = null;
      state.errorMsg = `cloudflared kết thúc bất ngờ (mã ${code}).`;
      console.error("[tunnel]", state.errorMsg);
      pushState();
      settleUrlError(new Error(state.errorMsg));
    }
  });
}

/** Kill the current process without flipping state to 'off'. Its exit is ignored. */
function killCurrentProc() {
  const old = state.proc;
  if (old) {
    state.proc = null; // makes the old proc's exit handler a no-op
    try {
      old.kill();
    } catch (err) {
      console.error("[tunnel] kill failed:", err?.message || err);
    }
  }
}

// ---- public ON / OFF -------------------------------------------------------

export function startTunnel() {
  if (state.status === "running" || state.status === "starting") return getStatus();
  state.status = "starting";
  state.url = null;
  state.errorMsg = null;
  state.stopping = false;
  state.notified = false;
  pushState();
  spawnProc();
  return getStatus();
}

export function stopTunnel() {
  state.stopping = true;
  killCurrentProc();
  state.status = "off";
  state.url = null;
  state.errorMsg = null;
  state.notified = false;
  persist();
  pushState();
  return getStatus();
}

// ---- remote reset via chat command -----------------------------------------

function parseCommands(csv) {
  return String(csv || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Called for every incoming message. Triggers a URL re-roll only when:
 *  - remote reset is enabled AND a notify nick is configured,
 *  - the sender (uidFrom) is exactly that nick (works in DM and group),
 *  - the text matches one of the configured commands.
 * Anti-spam locked. Never echoes anything back to the group.
 */
export async function maybeHandleRemoteReset(n) {
  try {
    if (!state.remoteResetEnabled || !state.notifyZaloId) return;
    if (!n || !n.senderId) return;
    if (String(n.senderId) !== String(state.notifyZaloId)) return; // SECURITY: only the configured nick

    const text = String(n.content || "").trim().toLowerCase();
    if (!text) return;
    if (!parseCommands(state.remoteResetCommands).includes(text)) return;

    if (state.resetting) {
      console.warn(`[tunnel][remote-reset] đang xử lý — bỏ qua lệnh "${text}"`);
      return;
    }
    if (Date.now() - state.lastResetAt < RESET_COOLDOWN) {
      console.warn(
        `[tunnel][remote-reset] chống spam (<10s) — bỏ qua lệnh "${text}" từ ${n.senderId}`
      );
      return;
    }
    await runRemoteReset(text, n);
  } catch (err) {
    console.error("[tunnel] maybeHandleRemoteReset error:", err?.message || err);
  }
}

async function runRemoteReset(command, n) {
  state.resetting = true;
  const oldUrl = state.url;
  console.log(
    `[tunnel][remote-reset] sender=${n.senderId} threadType=${n.threadType} command="${command}" oldUrl=${oldUrl || "(none)"} ts=${new Date().toISOString()}`
  );
  try {
    // a + b: kill old, spawn new (notified preset so the generic notice is skipped)
    killCurrentProc();
    state.status = "starting";
    state.url = null;
    state.errorMsg = null;
    state.stopping = false;
    state.notified = true;
    pushState();
    spawnProc();

    // c: wait for the new URL
    const newUrl = await waitForUrl(RESET_TIMEOUT);
    state.lastResetAt = Date.now();
    console.log(
      `[tunnel][remote-reset] THÀNH CÔNG oldUrl=${oldUrl || "(none)"} newUrl=${newUrl} ts=${new Date().toISOString()}`
    );

    // d: notify admin 1-1 (state already pushed by onUrlFound)
    await sendNotify(
      `🔄 URL Cloudflare đã được đổi qua lệnh \`${command}\`!\n` +
        `🌐 URL mới: ${newUrl}\n` +
        `⛔ URL cũ đã bị gỡ — link cũ không còn truy cập được.`
    );
  } catch (err) {
    // e: timeout / error
    state.lastResetAt = Date.now();
    const curr = state.url || "đang tắt";
    console.error(`[tunnel][remote-reset] THẤT BẠI: ${err?.message || err}`);
    await sendNotify(`❌ Đổi URL thất bại: ${err?.message || err}. URL hiện tại: ${curr}.`);
  } finally {
    state.resetting = false;
  }
}
