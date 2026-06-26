// Loky Food — public cook page (no login). Reads ?date=, renders the resolved
// day (and an optional weekly grid) from the public read-only endpoints.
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

  const $ = (id) => document.getElementById(id);
  const pad = (n) => String(n).padStart(2, "0");
  const esc = (s) =>
    String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  function todayStr(d = new Date()) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  function shiftDate(ymd, n) {
    const d = new Date(ymd + "T00:00:00");
    d.setDate(d.getDate() + n);
    return todayStr(d);
  }
  function fmtDateVi(ymd) {
    const d = new Date(ymd + "T00:00:00");
    return `${DOW[d.getDay()]}, ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
  }
  function tagChip(t) {
    const known = TAG_LABELS[t] ? " known" : "";
    return `<span class="tag${known}">${esc(TAG_LABELS[t] || t.replace(/^#/, ""))}</span>`;
  }
  function getParam(name) {
    return new URLSearchParams(location.search).get(name);
  }
  function setUrlDate(date) {
    const u = new URL(location.href);
    u.searchParams.set("date", date);
    history.replaceState(null, "", u);
  }

  let date = /^\d{4}-\d{2}-\d{2}$/.test(getParam("date") || "") ? getParam("date") : todayStr();
  let mode = "day"; // "day" | "week"

  // ---- theme ----
  const savedTheme = localStorage.getItem("lokyTheme") || "light";
  document.documentElement.setAttribute("data-theme", savedTheme);
  function syncThemeBtn() {
    $("theme").textContent = document.documentElement.getAttribute("data-theme") === "dark" ? "☀️" : "🌙";
  }
  syncThemeBtn();
  $("theme").addEventListener("click", () => {
    const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    localStorage.setItem("lokyTheme", next);
    syncThemeBtn();
  });

  // ---- day view ----
  async function loadDay() {
    const view = $("day-view");
    $("date-label").textContent = fmtDateVi(date);
    view.innerHTML = '<div class="state">Đang tải…</div>';
    try {
      const res = await fetch("/api/public/menu/day?date=" + date);
      const data = await res.json();
      renderDay(view, data);
    } catch (err) {
      view.innerHTML = `<div class="state">Không tải được thực đơn.<br><small>${esc(err.message)}</small></div>`;
    }
  }

  function renderDay(view, data) {
    const byMeal = {};
    for (const m of data.meals || []) byMeal[m.mealTime] = m;
    let html = "";
    let hasAny = false;

    for (const mealName of MEALS) {
      const meal = byMeal[mealName];
      if (!meal || !meal.dishes.length) {
        html += `<section class="meal"><h2>${mealName}</h2><div class="empty">Chưa có món.</div></section>`;
        continue;
      }
      hasAny = true;
      const warn =
        meal.warnings && meal.warnings.length
          ? `<span class="warn">⚠️ Thiếu ${meal.warnings.map((w) => esc(TAG_LABELS[w] || w)).join(", ")}</span>`
          : "";
      let inner = `<h2>${mealName} ${warn}</h2>`;
      if (meal.note) inner += `<div class="meal-note">📝 ${esc(meal.note)}</div>`;
      for (const dish of meal.dishes) {
        inner += `<div class="dish"><div class="dish-name">${esc(dish.name)} ${dish.tagList.map(tagChip).join(" ")}</div>`;
        if (dish.ingredients && dish.ingredients.length) {
          inner += '<ul class="ings">';
          for (const ing of dish.ingredients) {
            inner += `<li><b>${esc(ing.name)}</b>${ing.quantity ? " — " + esc(ing.quantity) : ""}${
              ing.note ? ' <span style="opacity:.8">(' + esc(ing.note) + ")</span>" : ""
            }</li>`;
          }
          inner += "</ul>";
        }
        if (dish.cookingMethod) inner += `<div class="method">👩‍🍳 ${esc(dish.cookingMethod)}</div>`;
        inner += "</div>";
      }
      html += `<section class="meal">${inner}</section>`;
    }

    if (!hasAny) {
      html = `<div class="state">📭 Chưa có thực đơn cho ngày ${esc(fmtDateVi(date))}.</div>` + html;
    }
    view.innerHTML = html;
  }

  // ---- week view ----
  async function loadWeek() {
    const view = $("week-view");
    view.innerHTML = '<div class="state">Đang tải…</div>';
    try {
      const res = await fetch("/api/public/menu/week?date=" + date);
      const data = await res.json();
      $("date-label").textContent = `Tuần ${data.from?.slice(5)} → ${data.to?.slice(5)}`;
      let html = '<table class="week-grid"><tr><th></th>';
      for (const d of data.days) {
        const isToday = d.date === data.today;
        html += `<th>${esc(fmtDateVi(d.date).split(",")[0])}<br><small>${esc(d.date.slice(5))}</small>${isToday ? " •" : ""}</th>`;
      }
      html += "</tr>";
      for (const meal of MEALS) {
        html += `<tr><td class="meal-h">${meal}</td>`;
        for (const d of data.days) {
          const dishes = (d.meals && d.meals[meal]) || [];
          const today = d.date === data.today ? " today" : "";
          html += `<td class="cell${today}" data-date="${esc(d.date)}">${
            dishes.length ? dishes.map((n) => esc(n)).join("<br>") : "—"
          }</td>`;
        }
        html += "</tr>";
      }
      html += "</table>";
      view.innerHTML = html;
      view.querySelectorAll("td.cell").forEach((td) => {
        td.addEventListener("click", () => {
          date = td.dataset.date;
          setUrlDate(date);
          setMode("day");
        });
      });
    } catch (err) {
      view.innerHTML = `<div class="state">Không tải được lưới tuần.<br><small>${esc(err.message)}</small></div>`;
    }
  }

  function setMode(m) {
    mode = m;
    $("day-view").classList.toggle("hidden", m !== "day");
    $("week-view").classList.toggle("hidden", m !== "week");
    $("toggle-week").textContent = m === "week" ? "📅 Theo ngày" : "🗓️ Cả tuần";
    if (m === "day") loadDay();
    else loadWeek();
  }

  // ---- nav ----
  $("prev").addEventListener("click", () => {
    date = shiftDate(date, mode === "week" ? -7 : -1);
    setUrlDate(date);
    mode === "week" ? loadWeek() : loadDay();
  });
  $("next").addEventListener("click", () => {
    date = shiftDate(date, mode === "week" ? 7 : 1);
    setUrlDate(date);
    mode === "week" ? loadWeek() : loadDay();
  });
  $("today").addEventListener("click", () => {
    date = todayStr();
    setUrlDate(date);
    mode === "week" ? loadWeek() : loadDay();
  });
  $("toggle-week").addEventListener("click", () => setMode(mode === "week" ? "day" : "week"));
  $("print").addEventListener("click", () => window.print());

  setUrlDate(date);
  loadDay();
})();
