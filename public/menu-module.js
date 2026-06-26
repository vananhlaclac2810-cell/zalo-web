// Loky Food — in-app menu-management module.
//
// Self-contained: rendered into #module-menu, exposes window.MenuModule.ensure()
// which app.js calls the first time the "Quản lý thực đơn" sidebar item is opened.
// Auth is provided by the host app (session gate); this module only consumes the
// already-authenticated /api/menu/* endpoints.
(() => {
  "use strict";

  const MEALS = ["Sáng", "Trưa", "Chiều"];
  const DOW = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"];
  const TAG_LABELS = {
    "#man": "Mặn",
    "#rau": "Rau",
    "#trangmieng": "Tráng miệng",
    "#embe": "Em bé",
    "#ba": "Riêng",
  };

  let inited = false;
  let root = null;
  let me = null; // { id, username }
  const state = { tab: "menu", date: todayStr(), feedPage: 1 };

  // ---- tiny helpers --------------------------------------------------------

  function todayStr(d = new Date()) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  function pad(n) {
    return String(n).padStart(2, "0");
  }
  function esc(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function shiftDate(ymd, days) {
    const d = new Date(ymd + "T00:00:00");
    d.setDate(d.getDate() + days);
    return todayStr(d);
  }
  function fmtDateVi(ymd) {
    const d = new Date(ymd + "T00:00:00");
    return `${DOW[d.getDay()]}, ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
  }
  function fmtEpoch(sec) {
    const d = new Date((Number(sec) || 0) * 1000);
    return `${pad(d.getHours())}:${pad(d.getMinutes())} ${pad(d.getDate())}/${pad(d.getMonth() + 1)}`;
  }
  function toast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add("hidden"), 2600);
  }
  function debounce(fn, ms) {
    let t;
    return (...a) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...a), ms);
    };
  }
  async function api(method, path, body) {
    const opts = { method, headers: {} };
    if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    let data = {};
    try {
      data = await res.json();
    } catch {
      /* non-json */
    }
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || data.message || `Lỗi máy chủ (${res.status})`);
    }
    return data;
  }

  function tagChip(tag) {
    const t = String(tag || "");
    const label = TAG_LABELS[t] || t.replace(/^#/, "");
    const known = TAG_LABELS[t] ? " known" : "";
    return `<span class="mn-tag${known}">${esc(label)}</span>`;
  }

  // ---- generic modal -------------------------------------------------------

  function openModal(title, { wide = false } = {}) {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay mn-modal-overlay";
    overlay.innerHTML = `
      <div class="modal mn-modal${wide ? " mn-modal-wide" : ""}">
        <header class="modal-header">
          <h2>${esc(title)}</h2>
          <button class="icon-btn mn-modal-close" title="Đóng">✕</button>
        </header>
        <div class="mn-modal-body"></div>
      </div>`;
    document.body.appendChild(overlay);
    const body = overlay.querySelector(".mn-modal-body");
    const close = () => overlay.remove();
    overlay.querySelector(".mn-modal-close").addEventListener("click", close);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });
    return { overlay, body, close };
  }

  // =========================================================================
  // shell
  // =========================================================================
  const TABS = [
    { id: "menu", label: "📅 Thực đơn" },
    { id: "dishes", label: "🍽️ Kho món" },
    { id: "week", label: "🗓️ Lưới tuần" },
    { id: "feedbacks", label: "💬 Góp ý" },
    { id: "stats", label: "📊 Thống kê" },
    { id: "agent", label: "🤖 Agent" },
  ];

  function buildShell() {
    root.innerHTML = `
      <div class="mn-pane">
        <header class="mn-topbar">
          <div class="mn-brand">🍲 <b>Loky Food</b> — Quản lý thực đơn</div>
          <a class="mn-link-cook" href="/menu-today" target="_blank" rel="noopener">🔗 Trang người nấu</a>
        </header>
        <nav class="mn-tabs"></nav>
        <div class="mn-content"></div>
      </div>`;
    const tabsEl = root.querySelector(".mn-tabs");
    for (const t of TABS) {
      const b = document.createElement("button");
      b.className = "mn-tab";
      b.dataset.tab = t.id;
      b.innerHTML = t.label;
      b.addEventListener("click", () => selectTab(t.id));
      tabsEl.appendChild(b);
    }
  }

  function selectTab(id) {
    state.tab = id;
    for (const b of root.querySelectorAll(".mn-tab")) b.classList.toggle("active", b.dataset.tab === id);
    const c = root.querySelector(".mn-content");
    c.replaceChildren();
    if (id === "menu") renderMenuTab(c);
    else if (id === "dishes") renderDishesTab(c);
    else if (id === "week") renderWeekTab(c);
    else if (id === "feedbacks") renderFeedbacksTab(c);
    else if (id === "stats") renderStatsTab(c);
    else if (id === "agent") renderAgentTab(c);
  }

  // =========================================================================
  // TAB: Thực đơn (day viewer + create/edit + feedback + confirm)
  // =========================================================================
  function renderMenuTab(container) {
    container.innerHTML = `
      <div class="mn-daybar">
        <button class="btn-secondary mn-day-prev">◀</button>
        <input type="date" class="mn-date-input" value="${esc(state.date)}" />
        <button class="btn-secondary mn-day-next">▶</button>
        <button class="btn-secondary mn-day-today">Hôm nay</button>
        <span class="mn-day-label"></span>
      </div>
      <div class="mn-day-body"></div>`;

    const input = container.querySelector(".mn-date-input");
    const label = container.querySelector(".mn-day-label");
    const bodyEl = container.querySelector(".mn-day-body");

    const reload = async () => {
      input.value = state.date;
      label.textContent = fmtDateVi(state.date);
      bodyEl.innerHTML = '<div class="mn-loading">Đang tải…</div>';
      try {
        const data = await api("GET", "/api/menu/day?date=" + state.date);
        renderDay(bodyEl, data);
      } catch (err) {
        bodyEl.innerHTML = `<div class="mn-error">${esc(err.message)}</div>`;
      }
    };

    container.querySelector(".mn-day-prev").addEventListener("click", () => {
      state.date = shiftDate(state.date, -1);
      reload();
    });
    container.querySelector(".mn-day-next").addEventListener("click", () => {
      state.date = shiftDate(state.date, 1);
      reload();
    });
    container.querySelector(".mn-day-today").addEventListener("click", () => {
      state.date = todayStr();
      reload();
    });
    input.addEventListener("change", () => {
      if (/^\d{4}-\d{2}-\d{2}$/.test(input.value)) {
        state.date = input.value;
        reload();
      }
    });
    reload();
  }

  function renderDay(bodyEl, data) {
    bodyEl.replaceChildren();
    const meals = data.meals || [];
    const fbByDish = data.feedbacks || {};
    const byMeal = {};
    for (const m of meals) byMeal[m.mealTime] = m;

    for (const mealName of MEALS) {
      const meal = byMeal[mealName];
      const card = document.createElement("div");
      card.className = "mn-meal";

      const head = document.createElement("div");
      head.className = "mn-meal-head";
      const warnHtml =
        meal && meal.warnings && meal.warnings.length
          ? `<span class="mn-warn" title="Thiếu nhóm món">⚠️ Thiếu ${meal.warnings.map((w) => esc(TAG_LABELS[w] || w)).join(", ")}</span>`
          : "";
      head.innerHTML = `<h3>${esc(mealName)} ${warnHtml}</h3>`;

      const actions = document.createElement("div");
      actions.className = "mn-meal-actions";
      if (meal) {
        const edit = mkBtn("Sửa bữa", "btn-secondary", () => openMenuEditor({ date: state.date, mealTime: mealName, menuId: meal.id }));
        const del = mkBtn("Xoá", "btn-secondary mn-danger", async () => {
          if (!confirm(`Xoá bữa ${mealName} ngày ${state.date}?`)) return;
          await api("DELETE", "/api/menu/menus/" + meal.id);
          toast("Đã xoá bữa.");
          selectTab("menu");
        });
        actions.append(edit, del);
      } else {
        actions.append(mkBtn("＋ Lên thực đơn", "btn-primary", () => openMenuEditor({ date: state.date, mealTime: mealName })));
      }
      head.appendChild(actions);
      card.appendChild(head);

      if (!meal) {
        const empty = document.createElement("div");
        empty.className = "mn-meal-empty";
        empty.textContent = "Chưa có món.";
        card.appendChild(empty);
      } else {
        if (meal.note) {
          const note = document.createElement("div");
          note.className = "mn-meal-note";
          note.textContent = "📝 " + meal.note;
          card.appendChild(note);
        }
        for (const dish of meal.dishes) {
          card.appendChild(renderDishBlock(dish, mealName, fbByDish[dish.id] || []));
        }
      }
      bodyEl.appendChild(card);
    }

    // confirmation strip
    const confirmWrap = document.createElement("div");
    confirmWrap.className = "mn-confirm";
    const names = (data.confirmations || []).map((c) => c.username || ("#" + c.userId));
    confirmWrap.innerHTML = `<span class="mn-confirm-list">${
      names.length ? "✅ Đã xem: " + names.map(esc).join(", ") : "Chưa ai xác nhận đã xem."
    }</span>`;
    const cbtn = document.createElement("button");
    if (data.confirmed) {
      cbtn.className = "btn-secondary";
      cbtn.disabled = true;
      cbtn.textContent = "✓ Bạn đã xác nhận";
    } else {
      cbtn.className = "btn-primary";
      cbtn.textContent = "Xác nhận đã xem thực đơn";
      cbtn.addEventListener("click", async () => {
        cbtn.disabled = true;
        try {
          await api("POST", "/api/menu/confirm", { date: state.date });
          toast("Đã xác nhận.");
          selectTab("menu");
        } catch (err) {
          cbtn.disabled = false;
          toast(err.message);
        }
      });
    }
    confirmWrap.appendChild(cbtn);
    bodyEl.appendChild(confirmWrap);
  }

  function renderDishBlock(dish, mealName, feedbacks) {
    const block = document.createElement("div");
    block.className = "mn-dish";

    const title = document.createElement("div");
    title.className = "mn-dish-title";
    title.innerHTML = `<span class="mn-dish-name">${esc(dish.name)}</span> ${dish.tagList.map(tagChip).join(" ")}${
      dish.overridden ? '<span class="mn-ov" title="Định lượng riêng cho bữa này">✎ định lượng riêng</span>' : ""
    }`;
    block.appendChild(title);

    if (dish.ingredients && dish.ingredients.length) {
      const ul = document.createElement("ul");
      ul.className = "mn-ings";
      for (const ing of dish.ingredients) {
        const li = document.createElement("li");
        li.textContent = ing.name + (ing.quantity ? ` — ${ing.quantity}` : "") + (ing.note ? ` (${ing.note})` : "");
        ul.appendChild(li);
      }
      block.appendChild(ul);
    }
    if (dish.cookingMethod) {
      const cm = document.createElement("div");
      cm.className = "mn-dish-method";
      cm.textContent = "👩‍🍳 " + dish.cookingMethod;
      block.appendChild(cm);
    }

    // feedback area
    block.appendChild(renderFeedbackArea(dish, mealName, feedbacks));
    return block;
  }

  function renderFeedbackArea(dish, mealName, feedbacks) {
    const wrap = document.createElement("div");
    wrap.className = "mn-fb";

    const list = document.createElement("div");
    list.className = "mn-fb-list";
    const mine = feedbacks.find((f) => f.mine);
    for (const f of feedbacks) {
      const row = document.createElement("div");
      row.className = "mn-fb-item" + (f.mine ? " mine" : "");
      const who = document.createElement("span");
      who.className = "mn-fb-who";
      who.textContent = (f.username || "?") + ":";
      const txt = document.createElement("span");
      txt.className = "mn-fb-text";
      txt.textContent = f.content;
      row.append(who, txt);
      if (f.mine) {
        row.append(
          mkBtn("Xoá", "mn-mini mn-danger", async () => {
            await api("DELETE", "/api/menu/feedbacks/" + f.id);
            toast("Đã xoá góp ý.");
            selectTab("menu");
          })
        );
      }
      list.appendChild(row);
    }
    wrap.appendChild(list);

    // my input (create or edit)
    const form = document.createElement("div");
    form.className = "mn-fb-form";
    const ta = document.createElement("input");
    ta.type = "text";
    ta.className = "mn-fb-input";
    ta.placeholder = mine ? "Sửa góp ý của bạn…" : "Góp ý món này…";
    ta.value = mine ? mine.content : "";
    const send = mkBtn(mine ? "Cập nhật" : "Gửi", "btn-secondary mn-mini", async () => {
      const content = ta.value.trim();
      if (!content) return;
      try {
        await api("POST", "/api/menu/feedbacks", {
          date: state.date,
          mealTime: mealName,
          dishId: dish.id,
          dishName: dish.name,
          content,
        });
        toast("Đã lưu góp ý.");
        selectTab("menu");
      } catch (err) {
        toast(err.message);
      }
    });
    form.append(ta, send);
    wrap.appendChild(form);
    return wrap;
  }

  function mkBtn(label, cls, onClick) {
    const b = document.createElement("button");
    b.className = cls;
    b.textContent = label;
    b.addEventListener("click", onClick);
    return b;
  }

  // =========================================================================
  // Menu editor (create / edit a meal): AJAX dish search + quantity overrides
  // =========================================================================
  async function openMenuEditor({ date, mealTime, menuId = null }) {
    const m = openModal((menuId ? "Sửa bữa " : "Lên thực đơn — ") + mealTime + " · " + fmtDateVi(date), { wide: true });

    // selected: [{ id, name, tags }], overrides: { dishId: [{name,quantity,note}] }
    let selected = [];
    const overrides = {};
    let note = "";

    if (menuId) {
      try {
        const data = await api("GET", "/api/menu/menus/" + menuId);
        note = data.menu.note || "";
        const ids = data.menu.dishIds || [];
        const dishes = await Promise.all(ids.map((id) => api("GET", "/api/menu/dishes/" + id).then((r) => r.dish).catch(() => null)));
        selected = dishes.filter(Boolean).map((d) => ({ id: d.id, name: d.name, tags: d.tags, tagList: d.tagList }));
        for (const [dishId, rows] of Object.entries(data.menuIngredients || {})) {
          overrides[dishId] = rows.map((r) => ({ name: r.ingredientName, quantity: r.quantity, note: r.note }));
        }
      } catch (err) {
        m.body.innerHTML = `<div class="mn-error">${esc(err.message)}</div>`;
        return;
      }
    }

    m.body.innerHTML = `
      <div class="mn-editor">
        <div class="mn-search-row">
          <input type="text" class="mn-dish-search" placeholder="Tìm món theo tên hoặc #tag (vd: #man)…" />
          <button class="btn-secondary mn-new-dish">＋ Món mới</button>
        </div>
        <div class="mn-tag-quick"></div>
        <div class="mn-search-results"></div>
        <h4>Món đã chọn (<span class="mn-sel-count">0</span>)</h4>
        <div class="mn-selected"></div>
        <div class="mn-field">
          <label>Ghi chú bữa</label>
          <input type="text" class="mn-menu-note" placeholder="VD: ăn nhẹ, đổi món…" />
        </div>
        <div class="mn-editor-actions">
          <button class="btn-primary mn-save-menu">💾 Lưu thực đơn</button>
          <span class="mn-save-status"></span>
        </div>
      </div>`;

    const searchEl = m.body.querySelector(".mn-dish-search");
    const resultsEl = m.body.querySelector(".mn-search-results");
    const selectedEl = m.body.querySelector(".mn-selected");
    const countEl = m.body.querySelector(".mn-sel-count");
    const noteEl = m.body.querySelector(".mn-menu-note");
    const quickEl = m.body.querySelector(".mn-tag-quick");
    noteEl.value = note;

    for (const t of ["#man", "#rau", "#trangmieng", "#embe", "#ba"]) {
      const b = document.createElement("button");
      b.className = "mn-tag known mn-tag-btn";
      b.textContent = TAG_LABELS[t] || t;
      b.addEventListener("click", () => {
        searchEl.value = t;
        doSearch();
      });
      quickEl.appendChild(b);
    }

    function renderSelected() {
      countEl.textContent = String(selected.length);
      selectedEl.replaceChildren();
      if (!selected.length) {
        selectedEl.innerHTML = '<div class="mn-muted">Chưa chọn món nào.</div>';
        return;
      }
      for (const d of selected) {
        const chip = document.createElement("div");
        chip.className = "mn-sel-chip";
        chip.innerHTML = `<span class="mn-sel-name">${esc(d.name)}</span> ${(d.tagList || []).map(tagChip).join(" ")}${
          overrides[d.id] ? '<span class="mn-ov">✎</span>' : ""
        }`;
        chip.append(
          mkBtn("Định lượng", "mn-mini", () => openOverrideModal(d)),
          mkBtn("✕", "mn-mini mn-danger", () => {
            selected = selected.filter((x) => x.id !== d.id);
            delete overrides[d.id];
            renderSelected();
          })
        );
        selectedEl.appendChild(chip);
      }
    }

    function addDish(d) {
      if (selected.some((x) => x.id === d.id)) {
        toast("Món đã có trong bữa.");
        return;
      }
      selected.push({ id: d.id, name: d.name, tags: d.tags, tagList: d.tagList || [] });
      renderSelected();
    }

    const doSearch = debounce(async () => {
      const q = searchEl.value.trim();
      resultsEl.innerHTML = '<div class="mn-muted">Đang tìm…</div>';
      try {
        const data = await api("GET", "/api/menu/dishes/search?q=" + encodeURIComponent(q) + "&limit=40");
        const list = data.dishes || [];
        resultsEl.replaceChildren();
        if (!list.length) {
          resultsEl.innerHTML = '<div class="mn-muted">Không có món phù hợp.</div>';
          return;
        }
        for (const d of list) {
          const r = document.createElement("button");
          r.className = "mn-result";
          r.innerHTML = `<span class="mn-result-name">${esc(d.name)}</span> ${(d.tagList || []).map(tagChip).join(" ")}`;
          r.addEventListener("click", () => addDish(d));
          resultsEl.appendChild(r);
        }
      } catch (err) {
        resultsEl.innerHTML = `<div class="mn-error">${esc(err.message)}</div>`;
      }
    }, 220);

    searchEl.addEventListener("input", doSearch);

    m.body.querySelector(".mn-new-dish").addEventListener("click", () => {
      openDishEditor(null, (created) => {
        if (created) addDish(created);
      });
    });

    function openOverrideModal(dish) {
      const ov = openModal("Định lượng — " + dish.name);
      // seed rows from existing override, else from the dish's base ingredients
      let rows = overrides[dish.id];
      const seedFromBase = () =>
        api("GET", "/api/menu/dishes/" + dish.id)
          .then((r) => (r.dish.ingredients || []).map((i) => ({ name: i.name, quantity: i.quantity, note: i.note })))
          .catch(() => []);

      (async () => {
        if (!rows) rows = await seedFromBase();
        rows = rows.length ? rows.map((r) => ({ ...r })) : [{ name: "", quantity: "", note: "" }];
        ov.body.innerHTML = `
          <p class="mn-muted">Để trống và lưu sẽ dùng nguyên liệu gốc của món. Sửa ở đây chỉ áp dụng cho bữa này.</p>
          <div class="mn-ing-rows"></div>
          <button class="btn-secondary mn-add-ing">＋ Thêm nguyên liệu</button>
          <div class="mn-editor-actions">
            <button class="btn-primary mn-save-ov">Lưu định lượng</button>
            <button class="btn-secondary mn-clear-ov">Bỏ định lượng riêng</button>
          </div>`;
        const rowsEl = ov.body.querySelector(".mn-ing-rows");
        const draw = () => {
          rowsEl.replaceChildren();
          rows.forEach((row, i) => {
            const div = document.createElement("div");
            div.className = "mn-ing-row";
            div.innerHTML = `
              <input class="mn-ing-name" placeholder="Tên NL" value="${esc(row.name)}" />
              <input class="mn-ing-qty" placeholder="Định lượng" value="${esc(row.quantity)}" />
              <input class="mn-ing-note" placeholder="Ghi chú" value="${esc(row.note)}" />
              <button class="mn-mini mn-danger mn-ing-del">✕</button>`;
            div.querySelector(".mn-ing-name").addEventListener("input", (e) => (rows[i].name = e.target.value));
            div.querySelector(".mn-ing-qty").addEventListener("input", (e) => (rows[i].quantity = e.target.value));
            div.querySelector(".mn-ing-note").addEventListener("input", (e) => (rows[i].note = e.target.value));
            div.querySelector(".mn-ing-del").addEventListener("click", () => {
              rows.splice(i, 1);
              draw();
            });
            rowsEl.appendChild(div);
          });
        };
        draw();
        ov.body.querySelector(".mn-add-ing").addEventListener("click", () => {
          rows.push({ name: "", quantity: "", note: "" });
          draw();
        });
        ov.body.querySelector(".mn-save-ov").addEventListener("click", () => {
          const clean = rows.filter((r) => r.name.trim());
          if (clean.length) overrides[dish.id] = clean;
          else delete overrides[dish.id];
          renderSelected();
          ov.close();
        });
        ov.body.querySelector(".mn-clear-ov").addEventListener("click", () => {
          delete overrides[dish.id];
          renderSelected();
          ov.close();
        });
      })();
    }

    m.body.querySelector(".mn-save-menu").addEventListener("click", async () => {
      const statusEl = m.body.querySelector(".mn-save-status");
      const menuIngredients = [];
      for (const [dishId, list] of Object.entries(overrides)) {
        for (const r of list) menuIngredients.push({ dishId: Number(dishId), name: r.name, quantity: r.quantity, note: r.note });
      }
      const payload = {
        date,
        mealTime,
        dishIds: selected.map((d) => d.id),
        note: noteEl.value.trim(),
        menuIngredients,
      };
      statusEl.textContent = "Đang lưu…";
      try {
        if (menuId) await api("PUT", "/api/menu/menus/" + menuId, payload);
        else await api("POST", "/api/menu/menus", payload);
        toast("Đã lưu thực đơn.");
        m.close();
        selectTab("menu");
      } catch (err) {
        statusEl.textContent = err.message;
      }
    });

    renderSelected();
    doSearch();
  }

  // =========================================================================
  // TAB: Kho món (dishes CRUD)
  // =========================================================================
  function renderDishesTab(container) {
    container.innerHTML = `
      <div class="mn-dish-toolbar">
        <input type="text" class="mn-dish-q" placeholder="Tìm theo tên hoặc #tag…" />
        <button class="btn-primary mn-add-dish">＋ Thêm món</button>
      </div>
      <div class="mn-tag-quick mn-dish-tags"></div>
      <div class="mn-dish-list"></div>`;

    const qEl = container.querySelector(".mn-dish-q");
    const listEl = container.querySelector(".mn-dish-list");
    const tagsEl = container.querySelector(".mn-dish-tags");

    const load = async () => {
      listEl.innerHTML = '<div class="mn-loading">Đang tải…</div>';
      try {
        const data = await api("GET", "/api/menu/dishes?q=" + encodeURIComponent(qEl.value.trim()));
        const dishes = data.dishes || [];
        listEl.replaceChildren();
        if (!dishes.length) {
          listEl.innerHTML = '<div class="mn-muted">Chưa có món nào. Bấm “Thêm món”.</div>';
          return;
        }
        for (const d of dishes) listEl.appendChild(dishCard(d, load));
      } catch (err) {
        listEl.innerHTML = `<div class="mn-error">${esc(err.message)}</div>`;
      }
    };

    qEl.addEventListener("input", debounce(load, 220));

    // popular tags quick filter
    api("GET", "/api/menu/popular-tags")
      .then((r) => {
        for (const t of r.tags || []) {
          const b = document.createElement("button");
          b.className = "mn-tag known mn-tag-btn";
          b.textContent = (TAG_LABELS[t.tag] || t.tag) + " · " + t.count;
          b.addEventListener("click", () => {
            qEl.value = t.tag;
            load();
          });
          tagsEl.appendChild(b);
        }
      })
      .catch(() => {});

    container.querySelector(".mn-add-dish").addEventListener("click", () => openDishEditor(null, (c) => c && load()));
    load();
  }

  function dishCard(d, onChange) {
    const card = document.createElement("div");
    card.className = "mn-dish-card";
    const ingCount = (d.ingredients || []).length;
    card.innerHTML = `
      <div class="mn-dish-card-main">
        <div class="mn-dish-card-title">${esc(d.name)} ${d.tagList.map(tagChip).join(" ")}</div>
        <div class="mn-dish-card-meta">${ingCount} nguyên liệu${d.note ? " · " + esc(d.note) : ""}</div>
      </div>
      <div class="mn-dish-card-actions"></div>`;
    const actions = card.querySelector(".mn-dish-card-actions");
    actions.append(
      mkBtn("Sửa", "btn-secondary mn-mini", () => openDishEditor(d, (c) => c && onChange())),
      mkBtn("Xoá", "btn-secondary mn-mini mn-danger", async () => {
        if (!confirm(`Xoá món “${d.name}”? Món sẽ bị gỡ khỏi kho (các thực đơn cũ vẫn giữ tham chiếu id).`)) return;
        await api("DELETE", "/api/menu/dishes/" + d.id);
        toast("Đã xoá món.");
        onChange();
      })
    );
    return card;
  }

  async function openDishEditor(dish, done) {
    const isEdit = !!dish;
    let full = dish;
    const m = openModal(isEdit ? "Sửa món" : "Thêm món");
    if (isEdit) {
      try {
        full = (await api("GET", "/api/menu/dishes/" + dish.id)).dish;
      } catch {
        /* fall back to passed-in */
      }
    }
    let ings = (full && full.ingredients ? full.ingredients : []).map((i) => ({ name: i.name, quantity: i.quantity, note: i.note }));
    if (!ings.length) ings = [{ name: "", quantity: "", note: "" }];

    m.body.innerHTML = `
      <div class="mn-field"><label>Tên món *</label><input class="mn-d-name" value="${esc(full?.name || "")}" /></div>
      <div class="mn-field">
        <label>Tags (cách nhau bằng space, prefix #)</label>
        <input class="mn-d-tags" placeholder="#man #rau #embe" value="${esc(full?.tags || "")}" />
        <div class="mn-hint">Bữa Trưa/Chiều nên đủ: #man #rau #trangmieng</div>
      </div>
      <div class="mn-field"><label>Cách làm</label><textarea class="mn-d-method" rows="2">${esc(full?.cookingMethod || "")}</textarea></div>
      <div class="mn-field"><label>Ghi chú</label><input class="mn-d-note" value="${esc(full?.note || "")}" /></div>
      <div class="mn-field">
        <label>Nguyên liệu</label>
        <div class="mn-ing-rows"></div>
        <button class="btn-secondary mn-add-ing">＋ Thêm nguyên liệu</button>
      </div>
      <div class="mn-editor-actions">
        <button class="btn-primary mn-save-dish">💾 Lưu món</button>
        <span class="mn-save-status"></span>
      </div>`;

    const rowsEl = m.body.querySelector(".mn-ing-rows");
    const draw = () => {
      rowsEl.replaceChildren();
      ings.forEach((row, i) => {
        const div = document.createElement("div");
        div.className = "mn-ing-row";
        div.innerHTML = `
          <input class="mn-ing-name" placeholder="Tên NL" value="${esc(row.name)}" />
          <input class="mn-ing-qty" placeholder="Định lượng" value="${esc(row.quantity)}" />
          <input class="mn-ing-note" placeholder="Ghi chú" value="${esc(row.note)}" />
          <button class="mn-mini mn-danger mn-ing-del">✕</button>`;
        div.querySelector(".mn-ing-name").addEventListener("input", (e) => (ings[i].name = e.target.value));
        div.querySelector(".mn-ing-qty").addEventListener("input", (e) => (ings[i].quantity = e.target.value));
        div.querySelector(".mn-ing-note").addEventListener("input", (e) => (ings[i].note = e.target.value));
        div.querySelector(".mn-ing-del").addEventListener("click", () => {
          ings.splice(i, 1);
          if (!ings.length) ings.push({ name: "", quantity: "", note: "" });
          draw();
        });
        rowsEl.appendChild(div);
      });
    };
    draw();
    m.body.querySelector(".mn-add-ing").addEventListener("click", () => {
      ings.push({ name: "", quantity: "", note: "" });
      draw();
    });

    m.body.querySelector(".mn-save-dish").addEventListener("click", async () => {
      const statusEl = m.body.querySelector(".mn-save-status");
      const payload = {
        name: m.body.querySelector(".mn-d-name").value.trim(),
        tags: m.body.querySelector(".mn-d-tags").value.trim(),
        cookingMethod: m.body.querySelector(".mn-d-method").value.trim(),
        note: m.body.querySelector(".mn-d-note").value.trim(),
        ingredients: ings.filter((r) => r.name.trim()),
      };
      if (!payload.name) {
        statusEl.textContent = "Tên món bắt buộc.";
        return;
      }
      statusEl.textContent = "Đang lưu…";
      try {
        const data = isEdit
          ? await api("PUT", "/api/menu/dishes/" + full.id, payload)
          : await api("POST", "/api/menu/dishes", payload);
        toast("Đã lưu món.");
        m.close();
        if (typeof done === "function") done(data.dish);
      } catch (err) {
        statusEl.textContent = err.message;
      }
    });
  }

  // =========================================================================
  // TAB: Lưới tuần
  // =========================================================================
  function renderWeekTab(container) {
    let anchor = state.date;
    container.innerHTML = `
      <div class="mn-daybar">
        <button class="btn-secondary mn-week-prev">◀ Tuần trước</button>
        <span class="mn-week-label"></span>
        <button class="btn-secondary mn-week-next">Tuần sau ▶</button>
      </div>
      <div class="mn-week-grid-wrap"></div>`;
    const labelEl = container.querySelector(".mn-week-label");
    const wrap = container.querySelector(".mn-week-grid-wrap");

    const load = async () => {
      wrap.innerHTML = '<div class="mn-loading">Đang tải…</div>';
      try {
        const data = await api("GET", "/api/menu/week?date=" + anchor);
        labelEl.textContent = `Tuần ${fmtDateVi(data.from)} → ${fmtDateVi(data.to)}`;
        const table = document.createElement("table");
        table.className = "mn-week-grid";
        const thead = document.createElement("tr");
        thead.innerHTML = "<th></th>" + data.days.map((d) => `<th>${esc(fmtDateVi(d.date).split(",")[0])}<br><small>${esc(d.date.slice(5))}</small></th>`).join("");
        table.appendChild(thead);
        for (const meal of MEALS) {
          const tr = document.createElement("tr");
          tr.innerHTML = `<td class="mn-week-meal">${esc(meal)}</td>`;
          for (const d of data.days) {
            const td = document.createElement("td");
            td.className = "mn-week-cell";
            const dishes = (d.meals && d.meals[meal]) || [];
            td.innerHTML = dishes.length ? dishes.map((n) => `<div class="mn-week-dish">${esc(n)}</div>`).join("") : '<span class="mn-muted">—</span>';
            td.addEventListener("click", () => {
              state.date = d.date;
              selectTab("menu");
            });
            tr.appendChild(td);
          }
          table.appendChild(tr);
        }
        wrap.replaceChildren(table);
      } catch (err) {
        wrap.innerHTML = `<div class="mn-error">${esc(err.message)}</div>`;
      }
    };
    container.querySelector(".mn-week-prev").addEventListener("click", () => {
      anchor = shiftDate(anchor, -7);
      load();
    });
    container.querySelector(".mn-week-next").addEventListener("click", () => {
      anchor = shiftDate(anchor, 7);
      load();
    });
    load();
  }

  // =========================================================================
  // TAB: Góp ý (read, paginated)
  // =========================================================================
  function renderFeedbacksTab(container) {
    container.innerHTML = `
      <div class="mn-fb-head">
        <h3>💬 Tất cả góp ý</h3>
        <input type="date" class="mn-fb-date" />
        <button class="btn-secondary mn-fb-clear">Bỏ lọc ngày</button>
      </div>
      <div class="mn-fb-all"></div>
      <div class="mn-pager"></div>`;
    const dateEl = container.querySelector(".mn-fb-date");
    const listEl = container.querySelector(".mn-fb-all");
    const pagerEl = container.querySelector(".mn-pager");
    let page = 1;
    let filterDate = "";

    const load = async () => {
      listEl.innerHTML = '<div class="mn-loading">Đang tải…</div>';
      const qs = new URLSearchParams({ page: String(page), pageSize: "20" });
      if (filterDate) qs.set("date", filterDate);
      try {
        const data = await api("GET", "/api/menu/feedbacks?" + qs.toString());
        listEl.replaceChildren();
        if (!data.feedbacks.length) {
          listEl.innerHTML = '<div class="mn-muted">Chưa có góp ý nào.</div>';
        }
        for (const f of data.feedbacks) {
          const row = document.createElement("div");
          row.className = "mn-fb-allrow";
          row.innerHTML = `
            <div class="mn-fb-allmeta"><b>${esc(f.username || "?")}</b> · ${esc(f.dishName || "#" + f.dishId)} · ${esc(f.date)}${f.mealTime ? " · " + esc(f.mealTime) : ""} <span class="mn-muted">${fmtEpoch(f.updatedAt || f.createdAt)}</span></div>
            <div class="mn-fb-alltext"></div>`;
          row.querySelector(".mn-fb-alltext").textContent = f.content;
          listEl.appendChild(row);
        }
        pagerEl.replaceChildren();
        pagerEl.append(
          mkBtn("◀", "btn-secondary mn-mini", () => {
            if (page > 1) {
              page--;
              load();
            }
          })
        );
        const info = document.createElement("span");
        info.className = "mn-pager-info";
        info.textContent = `Trang ${data.page}/${data.pages} · ${data.total} góp ý`;
        pagerEl.append(info);
        pagerEl.append(
          mkBtn("▶", "btn-secondary mn-mini", () => {
            if (page < data.pages) {
              page++;
              load();
            }
          })
        );
      } catch (err) {
        listEl.innerHTML = `<div class="mn-error">${esc(err.message)}</div>`;
      }
    };
    dateEl.addEventListener("change", () => {
      filterDate = /^\d{4}-\d{2}-\d{2}$/.test(dateEl.value) ? dateEl.value : "";
      page = 1;
      load();
    });
    container.querySelector(".mn-fb-clear").addEventListener("click", () => {
      dateEl.value = "";
      filterDate = "";
      page = 1;
      load();
    });
    load();
  }

  // =========================================================================
  // TAB: Thống kê
  // =========================================================================
  function renderStatsTab(container) {
    container.innerHTML = '<div class="mn-loading">Đang tải…</div>';
    api("GET", "/api/menu/stats")
      .then((data) => {
        const s = data.summary || {};
        const top = data.top || [];
        const tags = data.popularTags || [];
        const maxCount = top.length ? top[0].count : 1;
        container.innerHTML = `
          <div class="mn-stat-cards">
            <div class="mn-stat-card"><div class="mn-stat-num">${s.dishes || 0}</div><div class="mn-stat-lbl">Món trong kho</div></div>
            <div class="mn-stat-card"><div class="mn-stat-num">${s.menus || 0}</div><div class="mn-stat-lbl">Bữa đã lên</div></div>
            <div class="mn-stat-card"><div class="mn-stat-num">${s.days || 0}</div><div class="mn-stat-lbl">Ngày có thực đơn</div></div>
            <div class="mn-stat-card"><div class="mn-stat-num">${s.feedbacks || 0}</div><div class="mn-stat-lbl">Góp ý</div></div>
          </div>
          <h3>🏆 Món dùng nhiều nhất</h3>
          <div class="mn-top">${
            top.length
              ? top
                  .map(
                    (t) => `
              <div class="mn-top-row">
                <span class="mn-top-name">${esc(t.name)}</span>
                <span class="mn-top-bar"><span class="mn-top-fill" style="width:${Math.round((t.count / maxCount) * 100)}%"></span></span>
                <span class="mn-top-count">${t.count}</span>
              </div>`
                  )
                  .join("")
              : '<div class="mn-muted">Chưa có dữ liệu thực đơn.</div>'
          }</div>
          <h3>🏷️ Tag phổ biến</h3>
          <div class="mn-tag-quick">${tags.length ? tags.map((t) => `<span class="mn-tag known">${esc(TAG_LABELS[t.tag] || t.tag)} · ${t.count}</span>`).join(" ") : '<span class="mn-muted">Chưa có tag.</span>'}</div>`;
      })
      .catch((err) => {
        container.innerHTML = `<div class="mn-error">${esc(err.message)}</div>`;
      });
  }

  // =========================================================================
  // TAB: Agent (Zalo chat agent — nhận lệnh qua nhóm, dùng LLM ở Settings)
  // =========================================================================
  function renderAgentTab(container) {
    container.innerHTML = `
      <div class="mn-agent">
        <div class="mn-agent-status" id="ag-llm"></div>
        <label class="mn-agent-toggle"><input type="checkbox" class="ag-enabled" /> <b>Bật Agent</b> — nhận lệnh & trả lời trong nhóm Zalo đã chọn</label>

        <div class="mn-field">
          <label>Gemini API key (để nhận diện ẢNH món ăn)</label>
          <input type="password" class="ag-apikey" autocomplete="off" placeholder="AIza… / AQ.… (lấy free tại aistudio.google.com/apikey)" />
          <div class="mn-hint ag-key-hint">Agent trả lời CHỮ bằng AI nhanh (dùng chung key ở Cấu hình → AI Chat). Gửi ẢNH món ăn → nhận diện bằng <b>Gemini</b> key này. Để trống = giữ key đã lưu.</div>
        </div>
        <div class="mn-field">
          <label>Model nhận diện ảnh (Gemini)</label>
          <input type="text" class="ag-model" placeholder="google/gemini-2.5-flash" />
        </div>

        <div class="mn-field">
          <label>Nhóm Zalo nhận lệnh</label>
          <select class="ag-group"></select>
          <div class="mn-hint">Agent chỉ lắng nghe trong đúng nhóm này.</div>
        </div>

        <div class="mn-field">
          <label>Người được ra lệnh (bộ chỉ huy)</label>
          <div class="ag-members"><div class="mn-muted">Chọn nhóm ở trên để tải danh sách nick…</div></div>
          <div class="mn-hint">Bỏ trống = mọi người trong nhóm đều ra lệnh được. Tick 1 hay nhiều nick để giới hạn.</div>
        </div>

        <div class="mn-field">
          <label>Chủ đề Agent sẽ trả lời <span class="mn-muted">(ngoài các chủ đề này sẽ bỏ qua)</span></label>
          <textarea class="ag-topics" rows="2"></textarea>
        </div>

        <div class="mn-field">
          <label>Soul — tính cách / thói quen trả lời của Agent</label>
          <textarea class="ag-soul" rows="5" placeholder="VD: Xưng 'em', thân thiện gần gũi; ưu tiên món ít dầu mỡ, nhiều rau xanh; hay nhắc đủ nhóm mặn–rau–tráng miệng; trả lời ngắn gọn, có thể kèm emoji…"></textarea>
        </div>

        <div class="mn-editor-actions">
          <button class="btn-primary ag-save">💾 Lưu cấu hình Agent</button>
          <span class="mn-save-status ag-status"></span>
        </div>

        <div class="mn-agent-howto">
          <b>Cách hoạt động:</b> người trong "bộ chỉ huy" nhắn vào nhóm (vd: <i>"tuần này ăn gì?"</i>, <i>"lên thực đơn trưa mai: gà kho, rau muống, dưa hấu"</i>, <i>"thêm món canh chua cá"</i>). Agent đọc/ghi kho món &amp; thực đơn rồi trả lời CHỮ ngay trong nhóm (~1-2s). Gửi <b>ẢNH món ăn</b> → agent nhận diện tên món + cách nấu (Gemini, ~7s). Tin lạc chủ đề sẽ bỏ qua. Tài khoản bot tự gõ sẽ không được rep (chỉ rep tin của người khác trong nhóm).
        </div>
      </div>`;

    const llmEl = container.querySelector("#ag-llm");
    const enabledEl = container.querySelector(".ag-enabled");
    const apiKeyEl = container.querySelector(".ag-apikey");
    const modelEl = container.querySelector(".ag-model");
    const groupEl = container.querySelector(".ag-group");
    const membersEl = container.querySelector(".ag-members");
    const topicsEl = container.querySelector(".ag-topics");
    const soulEl = container.querySelector(".ag-soul");
    const saveBtn = container.querySelector(".ag-save");
    const statusEl = container.querySelector(".ag-status");

    let cfg = { enabled: false, groupId: "", senderIds: [], topics: "", soul: "" };
    let groupsLoaded = false;

    function renderMembers(members, selectedIds) {
      const sel = new Set((selectedIds || []).map(String));
      membersEl.replaceChildren();
      if (!members.length) {
        membersEl.innerHTML = '<div class="mn-muted">Nhóm này chưa lấy được nick.</div>';
        return;
      }
      for (const m of members) {
        const lab = document.createElement("label");
        lab.className = "ag-member";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.value = String(m.id);
        if (sel.has(String(m.id))) cb.checked = true;
        const span = document.createElement("span");
        span.textContent = m.displayName || m.zaloName || m.id;
        lab.append(cb, span);
        membersEl.appendChild(lab);
      }
    }

    async function loadMembers(groupId, selectedIds) {
      if (!groupId) {
        membersEl.innerHTML = '<div class="mn-muted">Chọn nhóm ở trên để tải danh sách nick…</div>';
        return;
      }
      membersEl.innerHTML = '<div class="mn-muted">Đang tải nick…</div>';
      try {
        const res = await fetch("/api/zalo/groups/" + encodeURIComponent(groupId) + "/members");
        const data = await res.json();
        renderMembers(data.members || [], selectedIds);
      } catch {
        membersEl.innerHTML = '<div class="mn-error">Không tải được danh sách nick.</div>';
      }
    }

    async function loadGroups(savedGroupId) {
      try {
        const res = await fetch("/api/zalo/groups");
        if (res.status === 401) {
          groupEl.innerHTML = '<option value="">⚠ Cần đăng nhập Zalo để chọn nhóm</option>';
          groupEl.disabled = true;
          groupsLoaded = false;
          return;
        }
        const data = await res.json();
        groupEl.disabled = false;
        groupEl.replaceChildren();
        const opt0 = document.createElement("option");
        opt0.value = "";
        opt0.textContent = "— Chọn nhóm —";
        groupEl.appendChild(opt0);
        for (const g of data.groups || []) {
          const o = document.createElement("option");
          o.value = g.id;
          o.textContent = g.name || g.id;
          groupEl.appendChild(o);
        }
        groupEl.value = savedGroupId || "";
        groupsLoaded = true;
      } catch {
        groupEl.innerHTML = '<option value="">Không tải được danh sách nhóm</option>';
        groupEl.disabled = true;
        groupsLoaded = false;
      }
    }

    groupEl.addEventListener("change", () => loadMembers(groupEl.value, []));

    saveBtn.addEventListener("click", async () => {
      // When Zalo is offline we keep the previously-saved group/senders intact
      // instead of wiping them with an empty/disabled <select>.
      const groupId = groupsLoaded ? groupEl.value : cfg.groupId;
      const senderIds = groupsLoaded
        ? Array.from(membersEl.querySelectorAll("input:checked")).map((c) => c.value)
        : cfg.senderIds;
      statusEl.textContent = "Đang lưu…";
      try {
        const payload = {
          enabled: enabledEl.checked,
          groupId,
          senderIds,
          topics: topicsEl.value.trim(),
          soul: soulEl.value.trim(),
          engine: "groq",
          model: modelEl.value.trim() || "google/gemini-2.5-flash",
        };
        // only send the key when the user typed a new one (avoid wiping the stored key)
        if (apiKeyEl.value.trim()) payload.apiKey = apiKeyEl.value.trim();
        const data = await api("PUT", "/api/menu/agent-config", payload);
        cfg = data.config;
        apiKeyEl.value = "";
        applyLlmStatus(cfg, cfg.hasApiKey);
        statusEl.textContent = "Đã lưu ✓";
        toast("Đã lưu cấu hình Agent.");
      } catch (err) {
        statusEl.textContent = err.message;
      }
    });

    function applyLlmStatus(c, ready) {
      llmEl.className = "mn-agent-status ok";
      llmEl.innerHTML =
        "✅ Agent trả lời CHỮ bằng AI nhanh (dùng key ở Cấu hình → AI Chat)." +
        (c.hasApiKey
          ? " Nhận diện ẢNH món ăn: <b>Gemini</b> đã có key (model <code>" + esc(c.model || "google/gemini-2.5-flash") + "</code>)."
          : " <span style='color:#ffb84d'>Chưa có Gemini key → gửi ảnh sẽ chưa nhận diện được (nhập ô dưới nếu cần).</span>");
    }

    (async () => {
      try {
        const data = await api("GET", "/api/menu/agent-config");
        cfg = data.config;
        enabledEl.checked = !!cfg.enabled;
        topicsEl.value = cfg.topics || "";
        soulEl.value = cfg.soul || "";
        modelEl.value = cfg.model || "google/gemini-2.5-flash";
        if (cfg.hasApiKey) apiKeyEl.placeholder = "••••••  (đã lưu " + esc(cfg.apiKeyPreview || "") + ") — để trống nếu giữ nguyên";
        applyLlmStatus(cfg, data.llmReady);
        await loadGroups(cfg.groupId);
        if (groupsLoaded && cfg.groupId) loadMembers(cfg.groupId, cfg.senderIds);
      } catch (err) {
        llmEl.className = "mn-agent-status warn";
        llmEl.textContent = "Lỗi tải cấu hình: " + err.message;
      }
    })();
  }

  // =========================================================================
  // boot
  // =========================================================================
  async function ensure() {
    if (inited) return;
    inited = true;
    root = document.getElementById("module-menu");
    if (!root) return;
    buildShell();
    try {
      const r = await fetch("/api/auth/me");
      const d = await r.json();
      me = d.authenticated ? { username: d.username } : null;
    } catch {
      /* ignore */
    }
    selectTab(state.tab);
  }

  window.MenuModule = { ensure };
})();
