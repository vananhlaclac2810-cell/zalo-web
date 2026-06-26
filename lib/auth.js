// Authentication: bcrypt password hashing, default-admin seed, login + change.

import bcrypt from "bcryptjs";
import {
  countUsers,
  getUserByUsername,
  getUserById,
  createUser,
  updateUserPassword,
} from "./db.js";

const ROUNDS = 10;

/** Create admin/admin on first run (only if no users exist yet). */
export function seedDefaultUser() {
  if (countUsers() === 0) {
    createUser("admin", bcrypt.hashSync("admin", ROUNDS));
    console.log("[auth] Đã seed tài khoản mặc định: admin / admin");
  }
}

/** Returns { id, username } on success, or null. */
export function verifyLogin(username, password) {
  const u = getUserByUsername(username);
  if (!u) return null;
  if (!bcrypt.compareSync(String(password || ""), u.passwordHash)) return null;
  return { id: u.id, username: u.username };
}

/** Returns { ok } or { ok:false, error }. */
export function changePassword(userId, currentPassword, newPassword) {
  const u = getUserById(userId);
  if (!u) return { ok: false, error: "Không tìm thấy tài khoản." };
  if (!bcrypt.compareSync(String(currentPassword || ""), u.passwordHash)) {
    return { ok: false, error: "Mật khẩu hiện tại không đúng." };
  }
  if (!newPassword || String(newPassword).length < 6) {
    return { ok: false, error: "Mật khẩu mới phải có ít nhất 6 ký tự." };
  }
  updateUserPassword(u.id, bcrypt.hashSync(String(newPassword), ROUNDS));
  return { ok: true };
}
