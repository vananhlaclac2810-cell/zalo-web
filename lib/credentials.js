// Credential persistence — a plain JSON file, NEVER SQLite.
// Shape: { imei, cookie (SerializedCookie[]), userAgent, language }

import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "..", "data");
export const CRED_PATH = path.join(DATA_DIR, "credentials.json");

export function loadCredentials() {
  try {
    if (!existsSync(CRED_PATH)) return null;
    const raw = readFileSync(CRED_PATH, "utf8");
    if (!raw.trim()) return null;
    const data = JSON.parse(raw);
    if (data && data.imei && data.cookie && data.userAgent) return data;
    return null;
  } catch (err) {
    console.error("[credentials] load failed:", err.message);
    return null;
  }
}

export function saveCredentials(obj) {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(CRED_PATH, JSON.stringify(obj, null, 2), "utf8");
    return true;
  } catch (err) {
    console.error("[credentials] save failed:", err.message);
    return false;
  }
}

export function hasCredentials() {
  return loadCredentials() != null;
}
