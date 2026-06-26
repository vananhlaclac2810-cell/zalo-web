// Loky Food — menu-management data layer.
//
// All SQL for dishes / menus / feedbacks / confirmations lives here, isolated
// from the rest of the app. It shares the single node:sqlite connection owned
// by lib/db.js (via getDb()), so the menu tables created in initDb() and these
// queries always talk to the same data/zalo.db file.

import { getDb } from "./db.js";

// ---- constants -------------------------------------------------------------

export const MEAL_TIMES = ["Sáng", "Trưa", "Chiều"];
const MEAL_ORDER = { Sáng: 0, Trưa: 1, Chiều: 2 };
/** Main meals must contain these tag groups, or a warning is shown. */
export const MAIN_MEALS = ["Trưa", "Chiều"];
export const REQUIRED_TAGS = ["#man", "#rau", "#trangmieng"];

const now = () => Math.floor(Date.now() / 1000);

// ---- helpers ---------------------------------------------------------------

function tx(fn) {
  const d = getDb();
  d.exec("BEGIN");
  try {
    const r = fn(d);
    d.exec("COMMIT");
    return r;
  } catch (err) {
    try {
      d.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/** Normalize a tag token: lowercase, ensure single leading '#', strip spaces. */
function normTag(t) {
  const bare = String(t || "").trim().replace(/^#+/, "").toLowerCase();
  return bare ? "#" + bare : "";
}
/** Parse a tags string ("#man #rau") into a clean, de-duplicated token list. */
export function parseTags(str) {
  const seen = new Set();
  const out = [];
  for (const tok of String(str || "").split(/\s+/)) {
    const t = normTag(tok);
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}
function tagsToString(str) {
  return parseTags(str).join(" ");
}

function parseDishIds(raw) {
  try {
    const arr = JSON.parse(raw || "[]");
    return Array.isArray(arr) ? arr.map(Number).filter((n) => Number.isFinite(n)) : [];
  } catch {
    return [];
  }
}

// ---- row mappers -----------------------------------------------------------

function mapDish(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    cookingMethod: row.cooking_method || "",
    note: row.note || "",
    tags: row.tags || "",
    tagList: parseTags(row.tags),
    createdAt: row.created_at || 0,
  };
}
function mapIngredient(row) {
  if (!row) return null;
  return {
    id: row.id,
    dishId: row.dish_id,
    name: row.name,
    quantity: row.quantity || "",
    note: row.note || "",
  };
}
function mapMenu(row) {
  if (!row) return null;
  return {
    id: row.id,
    date: row.date,
    mealTime: row.meal_time,
    dishIds: parseDishIds(row.dish_ids),
    note: row.note || "",
    createdAt: row.created_at || 0,
  };
}

// ===========================================================================
// DISHES + INGREDIENTS
// ===========================================================================

export function getIngredients(dishId) {
  const d = getDb();
  return d
    .prepare("SELECT * FROM ingredients WHERE dish_id = ? ORDER BY id ASC")
    .all(Number(dishId))
    .map(mapIngredient);
}

export function getDish(id, { withIngredients = true } = {}) {
  const d = getDb();
  const dish = mapDish(d.prepare("SELECT * FROM dishes WHERE id = ?").get(Number(id)));
  if (!dish) return null;
  if (withIngredients) dish.ingredients = getIngredients(dish.id);
  return dish;
}

/**
 * List dishes, optionally filtered by free-text name and/or a #tag.
 * `q` may itself be a "#tag" (then it is treated as a tag filter).
 */
export function listDishes({ q = "", tag = "" } = {}) {
  const d = getDb();
  const where = [];
  const params = [];

  const term = String(q || "").trim();
  let tagFilter = normTag(tag);
  let nameTerm = term;
  if (term.startsWith("#")) {
    // a "#xxx" query is a tag search, not a name search
    if (!tagFilter) tagFilter = normTag(term);
    nameTerm = "";
  }
  if (nameTerm) {
    where.push("LOWER(name) LIKE ?");
    params.push("%" + nameTerm.toLowerCase() + "%");
  }
  if (tagFilter) {
    // match the whole token: surround stored tags with spaces and look for " #tag "
    where.push("(' ' || LOWER(COALESCE(tags,'')) || ' ') LIKE ?");
    params.push("% " + tagFilter + " %");
  }
  const sql =
    "SELECT * FROM dishes" +
    (where.length ? " WHERE " + where.join(" AND ") : "") +
    " ORDER BY name COLLATE NOCASE ASC";
  return d.prepare(sql).all(...params).map(mapDish);
}

/** Lightweight search for the create-menu picker (id + name + tags only). */
export function searchDishes(q, limit = 30) {
  const rows = listDishes({ q });
  return rows.slice(0, Math.max(1, Math.min(200, limit))).map((r) => ({
    id: r.id,
    name: r.name,
    tags: r.tags,
    tagList: r.tagList,
  }));
}

function insertIngredients(d, dishId, ingredients) {
  if (!Array.isArray(ingredients)) return;
  const stmt = d.prepare(
    "INSERT INTO ingredients (dish_id, name, quantity, note) VALUES (?, ?, ?, ?)"
  );
  for (const ing of ingredients) {
    const name = String(ing?.name || "").trim();
    if (!name) continue;
    stmt.run(dishId, name, String(ing?.quantity || "").trim(), String(ing?.note || "").trim());
  }
}

export function createDish({ name, cookingMethod = "", note = "", tags = "", ingredients = [] }) {
  const clean = String(name || "").trim();
  if (!clean) throw new Error("Tên món không được để trống");
  const id = tx((d) => {
    const res = d
      .prepare(
        "INSERT INTO dishes (name, cooking_method, note, tags, created_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run(clean, String(cookingMethod || "").trim(), String(note || "").trim(), tagsToString(tags), now());
    const newId = Number(res.lastInsertRowid);
    insertIngredients(d, newId, ingredients);
    return newId;
  });
  return getDish(id);
}

export function updateDish(id, { name, cookingMethod, note, tags, ingredients }) {
  const dishId = Number(id);
  const existing = getDish(dishId, { withIngredients: false });
  if (!existing) return null;
  tx((d) => {
    d.prepare(
      `UPDATE dishes SET
         name = COALESCE(?, name),
         cooking_method = COALESCE(?, cooking_method),
         note = COALESCE(?, note),
         tags = COALESCE(?, tags)
       WHERE id = ?`
    ).run(
      name == null ? null : String(name).trim() || existing.name,
      cookingMethod == null ? null : String(cookingMethod).trim(),
      note == null ? null : String(note).trim(),
      tags == null ? null : tagsToString(tags),
      dishId
    );
    if (Array.isArray(ingredients)) {
      d.prepare("DELETE FROM ingredients WHERE dish_id = ?").run(dishId);
      insertIngredients(d, dishId, ingredients);
    }
  });
  return getDish(dishId);
}

export function deleteDish(id) {
  const d = getDb();
  return d.prepare("DELETE FROM dishes WHERE id = ?").run(Number(id)).changes > 0;
}

// ===========================================================================
// MENUS + MENU INGREDIENTS (per-meal quantity overrides)
// ===========================================================================

export function getMenu(id) {
  const d = getDb();
  return mapMenu(d.prepare("SELECT * FROM menus WHERE id = ?").get(Number(id)));
}

export function getMenusForDate(date) {
  const d = getDb();
  return d
    .prepare("SELECT * FROM menus WHERE date = ?")
    .all(String(date))
    .map(mapMenu)
    .sort((a, b) => (MEAL_ORDER[a.mealTime] ?? 9) - (MEAL_ORDER[b.mealTime] ?? 9));
}

function findMenu(date, mealTime) {
  const d = getDb();
  return mapMenu(
    d.prepare("SELECT * FROM menus WHERE date = ? AND meal_time = ?").get(String(date), String(mealTime))
  );
}

/** Replace the override-ingredient rows for a menu. */
export function setMenuIngredients(menuId, list) {
  const mid = Number(menuId);
  tx((d) => {
    d.prepare("DELETE FROM menu_ingredients WHERE menu_id = ?").run(mid);
    if (Array.isArray(list)) {
      const stmt = d.prepare(
        "INSERT INTO menu_ingredients (menu_id, dish_id, ingredient_name, quantity, note) VALUES (?, ?, ?, ?, ?)"
      );
      for (const row of list) {
        const dishId = Number(row?.dishId ?? row?.dish_id);
        const name = String(row?.ingredientName ?? row?.name ?? "").trim();
        if (!Number.isFinite(dishId) || !name) continue;
        stmt.run(mid, dishId, name, String(row?.quantity || "").trim(), String(row?.note || "").trim());
      }
    }
  });
}

/** Map dishId -> [ {ingredientName, quantity, note} ] of overrides for a menu. */
export function getMenuIngredients(menuId) {
  const d = getDb();
  const rows = d
    .prepare("SELECT * FROM menu_ingredients WHERE menu_id = ? ORDER BY id ASC")
    .all(Number(menuId));
  const map = {};
  for (const r of rows) {
    (map[r.dish_id] ||= []).push({
      ingredientName: r.ingredient_name,
      quantity: r.quantity || "",
      note: r.note || "",
    });
  }
  return map;
}

/**
 * Upsert a meal by (date, meal_time): updates the existing row or inserts a new
 * one. Then replaces its override ingredients. Returns the saved menu.
 */
export function saveMenu({ date, mealTime, dishIds = [], note = "", menuIngredients = null }) {
  const dt = String(date || "").trim();
  const meal = String(mealTime || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dt)) throw new Error("Ngày không hợp lệ (yyyy-mm-dd)");
  if (!MEAL_TIMES.includes(meal)) throw new Error("Bữa không hợp lệ");
  const ids = (Array.isArray(dishIds) ? dishIds : []).map(Number).filter((n) => Number.isFinite(n));
  const idsJson = JSON.stringify(ids);

  const existing = findMenu(dt, meal);
  let menuId;
  const d = getDb();
  if (existing) {
    d.prepare("UPDATE menus SET dish_ids = ?, note = ? WHERE id = ?").run(idsJson, String(note || ""), existing.id);
    menuId = existing.id;
  } else {
    const res = d
      .prepare("INSERT INTO menus (date, meal_time, dish_ids, note, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(dt, meal, idsJson, String(note || ""), now());
    menuId = Number(res.lastInsertRowid);
  }
  if (menuIngredients != null) setMenuIngredients(menuId, menuIngredients);
  return getMenu(menuId);
}

/** Edit an existing menu by id (date/meal can be changed). */
export function updateMenuById(id, { date, mealTime, dishIds, note, menuIngredients }) {
  const menuId = Number(id);
  const existing = getMenu(menuId);
  if (!existing) return null;
  const d = getDb();
  const idsJson = dishIds == null ? null : JSON.stringify(dishIds.map(Number).filter((n) => Number.isFinite(n)));
  d.prepare(
    `UPDATE menus SET
       date = COALESCE(?, date),
       meal_time = COALESCE(?, meal_time),
       dish_ids = COALESCE(?, dish_ids),
       note = COALESCE(?, note)
     WHERE id = ?`
  ).run(
    date == null ? null : String(date),
    mealTime == null ? null : String(mealTime),
    idsJson,
    note == null ? null : String(note),
    menuId
  );
  if (menuIngredients != null) setMenuIngredients(menuId, menuIngredients);
  return getMenu(menuId);
}

export function deleteMenu(id) {
  const d = getDb();
  return d.prepare("DELETE FROM menus WHERE id = ?").run(Number(id)).changes > 0;
}

/** Delete the meal at (date, meal_time) if it exists. */
export function deleteMenuByDateMeal(date, mealTime) {
  const m = findMenu(date, mealTime);
  if (!m) return false;
  return deleteMenu(m.id);
}

/** Distinct dish ids used in menus within the last `days` days (incl. today). */
export function recentDishIds(days = 14) {
  const d = getDb();
  const today = new Date();
  const from = new Date(today);
  from.setDate(today.getDate() - Math.max(0, days));
  const rows = d.prepare("SELECT dish_ids FROM menus WHERE date >= ? AND date <= ?").all(ymd(from), ymd(today));
  const set = new Set();
  for (const r of rows) for (const id of parseDishIds(r.dish_ids)) set.add(id);
  return [...set];
}

function shuffleTake(arr, n) {
  const pool = arr.slice();
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, Math.max(0, n));
}

/**
 * Suggest (does NOT save) a balanced meal: main meals get 1×#man + 1×#rau +
 * 1×#trangmieng, breakfast gets up to 2 dishes. Avoids dishes used in the last
 * `avoidDays` days when possible (relaxes if the pool is too small).
 */
export function suggestMeal({ date, mealTime, avoidDays = 14 }) {
  const meal = String(mealTime);
  const recent = new Set(recentDishIds(avoidDays));
  const used = new Set();
  const out = [];

  const take = (tag, n) => {
    const cands = listDishes({ tag }).filter((d) => !used.has(d.id));
    let fresh = cands.filter((d) => !recent.has(d.id));
    let picked = shuffleTake(fresh, n);
    if (picked.length < n) picked = picked.concat(shuffleTake(cands.filter((d) => !picked.includes(d)), n - picked.length));
    for (const c of picked) {
      if (!used.has(c.id)) {
        used.add(c.id);
        out.push(c);
      }
    }
  };

  if (MAIN_MEALS.includes(meal)) {
    take("#man", 1);
    take("#rau", 1);
    take("#trangmieng", 1);
  } else {
    const cands = listDishes({});
    const fresh = cands.filter((d) => !recent.has(d.id));
    const picked = fresh.length >= 2 ? shuffleTake(fresh, 2) : shuffleTake(cands, 2);
    for (const c of picked) {
      used.add(c.id);
      out.push(c);
    }
  }

  return {
    date,
    mealTime: meal,
    avoidDays,
    dishes: out.map((d) => ({ id: d.id, name: d.name, tags: d.tags, tagList: d.tagList })),
    note: out.length ? "" : "Kho món chưa đủ để gợi ý — hãy thêm món có tag #man/#rau/#trangmieng.",
  };
}

/** Distinct dates that have at least one menu, newest first. */
export function listMenuDates({ from = null, to = null, limit = 400 } = {}) {
  const d = getDb();
  const where = [];
  const params = [];
  if (from) {
    where.push("date >= ?");
    params.push(String(from));
  }
  if (to) {
    where.push("date <= ?");
    params.push(String(to));
  }
  const sql =
    "SELECT DISTINCT date FROM menus" +
    (where.length ? " WHERE " + where.join(" AND ") : "") +
    " ORDER BY date DESC LIMIT ?";
  return d.prepare(sql).all(...params, Math.max(1, Math.min(1000, limit))).map((r) => r.date);
}

// ---- resolved day (dishes + effective ingredients + warnings) --------------

/**
 * For a menu, resolve every dish with its EFFECTIVE ingredients: the per-meal
 * override (menu_ingredients) when present, else the dish's own ingredients.
 * Adds tag-coverage warnings for main meals (Trưa/Chiều).
 */
export function resolveMenu(menu) {
  if (!menu) return null;
  const overrides = getMenuIngredients(menu.id);
  const dishes = [];
  const allTags = new Set();
  for (const dishId of menu.dishIds) {
    const dish = getDish(dishId, { withIngredients: true });
    if (!dish) continue;
    for (const t of dish.tagList) allTags.add(t);
    const ov = overrides[dishId];
    const ingredients =
      Array.isArray(ov) && ov.length
        ? ov.map((o) => ({ name: o.ingredientName, quantity: o.quantity, note: o.note }))
        : dish.ingredients.map((i) => ({ name: i.name, quantity: i.quantity, note: i.note }));
    dishes.push({
      id: dish.id,
      name: dish.name,
      cookingMethod: dish.cookingMethod,
      note: dish.note,
      tags: dish.tags,
      tagList: dish.tagList,
      ingredients,
      overridden: Array.isArray(ov) && ov.length > 0,
    });
  }
  const warnings = [];
  if (MAIN_MEALS.includes(menu.mealTime)) {
    for (const req of REQUIRED_TAGS) {
      if (!allTags.has(req)) warnings.push(req);
    }
  }
  return {
    id: menu.id,
    date: menu.date,
    mealTime: menu.mealTime,
    note: menu.note,
    dishes,
    warnings, // missing required tags, e.g. ["#rau"]
  };
}

export function getResolvedDay(date) {
  return getMenusForDate(date).map(resolveMenu);
}

// ---- weekly grid -----------------------------------------------------------

function ymd(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
/** The Monday-based 7-day window containing `date`. */
export function weekRange(date) {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(String(date)) ? new Date(date + "T00:00:00") : new Date();
  const dow = (base.getDay() + 6) % 7; // 0 = Monday
  const monday = new Date(base);
  monday.setDate(base.getDate() - dow);
  const days = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    days.push(ymd(d));
  }
  return days;
}

/** Week overview: each day -> each meal -> dish names (no ingredient detail). */
export function getWeek(date) {
  const days = weekRange(date);
  const result = [];
  for (const day of days) {
    const meals = {};
    for (const menu of getMenusForDate(day)) {
      meals[menu.mealTime] = menu.dishIds
        .map((id) => getDish(id, { withIngredients: false }))
        .filter(Boolean)
        .map((d) => d.name);
    }
    result.push({ date: day, meals });
  }
  return { from: days[0], to: days[6], days: result };
}

// ===========================================================================
// FEEDBACKS
// ===========================================================================

function mapFeedback(row, sessionUserId = null) {
  if (!row) return null;
  return {
    id: row.id,
    date: row.date,
    mealTime: row.meal_time || "",
    dishId: row.dish_id,
    dishName: row.dish_name || "",
    userId: row.user_id,
    username: row.username || "",
    content: row.content,
    createdAt: row.created_at || 0,
    updatedAt: row.updated_at || 0,
    mine: sessionUserId != null && Number(row.user_id) === Number(sessionUserId),
  };
}

/** One feedback per (dish, user, date) — upsert on the unique key. */
export function upsertFeedback({ date, mealTime = "", dishId, dishName = "", userId, content }) {
  const d = getDb();
  const text = String(content || "").trim();
  if (!text) throw new Error("Nội dung góp ý không được để trống");
  d.prepare(
    `INSERT INTO menu_feedbacks (date, meal_time, dish_id, dish_name, user_id, content, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(dish_id, user_id, date) DO UPDATE SET
       content = excluded.content,
       meal_time = excluded.meal_time,
       dish_name = excluded.dish_name,
       updated_at = excluded.updated_at`
  ).run(String(date), String(mealTime || ""), Number(dishId), String(dishName || ""), Number(userId), text, now(), now());
  return d
    .prepare(
      `SELECT f.*, u.username FROM menu_feedbacks f
       LEFT JOIN users u ON u.id = f.user_id
       WHERE f.dish_id = ? AND f.user_id = ? AND f.date = ?`
    )
    .get(Number(dishId), Number(userId), String(date));
}

export function updateFeedback(id, userId, content) {
  const d = getDb();
  const text = String(content || "").trim();
  if (!text) throw new Error("Nội dung góp ý không được để trống");
  const res = d
    .prepare("UPDATE menu_feedbacks SET content = ?, updated_at = ? WHERE id = ? AND user_id = ?")
    .run(text, now(), Number(id), Number(userId));
  return res.changes > 0;
}

/** Owner deletes their own feedback. */
export function deleteFeedback(id, userId) {
  const d = getDb();
  return (
    d.prepare("DELETE FROM menu_feedbacks WHERE id = ? AND user_id = ?").run(Number(id), Number(userId)).changes > 0
  );
}

export function listFeedbacks({ date = null, page = 1, pageSize = 20, sessionUserId = null } = {}) {
  const d = getDb();
  const where = [];
  const params = [];
  if (date) {
    where.push("f.date = ?");
    params.push(String(date));
  }
  const whereSql = where.length ? " WHERE " + where.join(" AND ") : "";
  const total = d.prepare(`SELECT COUNT(*) AS c FROM menu_feedbacks f${whereSql}`).get(...params)?.c ?? 0;
  const size = Math.max(1, Math.min(100, Number(pageSize) || 20));
  const p = Math.max(1, Number(page) || 1);
  const rows = d
    .prepare(
      `SELECT f.*, u.username FROM menu_feedbacks f
       LEFT JOIN users u ON u.id = f.user_id
       ${whereSql}
       ORDER BY f.created_at DESC, f.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(...params, size, (p - 1) * size);
  return {
    feedbacks: rows.map((r) => mapFeedback(r, sessionUserId)),
    total,
    page: p,
    pageSize: size,
    pages: Math.max(1, Math.ceil(total / size)),
  };
}

/** All feedbacks for a given date, grouped per dish (for the day view). */
export function feedbacksForDate(date, sessionUserId = null) {
  const d = getDb();
  const rows = d
    .prepare(
      `SELECT f.*, u.username FROM menu_feedbacks f
       LEFT JOIN users u ON u.id = f.user_id
       WHERE f.date = ?
       ORDER BY f.created_at ASC`
    )
    .all(String(date));
  const byDish = {};
  for (const r of rows) (byDish[r.dish_id] ||= []).push(mapFeedback(r, sessionUserId));
  return byDish;
}

// ===========================================================================
// CONFIRMATIONS (one-way: "I've seen the menu for date X")
// ===========================================================================

export function confirmDay(date, userId) {
  const d = getDb();
  d.prepare(
    "INSERT OR IGNORE INTO menu_confirmations (date, user_id, created_at) VALUES (?, ?, ?)"
  ).run(String(date), Number(userId), now());
  return true;
}

export function hasConfirmed(date, userId) {
  const d = getDb();
  return !!d
    .prepare("SELECT 1 FROM menu_confirmations WHERE date = ? AND user_id = ?")
    .get(String(date), Number(userId));
}

export function confirmationsForDate(date) {
  const d = getDb();
  return d
    .prepare(
      `SELECT c.user_id AS userId, u.username AS username, c.created_at AS createdAt
       FROM menu_confirmations c LEFT JOIN users u ON u.id = c.user_id
       WHERE c.date = ? ORDER BY c.created_at ASC`
    )
    .all(String(date));
}

// ===========================================================================
// STATS
// ===========================================================================

/** Top dishes by appearance count across all menus (counted via dish_ids JSON). */
export function topDishes(limit = 10) {
  const d = getDb();
  const rows = d.prepare("SELECT dish_ids FROM menus").all();
  const counts = new Map();
  for (const r of rows) {
    for (const id of parseDishIds(r.dish_ids)) counts.set(id, (counts.get(id) || 0) + 1);
  }
  const ids = [...counts.keys()];
  if (!ids.length) return [];
  const nameById = new Map();
  const placeholders = ids.map(() => "?").join(",");
  for (const row of d.prepare(`SELECT id, name FROM dishes WHERE id IN (${placeholders})`).all(...ids)) {
    nameById.set(row.id, row.name);
  }
  return [...counts.entries()]
    .map(([id, count]) => ({ id, name: nameById.get(id) || `#${id} (đã xoá)`, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, Math.max(1, Math.min(100, limit)));
}

/** Most-used tags across the dish pool. */
export function popularTags(limit = 15) {
  const d = getDb();
  const rows = d.prepare("SELECT tags FROM dishes").all();
  const counts = new Map();
  for (const r of rows) {
    for (const t of parseTags(r.tags)) counts.set(t, (counts.get(t) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, Math.max(1, Math.min(100, limit)));
}

export function menuSummary() {
  const d = getDb();
  return {
    dishes: d.prepare("SELECT COUNT(*) AS c FROM dishes").get()?.c ?? 0,
    menus: d.prepare("SELECT COUNT(*) AS c FROM menus").get()?.c ?? 0,
    days: d.prepare("SELECT COUNT(DISTINCT date) AS c FROM menus").get()?.c ?? 0,
    feedbacks: d.prepare("SELECT COUNT(*) AS c FROM menu_feedbacks").get()?.c ?? 0,
  };
}

// ===========================================================================
// CHAT-AGENT CONFIG (singleton row id=1)
// ===========================================================================

const DEFAULT_AGENT_TOPICS = "Trao đổi về thực đơn, nấu ăn và dinh dưỡng";

export function getMenuAgentConfig() {
  const d = getDb();
  const row = d.prepare("SELECT * FROM menu_agent_config WHERE id = 1").get();
  if (!row) {
    return { enabled: false, groupId: "", senderIds: [], topics: DEFAULT_AGENT_TOPICS, soul: "", updatedAt: 0 };
  }
  let senderIds = [];
  try {
    const arr = JSON.parse(row.sender_ids || "[]");
    senderIds = Array.isArray(arr) ? arr.map(String).filter(Boolean) : [];
  } catch {
    senderIds = [];
  }
  return {
    enabled: row.enabled === 1,
    groupId: row.group_id || "",
    senderIds,
    topics: row.topics || DEFAULT_AGENT_TOPICS,
    soul: row.soul || "",
    engine: row.engine || "opencode",
    apiKey: row.api_key || "",
    model: row.model || "google/gemini-2.5-flash",
    updatedAt: row.updated_at || 0,
  };
}

// ===========================================================================
// AGENT MENU OPS — positional-arg dispatcher used by agent-workspace/menu.mjs
// (called via the server's internal endpoint). Returns compact JSON-able data.
// ===========================================================================

const AGENT_DOW = ["Chủ nhật", "Thứ 2", "Thứ 3", "Thứ 4", "Thứ 5", "Thứ 6", "Thứ 7"];
function agentToday() {
  return ymd(new Date());
}
function agentWeekday(dt) {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(dt) ? new Date(dt + "T00:00:00") : new Date();
  return AGENT_DOW[d.getDay()];
}
function agentNormMeal(s) {
  const x = String(s || "").toLowerCase().trim();
  if (x.includes("sáng") || x === "sang") return "Sáng";
  if (x.includes("trưa") || x === "trua") return "Trưa";
  if (x.includes("chiều") || x.includes("tối") || x === "chieu" || x === "toi") return "Chiều";
  return s;
}
function agentCompactDay(meals) {
  return (meals || []).map((m) => ({
    bua: m.mealTime,
    thieu_nhom: m.warnings,
    note: m.note || undefined,
    mon: m.dishes.map((d) => ({
      id: d.id,
      ten: d.name,
      tags: d.tagList,
      nguyen_lieu: d.ingredients.map((i) => i.name + (i.quantity ? ` (${i.quantity})` : "")),
    })),
  }));
}

export function agentMenuOp(op, args = []) {
  const a = Array.isArray(args) ? args : [];
  switch (String(op || "").toLowerCase()) {
    case "today":
      return { date: agentToday(), thu: agentWeekday(agentToday()) };
    case "day": {
      const date = /^\d{4}-\d{2}-\d{2}$/.test(a[0]) ? a[0] : agentToday();
      const meals = getResolvedDay(date);
      return { date, thu: agentWeekday(date), trong: meals.length === 0, bua: agentCompactDay(meals) };
    }
    case "week": {
      const date = /^\d{4}-\d{2}-\d{2}$/.test(a[0]) ? a[0] : agentToday();
      const w = getWeek(date);
      return { tu: w.from, den: w.to, ngay: w.days.map((d) => ({ date: d.date, thu: agentWeekday(d.date), bua: d.meals })) };
    }
    case "search": {
      const q = a.join(" ");
      return { ket_qua: searchDishes(q, 40).map((d) => ({ id: d.id, ten: d.name, tags: d.tagList })) };
    }
    case "suggest": {
      const date = a[0];
      const meal = agentNormMeal(a[1]);
      const s = suggestMeal({ date, mealTime: meal, avoidDays: Number(a[2]) || 14 });
      return { date: s.date, bua: s.mealTime, goi_y: s.dishes.map((d) => ({ id: d.id, ten: d.name, tags: d.tagList })), ghi_chu: s.note || "Chỉ gợi ý — lưu bằng op save khi user đồng ý." };
    }
    case "recent": {
      const days = Number(a[0]) || 14;
      const ids = recentDishIds(days);
      return { so_ngay: days, mon: ids.map((id) => getDish(id, { withIngredients: false })).filter(Boolean).map((d) => ({ id: d.id, ten: d.name })) };
    }
    case "top":
      return { top: topDishes(10) };
    case "save": {
      const date = a[0];
      const meal = agentNormMeal(a[1]);
      const ids = String(a[2] || "").split(/[,\s]+/).map(Number).filter((n) => Number.isFinite(n));
      const note = a.slice(3).join(" ");
      const saved = saveMenu({ date, mealTime: meal, dishIds: ids, note });
      const resolved = resolveMenu(saved);
      return { ok: true, date: saved.date, bua: saved.mealTime, so_mon: ids.length, thieu_nhom: resolved.warnings, mon: resolved.dishes.map((d) => d.name) };
    }
    case "create": {
      const dish = createDish({ name: a[0], tags: a[1] || "", cookingMethod: a[2] || "" });
      return { ok: true, id: dish.id, ten: dish.name, tags: dish.tagList };
    }
    case "delete": {
      const date = a[0];
      const meal = agentNormMeal(a[1]);
      const ok = deleteMenuByDateMeal(date, meal);
      return { ok, date, bua: meal, msg: ok ? "Đã xoá bữa" : "Không có bữa để xoá" };
    }
    default:
      return { error: "op không hỗ trợ: " + op };
  }
}

export function saveMenuAgentConfig({
  enabled = false,
  groupId = "",
  senderIds = [],
  topics = "",
  soul = "",
  engine,
  apiKey,
  model,
}) {
  const d = getDb();
  const ids = JSON.stringify(Array.isArray(senderIds) ? senderIds.map(String).filter(Boolean) : []);
  // engine/apiKey/model are optional: COALESCE keeps the stored value when undefined,
  // so the UI can save group/soul without resending the LLM key every time.
  d.prepare(
    `UPDATE menu_agent_config
       SET enabled = ?, group_id = ?, sender_ids = ?, topics = ?, soul = ?,
           engine = COALESCE(?, engine),
           api_key = COALESCE(?, api_key),
           model = COALESCE(?, model),
           updated_at = ?
     WHERE id = 1`
  ).run(
    enabled ? 1 : 0,
    String(groupId || "").trim(),
    ids,
    String(topics || "").trim() || DEFAULT_AGENT_TOPICS,
    String(soul || "").trim(),
    engine == null ? null : String(engine),
    apiKey == null ? null : String(apiKey).trim(),
    model == null ? null : String(model).trim(),
    now()
  );
  return getMenuAgentConfig();
}
