// Loky Food — Express route registrars for the menu-management module.
//
// Split in two so server.js can mount each on the correct side of the auth gate:
//   registerPublicMenuRoutes(app)  -> read-only cook view (NO login required)
//   registerMenuRoutes(app)        -> full CRUD (behind the existing session gate)
//
// Auth is intentionally NOT reimplemented here: the protected routes rely on the
// app's existing session middleware (account + OTP + Tailscale VPN). They simply
// read req.session.user, which the gate in server.js guarantees is present.

import * as menu from "./menu-db.js";
import { getAiChatConfig } from "./db.js";
import { refreshConfig as refreshAgentConfig } from "./menu-agent.js";

/** Server-local today as yyyy-mm-dd (drives the `act=today` shortcut). */
function todayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function isValidDate(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
}

// ===========================================================================
// PUBLIC — mounted BEFORE the auth gate. Read-only menu + ingredients only.
// ===========================================================================

export function registerPublicMenuRoutes(app) {
  // `act=today` shortcut: redirect to the cook page for the server's today.
  app.get("/menu-today", (req, res) => {
    res.redirect("/menu-view.html?date=" + todayStr());
  });

  // Resolved menu for one day (Sáng/Trưa/Chiều + effective ingredients).
  app.get("/api/public/menu/day", (req, res) => {
    try {
      const date = isValidDate(req.query.date) ? String(req.query.date) : todayStr();
      res.json({ date, today: todayStr(), meals: menu.getResolvedDay(date) });
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err), meals: [] });
    }
  });

  // Weekly overview grid for the week containing `date`.
  app.get("/api/public/menu/week", (req, res) => {
    try {
      const date = isValidDate(req.query.date) ? String(req.query.date) : todayStr();
      res.json({ today: todayStr(), ...menu.getWeek(date) });
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err), days: [] });
    }
  });
}

// ===========================================================================
// PROTECTED — mounted AFTER the auth gate. Full CRUD + feedback + confirm.
// ===========================================================================

export function registerMenuRoutes(app) {
  const uid = (req) => req.session.user.id;

  // ---- dishes --------------------------------------------------------------

  app.get("/api/menu/dishes", (req, res) => {
    try {
      res.json({ dishes: menu.listDishes({ q: req.query.q || "", tag: req.query.tag || "" }) });
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err), dishes: [] });
    }
  });

  app.get("/api/menu/dishes/search", (req, res) => {
    try {
      res.json({ dishes: menu.searchDishes(req.query.q || "", Number(req.query.limit) || 30) });
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err), dishes: [] });
    }
  });

  app.get("/api/menu/dishes/:id", (req, res) => {
    const dish = menu.getDish(req.params.id);
    if (!dish) return res.status(404).json({ error: "Không tìm thấy món" });
    res.json({ dish });
  });

  app.post("/api/menu/dishes", (req, res) => {
    try {
      const dish = menu.createDish({
        name: req.body?.name,
        cookingMethod: req.body?.cookingMethod,
        note: req.body?.note,
        tags: req.body?.tags,
        ingredients: req.body?.ingredients,
      });
      res.status(201).json({ ok: true, dish });
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || String(err) });
    }
  });

  app.put("/api/menu/dishes/:id", (req, res) => {
    try {
      const dish = menu.updateDish(req.params.id, {
        name: req.body?.name,
        cookingMethod: req.body?.cookingMethod,
        note: req.body?.note,
        tags: req.body?.tags,
        ingredients: req.body?.ingredients,
      });
      if (!dish) return res.status(404).json({ ok: false, error: "Không tìm thấy món" });
      res.json({ ok: true, dish });
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || String(err) });
    }
  });

  app.delete("/api/menu/dishes/:id", (req, res) => {
    try {
      res.json({ ok: menu.deleteDish(req.params.id) });
    } catch (err) {
      res.status(500).json({ ok: false, error: err?.message || String(err) });
    }
  });

  // ---- menus ---------------------------------------------------------------

  // Distinct dates with menus (admin calendar). `range` = number of days ahead,
  // or "all" for every date that has data.
  app.get("/api/menu/dates", (req, res) => {
    try {
      const range = String(req.query.range || "all");
      let from = null;
      let to = null;
      if (range !== "all") {
        const days = Math.max(1, Number(range) || 7);
        const today = new Date();
        const pad = (n) => String(n).padStart(2, "0");
        const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        const end = new Date(today);
        end.setDate(today.getDate() + days);
        from = fmt(today);
        to = fmt(end);
      }
      const dates = menu.listMenuDates({ from, to });
      res.json({ dates, days: dates.map((d) => ({ date: d, meals: menu.getMenusForDate(d) })) });
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err), dates: [] });
    }
  });

  // Resolved day for the in-app viewer: menu + ingredients + feedbacks + my-confirm.
  app.get("/api/menu/day", (req, res) => {
    try {
      const date = isValidDate(req.query.date) ? String(req.query.date) : null;
      if (!date) return res.status(400).json({ error: "Thiếu hoặc sai ngày" });
      res.json({
        date,
        meals: menu.getResolvedDay(date),
        feedbacks: menu.feedbacksForDate(date, uid(req)),
        confirmed: menu.hasConfirmed(date, uid(req)),
        confirmations: menu.confirmationsForDate(date),
      });
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err), meals: [] });
    }
  });

  app.get("/api/menu/week", (req, res) => {
    try {
      const date = isValidDate(req.query.date) ? String(req.query.date) : null;
      if (!date) return res.status(400).json({ error: "Thiếu hoặc sai ngày" });
      res.json(menu.getWeek(date));
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err), days: [] });
    }
  });

  // Raw menu + override-ingredient map (for the edit form).
  app.get("/api/menu/menus/:id", (req, res) => {
    const m = menu.getMenu(req.params.id);
    if (!m) return res.status(404).json({ error: "Không tìm thấy bữa" });
    res.json({ menu: m, menuIngredients: menu.getMenuIngredients(m.id) });
  });

  // Create / upsert a meal by (date, meal_time).
  app.post("/api/menu/menus", (req, res) => {
    try {
      const saved = menu.saveMenu({
        date: req.body?.date,
        mealTime: req.body?.mealTime,
        dishIds: req.body?.dishIds,
        note: req.body?.note,
        menuIngredients: req.body?.menuIngredients ?? null,
      });
      res.status(201).json({ ok: true, menu: saved });
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || String(err) });
    }
  });

  app.put("/api/menu/menus/:id", (req, res) => {
    try {
      const saved = menu.updateMenuById(req.params.id, {
        date: req.body?.date,
        mealTime: req.body?.mealTime,
        dishIds: req.body?.dishIds,
        note: req.body?.note,
        menuIngredients: req.body?.menuIngredients ?? null,
      });
      if (!saved) return res.status(404).json({ ok: false, error: "Không tìm thấy bữa" });
      res.json({ ok: true, menu: saved });
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || String(err) });
    }
  });

  app.delete("/api/menu/menus/:id", (req, res) => {
    try {
      res.json({ ok: menu.deleteMenu(req.params.id) });
    } catch (err) {
      res.status(500).json({ ok: false, error: err?.message || String(err) });
    }
  });

  // ---- feedbacks -----------------------------------------------------------

  app.get("/api/menu/feedbacks", (req, res) => {
    try {
      const data = menu.listFeedbacks({
        date: isValidDate(req.query.date) ? String(req.query.date) : null,
        page: Number(req.query.page) || 1,
        pageSize: Number(req.query.pageSize) || 20,
        sessionUserId: uid(req),
      });
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err), feedbacks: [] });
    }
  });

  app.post("/api/menu/feedbacks", (req, res) => {
    try {
      if (!req.body?.dishId) return res.status(400).json({ ok: false, error: "Thiếu món" });
      if (!isValidDate(req.body?.date)) return res.status(400).json({ ok: false, error: "Thiếu/sai ngày" });
      const fb = menu.upsertFeedback({
        date: req.body.date,
        mealTime: req.body?.mealTime,
        dishId: req.body.dishId,
        dishName: req.body?.dishName,
        userId: uid(req),
        content: req.body?.content,
      });
      res.status(201).json({ ok: true, feedback: fb });
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || String(err) });
    }
  });

  app.put("/api/menu/feedbacks/:id", (req, res) => {
    try {
      const ok = menu.updateFeedback(req.params.id, uid(req), req.body?.content);
      if (!ok) return res.status(404).json({ ok: false, error: "Không tìm thấy hoặc không phải góp ý của bạn" });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || String(err) });
    }
  });

  app.delete("/api/menu/feedbacks/:id", (req, res) => {
    try {
      const ok = menu.deleteFeedback(req.params.id, uid(req));
      res.json({ ok });
    } catch (err) {
      res.status(500).json({ ok: false, error: err?.message || String(err) });
    }
  });

  // ---- confirmations -------------------------------------------------------

  app.get("/api/menu/confirm", (req, res) => {
    const date = isValidDate(req.query.date) ? String(req.query.date) : null;
    if (!date) return res.status(400).json({ error: "Thiếu/sai ngày" });
    res.json({ date, confirmed: menu.hasConfirmed(date, uid(req)), confirmations: menu.confirmationsForDate(date) });
  });

  app.post("/api/menu/confirm", (req, res) => {
    try {
      if (!isValidDate(req.body?.date)) return res.status(400).json({ ok: false, error: "Thiếu/sai ngày" });
      menu.confirmDay(req.body.date, uid(req));
      res.json({ ok: true, confirmations: menu.confirmationsForDate(req.body.date) });
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || String(err) });
    }
  });

  // ---- stats ---------------------------------------------------------------

  app.get("/api/menu/stats", (req, res) => {
    try {
      res.json({
        summary: menu.menuSummary(),
        top: menu.topDishes(Number(req.query.limit) || 10),
        popularTags: menu.popularTags(15),
      });
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err) });
    }
  });

  app.get("/api/menu/popular-tags", (req, res) => {
    res.json({ tags: menu.popularTags(Number(req.query.limit) || 15) });
  });

  // ---- chat agent config ---------------------------------------------------

  // Never leak the raw LLM key back to the browser — expose only hasApiKey + preview.
  function safeAgentConfig(cfg) {
    const { apiKey, ...rest } = cfg;
    return { ...rest, hasApiKey: !!apiKey, apiKeyPreview: apiKey ? apiKey.slice(0, 6) + "…" : "" };
  }

  app.get("/api/menu/agent-config", (req, res) => {
    try {
      const cfg = menu.getMenuAgentConfig();
      const groqKey = String(getAiChatConfig()?.groqApiKey || "").trim();
      const llmReady =
        cfg.engine === "opencode"
          ? !!String(cfg.apiKey || "").trim()
          : groqKey.startsWith("gsk_") && groqKey.length >= 20;
      res.json({ config: safeAgentConfig(cfg), llmReady });
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err) });
    }
  });

  app.put("/api/menu/agent-config", (req, res) => {
    try {
      const b = req.body || {};
      const apiKeyRaw = typeof b.apiKey === "string" ? b.apiKey.trim() : "";
      const config = menu.saveMenuAgentConfig({
        enabled: b.enabled === true,
        groupId: String(b.groupId || "").trim(),
        senderIds: Array.isArray(b.senderIds) ? b.senderIds.map(String).filter(Boolean) : [],
        topics: String(b.topics || "").trim(),
        soul: String(b.soul || "").trim(),
        engine: b.engine === "groq" ? "groq" : "opencode",
        // only overwrite the stored key when a new non-empty one is sent
        apiKey: apiKeyRaw ? apiKeyRaw : undefined,
        model: typeof b.model === "string" && b.model.trim() ? b.model.trim() : undefined,
      });
      refreshAgentConfig(); // hot-reload config + reset opencode serve/session
      res.json({ ok: true, config: safeAgentConfig(config) });
    } catch (err) {
      res.status(500).json({ ok: false, error: err?.message || String(err) });
    }
  });
}
