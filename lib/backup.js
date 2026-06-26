// Backup the whole repo + DB to GitHub and/or Google Drive, in the background,
// reporting progress over Socket.IO.

import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  getBackupConfig,
  checkpointDb,
  insertBackupLog,
  setBackupLastRun,
  setBackupLogNotified,
} from "./db.js";
import { runGws } from "./emails.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.join(__dirname, ".."); // the zalo-web folder

let emitter = null;
let notifier = null; // injected by server: async ({email, zaloId, subject, text}) => string[]
let scheduleTimer = null;
const state = { running: false, percent: 0, step: "", lastResult: null, trigger: "manual", startedAt: 0 };

export function setEmitter(fn) {
  emitter = typeof fn === "function" ? fn : null;
}
/** Inject the email/Zalo sender (lives in server.js, where zca-js is wired). */
export function setNotifier(fn) {
  notifier = typeof fn === "function" ? fn : null;
}
export function getBackupState() {
  return { running: state.running, percent: state.percent, step: state.step, lastResult: state.lastResult };
}

function emitProgress(percent, step) {
  state.percent = percent;
  state.step = step;
  if (emitter) emitter({ type: "progress", percent, step });
}

/** Derive a status string from a result: success / partial / error. */
function deriveStatus(cfg, result, results) {
  if (result.ok) return "success";
  const anyOk = (cfg.githubEnabled && results.github?.ok) || (cfg.gdriveEnabled && results.gdrive?.ok);
  return anyOk ? "partial" : "error";
}

function finish(result) {
  state.running = false;
  state.percent = result.ok ? 100 : state.percent;
  state.lastResult = result;
  const durationMs = state.startedAt ? Date.now() - state.startedAt : 0;
  const trigger = state.trigger;

  // Persist a history row (never let logging break the run).
  let logRow = null;
  try {
    const cfg = getBackupConfig();
    const results = result.results || {};
    logRow = insertBackupLog({
      status: deriveStatus(cfg, result, results),
      trigger,
      message: result.message || "",
      githubOk: cfg.githubEnabled ? !!results.github?.ok : null,
      gdriveOk: cfg.gdriveEnabled ? !!results.gdrive?.ok : null,
      durationMs,
    });
  } catch (err) {
    console.error("[backup] log insert failed:", err?.message || err);
  }

  if (emitter) emitter({ type: "done", ...result, log: logRow });

  // Fire notifications + re-arm the scheduler without blocking.
  maybeNotify(result, logRow, durationMs).catch((err) =>
    console.error("[backup] notify failed:", err?.message || err)
  );
  applySchedule();
}

function fmtDuration(ms) {
  const s = Math.round((Number(ms) || 0) / 1000);
  if (s < 60) return s + "s";
  return Math.floor(s / 60) + "m" + String(s % 60).padStart(2, "0") + "s";
}

/** Build + send the admin notification when configured to do so. */
async function maybeNotify(result, logRow, durationMs) {
  const cfg = getBackupConfig();
  if (!cfg.notifyEnabled || !notifier) return;
  // notify_on = 'error' → only ping when something went wrong.
  if (cfg.notifyOn === "error" && result.ok) return;
  if (!cfg.notifyEmail && !cfg.notifyZaloId) return;

  const when = new Date().toLocaleString("vi-VN");
  const head = result.ok ? "✅ Backup THÀNH CÔNG" : "⚠️ Backup CÓ SỰ CỐ";
  const subject = `[Zalo Web] ${result.ok ? "Backup thành công" : "Backup lỗi"} — ${when}`;
  const text =
    `${head}\n` +
    `Thời điểm: ${when}\n` +
    `Kiểu chạy: ${state.trigger === "scheduled" ? "Tự động (định kỳ)" : "Thủ công"}\n` +
    `Thời lượng: ${fmtDuration(durationMs)}\n` +
    `Chi tiết: ${result.message || "(không có)"}`;

  let channels = [];
  try {
    channels = (await notifier({ email: cfg.notifyEmail, zaloId: cfg.notifyZaloId, subject, text })) || [];
  } catch (err) {
    console.error("[backup] notifier threw:", err?.message || err);
  }
  if (logRow && channels.length) {
    try {
      setBackupLogNotified(logRow.id, channels.join("+"));
    } catch {
      /* ignore */
    }
  }
}

/** Spawn a command, capture output, reject on non-zero exit. */
function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    let p;
    try {
      p = spawn(cmd, args, { windowsHide: true, ...opts });
    } catch (err) {
      return reject(err);
    }
    let out = "";
    let err = "";
    p.stdout?.on("data", (d) => (out += d));
    p.stderr?.on("data", (d) => (err += d));
    p.on("error", (e) => reject(e));
    p.on("close", (code) => {
      if (code === 0) resolve({ out, err });
      else reject(new Error((err || out || `${cmd} exit ${code}`).trim().slice(0, 400)));
    });
  });
}

function ts() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

// ---- archive (repo + DB, no node_modules/.git) -----------------------------

async function createArchive() {
  const out = path.join(os.tmpdir(), `zalo-web-backup-${ts()}.tgz`);
  await run("tar", [
    "-czf",
    out,
    "-C",
    REPO_DIR,
    "--exclude",
    "./node_modules",
    "--exclude",
    "./.git",
    ".",
  ]);
  return out;
}

// ---- GitHub ----------------------------------------------------------------

function authRemote(repo, token) {
  let url = String(repo || "").trim();
  if (token && url.startsWith("https://")) {
    // strip any existing creds, embed token as the PASSWORD (GitHub PAT form).
    url = url.replace(/^https:\/\/[^@]*@/, "https://");
    url = "https://x-access-token:" + encodeURIComponent(token) + "@" + url.slice("https://".length);
  }
  return url;
}

async function pushToGitHub(cfg) {
  if (!cfg.githubRepo) throw new Error("Chưa cấu hình GitHub repo URL");
  // Never let git pop up an interactive / GUI credential prompt (would hang).
  const opts = {
    cwd: REPO_DIR,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
  };
  const noCred = ["-c", "credential.helper="];
  const branch = cfg.githubBranch || "main";

  if (!existsSync(path.join(REPO_DIR, ".git"))) {
    await run("git", ["init"], opts);
  }
  await run("git", ["config", "user.email", "backup@zalo-web.local"], opts);
  await run("git", ["config", "user.name", "Zalo Web Backup"], opts);
  await run("git", ["checkout", "-B", branch], opts);

  await run("git", ["add", "-A"], opts);
  // Force-include the data dir (DB + credentials) even though it's gitignored.
  try {
    await run("git", ["add", "-f", "data"], opts);
  } catch {
    /* data may be empty */
  }
  try {
    await run("git", ["commit", "-m", `Backup ${new Date().toISOString()}`], opts);
  } catch {
    /* nothing new to commit is fine */
  }

  // Push directly to the authenticated URL so the token is not persisted in config.
  await run("git", [...noCred, "push", "-f", authRemote(cfg.githubRepo, cfg.githubToken), `HEAD:${branch}`], opts);
}

// ---- Google Drive (via gws) ------------------------------------------------

async function uploadToDrive(cfg, archivePath) {
  if (!archivePath) throw new Error("Thiếu file nén để tải lên Drive");
  const dir = path.dirname(archivePath);
  const file = path.basename(archivePath);
  const meta = { name: file };
  if (cfg.gdriveFolderId) meta.parents = [cfg.gdriveFolderId];
  // gws requires the --upload path be inside the cwd, so run from the file's dir.
  const res = await runGws(
    ["drive", "files", "create", "--json", JSON.stringify(meta), "--upload", file],
    { cwd: dir }
  );
  return res?.id || null;
}

// ---- orchestrator ----------------------------------------------------------

export function runBackup({ trigger = "manual" } = {}) {
  if (state.running) return getBackupState();
  state.running = true;
  state.lastResult = null;
  state.trigger = trigger === "scheduled" ? "scheduled" : "manual";
  state.startedAt = Date.now();
  setBackupLastRun(state.startedAt); // stamp now so the scheduler reschedules from here
  emitProgress(3, "Bắt đầu backup…");

  (async () => {
    const cfg = getBackupConfig();
    const results = { github: null, gdrive: null };
    let archivePath = null;

    if (!cfg.githubEnabled && !cfg.gdriveEnabled) {
      finish({ ok: false, message: "Chưa chọn nơi backup (GitHub / Google Drive) trong Cấu hình → BACKUP.", results });
      return;
    }

    try {
      emitProgress(8, "Đồng bộ dữ liệu (checkpoint DB)…");
      checkpointDb();

      if (cfg.gdriveEnabled) {
        emitProgress(20, "Đang nén toàn bộ repo + DB…");
        archivePath = await createArchive();
      }

      if (cfg.githubEnabled) {
        emitProgress(45, "Đang đẩy lên GitHub…");
        try {
          await pushToGitHub(cfg);
          results.github = { ok: true };
        } catch (err) {
          results.github = { ok: false, error: err?.message || String(err) };
        }
      }

      if (cfg.gdriveEnabled) {
        emitProgress(75, "Đang tải lên Google Drive…");
        try {
          const fileId = await uploadToDrive(cfg, archivePath);
          results.gdrive = { ok: true, fileId };
        } catch (err) {
          const auth = err?.gwsError ? " (gws chưa đăng nhập — chạy gws auth login)" : "";
          results.gdrive = { ok: false, error: (err?.message || String(err)) + auth };
        }
      }

      emitProgress(98, "Hoàn tất…");
      const okAll =
        (!cfg.githubEnabled || results.github?.ok) && (!cfg.gdriveEnabled || results.gdrive?.ok);
      finish({ ok: okAll, message: buildMessage(cfg, results), results });
    } catch (err) {
      finish({ ok: false, message: "Backup lỗi: " + (err?.message || String(err)), results });
    } finally {
      if (archivePath && existsSync(archivePath)) {
        try {
          rmSync(archivePath, { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  })();

  return getBackupState();
}

function buildMessage(cfg, results) {
  const parts = [];
  if (cfg.githubEnabled) parts.push("GitHub: " + (results.github?.ok ? "✅" : "❌ " + (results.github?.error || "")));
  if (cfg.gdriveEnabled) parts.push("Google Drive: " + (results.gdrive?.ok ? "✅" : "❌ " + (results.gdrive?.error || "")));
  return parts.join(" · ");
}

// ---- scheduler (periodic backup) -------------------------------------------

const MAX_TIMEOUT = 2 ** 31 - 1; // setTimeout caps at ~24.8 days

/** Compute when the next scheduled run is due (epoch ms), or 0 if disabled. */
function nextRunAtMs(cfg) {
  if (!cfg.scheduleEnabled) return 0;
  const intervalMs = Math.max(1, Number(cfg.scheduleIntervalHours) || 24) * 3600 * 1000;
  const lastMs = (Number(cfg.lastRunAt) || 0) * 1000;
  return lastMs ? lastMs + intervalMs : Date.now() + intervalMs;
}

/** (Re)arm the periodic timer from the persisted config. Idempotent. */
export function applySchedule() {
  if (scheduleTimer) {
    clearTimeout(scheduleTimer);
    scheduleTimer = null;
  }
  const cfg = getBackupConfig();
  if (!cfg.scheduleEnabled) return;

  let delay = nextRunAtMs(cfg) - Date.now();
  if (delay < 0) delay = 5000; // overdue (e.g. after a restart) → run soon
  delay = Math.min(delay, MAX_TIMEOUT);

  scheduleTimer = setTimeout(() => {
    scheduleTimer = null;
    if (state.running) {
      applySchedule(); // busy now — try again later
      return;
    }
    runBackup({ trigger: "scheduled" }); // finish() re-arms via applySchedule()
  }, delay);
  if (scheduleTimer.unref) scheduleTimer.unref();
}

/** Called once at server startup. */
export function initScheduler() {
  applySchedule();
}

/** Snapshot for the UI: enabled flag, interval, last/next run (epoch seconds). */
export function getScheduleInfo() {
  const cfg = getBackupConfig();
  const nextMs = nextRunAtMs(cfg);
  return {
    enabled: cfg.scheduleEnabled,
    intervalHours: cfg.scheduleIntervalHours,
    lastRunAt: cfg.lastRunAt || 0,
    nextRunAt: nextMs ? Math.floor(nextMs / 1000) : 0,
  };
}
