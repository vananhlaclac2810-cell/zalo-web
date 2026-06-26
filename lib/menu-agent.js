// Loky Food — Zalo chat AGENT for the menu module.
//
// Listens in ONE configured Zalo group, accepts commands only from configured
// commander(s), and runs a bounded tool-calling loop against the menu DB to
// fulfil the request (xem/ lên thực đơn, thêm món, thống kê…). It reuses the
// Groq API key configured in the AI Chat settings (system LLM) — no separate
// key. Replies are sent through an injected sender (set by server.js) so this
// module never imports zalo-service (avoids a circular dependency).

import { ThreadType } from "zca-js";
import { getAiChatConfig } from "./db.js";
import { addLog } from "./activity-log.js";
import * as menu from "./menu-db.js";
import * as opencodeAgent from "./opencode-agent.js";

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
// 70B versatile is far more reliable at multi-step tool-calling than the 8B
// instant model used for plain AI Chat. Agent commands are infrequent (only the
// configured commanders trigger them), so the larger model's budget is fine.
const AGENT_MODEL = "llama-3.3-70b-versatile";
const MAX_STEPS = 6; // hard cap on tool-call iterations per command
const DOW = ["Chủ nhật", "Thứ 2", "Thứ 3", "Thứ 4", "Thứ 5", "Thứ 6", "Thứ 7"];

let configCache = null;
let sender = null; // (threadId, text, threadType) => Promise<void>

export function setSender(fn) {
  sender = fn;
}
export function loadConfig() {
  configCache = menu.getMenuAgentConfig();
  return configCache;
}
export function refreshConfig() {
  const c = loadConfig();
  // new key/soul/model → drop the opencode serve+session so it re-primes
  opencodeAgent.reset();
  return c;
}
function getConfig() {
  if (!configCache) loadConfig();
  return configCache;
}

function groqKey() {
  return String(getAiChatConfig()?.groqApiKey || "").trim();
}
function isValidKey(k) {
  const s = String(k || "");
  // OpenRouter (sk-or-) is the current text provider; gsk_ kept for legacy Groq.
  return (s.startsWith("sk-or-") || s.startsWith("gsk_")) && s.length >= 20;
}

/** Enabled + has a target group + a Gemini key (used for both text & image). */
export function isReady() {
  const c = getConfig();
  return !!(c && c.enabled && c.groupId && String(c.apiKey || "").trim());
}

/** Only messages in the configured group from a configured commander qualify. */
export function scopeMatches(n) {
  const c = getConfig();
  if (!c || !c.enabled || !c.groupId) return false;
  if (Number(n?.threadType) !== ThreadType.Group) return false;
  if (String(n?.threadId) !== String(c.groupId)) return false;
  if (c.senderIds.length && !c.senderIds.includes(String(n?.senderId))) return false;
  return true;
}

// ---- date helpers ----------------------------------------------------------

function pad(x) {
  return String(x).padStart(2, "0");
}
function todayStr(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function weekdayVi(ymd) {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(ymd) ? new Date(ymd + "T00:00:00") : new Date();
  return DOW[d.getDay()];
}
function normMeal(s) {
  const x = String(s || "").toLowerCase().trim();
  if (x.includes("sáng") || x === "sang" || x === "breakfast") return "Sáng";
  if (x.includes("trưa") || x === "trua" || x === "lunch") return "Trưa";
  if (x.includes("chiều") || x.includes("tối") || x === "chieu" || x === "toi" || x === "dinner") return "Chiều";
  return s;
}

// ===========================================================================
// TOOLS — the agent's only way to touch the menu DB
// ===========================================================================

const TOOL_SPECS = [
  {
    type: "function",
    function: {
      name: "get_today",
      description: "Lấy ngày hôm nay (server) dạng yyyy-mm-dd kèm thứ trong tuần. Dùng để quy đổi 'hôm nay', 'mai', 'thứ 7 này'…",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "get_menu_day",
      description: "Xem thực đơn (các bữa Sáng/Trưa/Chiều + món + nguyên liệu) của một ngày.",
      parameters: {
        type: "object",
        properties: { date: { type: "string", description: "yyyy-mm-dd; bỏ trống = hôm nay" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_menu_week",
      description: "Xem lưới thực đơn cả tuần chứa ngày đã cho (chỉ tên món, không nguyên liệu).",
      parameters: {
        type: "object",
        properties: { date: { type: "string", description: "yyyy-mm-dd bất kỳ trong tuần; bỏ trống = tuần này" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_dishes",
      description: "Tìm món trong KHO MÓN theo tên hoặc theo #tag (#man #rau #trangmieng #embe #ba). Trả về id + tên + tags để dùng cho save_menu.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "tên món hoặc #tag" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_popular_tags",
      description: "Liệt kê các tag món đang dùng nhiều (để biết phân loại món).",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "save_menu",
      description: "Lên/cập nhật thực đơn 1 bữa của 1 ngày bằng danh sách dish_ids (lấy từ search_dishes). Ghi đè bữa đó nếu đã có.",
      parameters: {
        type: "object",
        properties: {
          date: { type: "string", description: "yyyy-mm-dd" },
          meal_time: { type: "string", enum: ["Sáng", "Trưa", "Chiều"] },
          dish_ids: { type: "array", items: { type: "integer" }, description: "id các món" },
          note: { type: "string" },
        },
        required: ["date", "meal_time", "dish_ids"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_dish",
      description: "Thêm một món mới vào kho (khi món chưa tồn tại). Trả về id để dùng cho save_menu.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" },
          tags: { type: "string", description: "vd '#man #rau', cách nhau bằng space" },
          cooking_method: { type: "string" },
          ingredients: {
            type: "array",
            items: {
              type: "object",
              properties: { name: { type: "string" }, quantity: { type: "string" }, note: { type: "string" } },
            },
          },
        },
        required: ["name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "top_dishes",
      description: "Thống kê các món xuất hiện nhiều nhất trong lịch sử thực đơn.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_menu",
      description: "Xoá hẳn 1 bữa (Sáng/Trưa/Chiều) của 1 ngày.",
      parameters: {
        type: "object",
        properties: { date: { type: "string", description: "yyyy-mm-dd" }, meal_time: { type: "string", enum: ["Sáng", "Trưa", "Chiều"] } },
        required: ["date", "meal_time"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "recent_dishes",
      description: "Các món đã dùng trong N ngày gần đây (để tránh gợi ý trùng lặp).",
      parameters: { type: "object", properties: { days: { type: "integer", description: "mặc định 14" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "suggest_menu",
      description: "GỢI Ý (chưa lưu) một bữa cân đối: bữa chính 1 #man + 1 #rau + 1 #trangmieng, tránh món đã dùng N ngày gần đây. Trả về danh sách món gợi ý kèm id để nếu user đồng ý thì gọi save_menu.",
      parameters: {
        type: "object",
        properties: {
          date: { type: "string", description: "yyyy-mm-dd" },
          meal_time: { type: "string", enum: ["Sáng", "Trưa", "Chiều"] },
          avoid_days: { type: "integer", description: "tránh trùng món trong bao nhiêu ngày, mặc định 14" },
        },
        required: ["date", "meal_time"],
      },
    },
  },
];

const TOOL_NAMES = TOOL_SPECS.map((t) => t.function.name);

function compactDay(meals) {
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

async function execTool(name, args) {
  switch (name) {
    case "get_today": {
      const t = todayStr();
      return { date: t, thu: weekdayVi(t) };
    }
    case "get_menu_day": {
      const date = /^\d{4}-\d{2}-\d{2}$/.test(args.date) ? args.date : todayStr();
      const meals = menu.getResolvedDay(date);
      return { date, thu: weekdayVi(date), bua: compactDay(meals), trong: meals.length === 0 };
    }
    case "get_menu_week": {
      const date = /^\d{4}-\d{2}-\d{2}$/.test(args.date) ? args.date : todayStr();
      const w = menu.getWeek(date);
      return { tu: w.from, den: w.to, ngay: w.days.map((d) => ({ date: d.date, thu: weekdayVi(d.date), bua: d.meals })) };
    }
    case "search_dishes": {
      const list = menu.searchDishes(String(args.query || ""), 30);
      return { ket_qua: list.map((d) => ({ id: d.id, ten: d.name, tags: d.tagList })) };
    }
    case "list_popular_tags":
      return { tags: menu.popularTags(20) };
    case "save_menu": {
      const meal = normMeal(args.meal_time);
      const ids = Array.isArray(args.dish_ids) ? args.dish_ids.map(Number).filter((n) => Number.isFinite(n)) : [];
      const saved = menu.saveMenu({ date: args.date, mealTime: meal, dishIds: ids, note: args.note || "" });
      const resolved = menu.resolveMenu(saved);
      return {
        ok: true,
        date: saved.date,
        bua: saved.mealTime,
        so_mon: ids.length,
        thieu_nhom: resolved.warnings,
        mon: resolved.dishes.map((d) => d.name),
      };
    }
    case "create_dish": {
      const dish = menu.createDish({
        name: args.name,
        tags: args.tags || "",
        cookingMethod: args.cooking_method || "",
        ingredients: Array.isArray(args.ingredients) ? args.ingredients : [],
      });
      return { ok: true, id: dish.id, ten: dish.name, tags: dish.tagList };
    }
    case "top_dishes":
      return { top: menu.topDishes(10) };
    case "delete_menu": {
      const meal = normMeal(args.meal_time);
      const ok = menu.deleteMenuByDateMeal(args.date, meal);
      return { ok, date: args.date, bua: meal, msg: ok ? "Đã xoá bữa" : "Không tìm thấy bữa để xoá" };
    }
    case "recent_dishes": {
      const ids = menu.recentDishIds(Number(args.days) || 14);
      const names = ids.map((id) => menu.getDish(id, { withIngredients: false })).filter(Boolean).map((d) => ({ id: d.id, ten: d.name }));
      return { so_ngay: Number(args.days) || 14, mon: names };
    }
    case "suggest_menu": {
      const meal = normMeal(args.meal_time);
      const s = menu.suggestMeal({ date: args.date, mealTime: meal, avoidDays: Number(args.avoid_days) || 14 });
      return {
        date: s.date,
        bua: s.mealTime,
        goi_y: s.dishes.map((d) => ({ id: d.id, ten: d.name, tags: d.tagList })),
        ghi_chu: s.note || "Gợi ý — chỉ lưu khi người dùng đồng ý (gọi save_menu).",
      };
    }
    default:
      return { error: "Tool không tồn tại: " + name };
  }
}

// ===========================================================================
// AGENT LOOP
// ===========================================================================

/** Pre-fetched menu data injected into the user turn so the model answers in a
 *  single call (no per-step tool round-trips → far fewer tokens → no TPM 429). */
function buildContext(c) {
  const today = todayStr();
  const day = menu.getResolvedDay(today);
  const byMeal = {};
  for (const m of day) byMeal[m.mealTime] = m;

  let ctx = `HÔM NAY: ${weekdayVi(today)}, ${today}\nTHỰC ĐƠN HÔM NAY:`;
  for (const meal of ["Sáng", "Trưa", "Chiều"]) {
    const m = byMeal[meal];
    ctx +=
      m && m.dishes.length
        ? `\n- ${meal}: ${m.dishes.map((d) => d.name).join(", ")}${m.warnings.length ? ` (thiếu ${m.warnings.join(",")})` : ""}`
        : `\n- ${meal}: (chưa có)`;
  }

  // balanced suggestions for empty main meals (deterministic, avoids 14-day repeats)
  const sugg = [];
  for (const meal of ["Trưa", "Chiều"]) {
    if (!byMeal[meal] || !byMeal[meal].dishes.length) {
      const s = menu.suggestMeal({ date: today, mealTime: meal, avoidDays: 14 });
      if (s.dishes.length) sugg.push(`${meal}: ${s.dishes.map((d) => d.name).join(", ")}`);
    }
  }
  if (sugg.length) ctx += `\n\nGỢI Ý CÂN ĐỐI (chỉ dùng khi user xin gợi ý):\n- ${sugg.join("\n- ")}`;

  const pool = menu.listDishes({});
  ctx += `\n\nKHO MÓN (${pool.length}): ` + pool.map((d) => d.name + (d.tagList.length ? " " + d.tagList.join("") : "")).join(" | ");
  return ctx;
}

function buildSystemPrompt(c) {
  const soul =
    String(c.soul || "").trim() ||
    "Trợ lý kiêm chuyên gia dinh dưỡng cho bữa ăn gia đình: thân thiện, gọn gàng, thực tế.";
  return `${soul}

Bạn là trợ lý TƯ VẤN thực đơn & nấu ăn cho gia đình qua chat Zalo. Trong tin nhắn có sẵn DỮ LIỆU: thực đơn đã lưu hôm nay + kho món hiện có.
- Khi user HỎI thực đơn ĐÃ LÊN / "đã có gì" / xem ngày cụ thể → dùng ĐÚNG dữ liệu, đừng bịa về ngày/bữa đã lưu.
- Khi user XIN GỢI Ý món, hỏi CÔNG THỨC, hoặc nêu nguyên liệu/món cụ thể (vd "thịt lợn", "thịt bò", "canh cua") → cứ TƯ VẤN MÓN + CÔNG THỨC CHI TIẾT theo kiến thức nấu ăn của bạn, KHÔNG bị giới hạn trong kho (kho chỉ để tham khảo). Cho nhiều món + cách chế biến từng món nếu user yêu cầu.
- Lưu ý khẩu phần: nếu user cho biết số người ăn → gợi ý định lượng phù hợp.
Bữa: Sáng/Trưa/Chiều. Tag: #man #rau #trangmieng #embe #ba. Bữa chính nên đủ #man+#rau+#trangmieng. "mai"/"thứ 7 này" tự quy đổi từ ngày hôm nay ở trên.

CHỦ ĐỀ ĐƯỢC PHÉP: ${String(c.topics || "").trim()}
→ Nếu tin nhắn KHÔNG liên quan các chủ đề này, trả lời ĐÚNG MỘT TỪ: SKIP.

Trả lời tiếng Việt thân thiện, rõ ràng; khi user xin "từng món / chi tiết / nhiều món" thì trình bày ĐẦY ĐỦ từng món (đừng cụt). Câu hỏi gợi ý/công thức/tư vấn → CHỈ trả lời bằng chữ, KHÔNG lưu gì.

CHỈ thêm dòng ACTION khi user RÕ RÀNG muốn GHI dữ liệu — dùng từ như "lên/lưu/chốt/đặt thực đơn", "thêm món … vào kho", "xoá bữa". GỢI Ý / ĐỀ XUẤT / "ăn gì" / tư vấn → TUYỆT ĐỐI KHÔNG thêm ACTION (chỉ trình bày bằng chữ).
Khi cần ghi, thêm Ở DÒNG CUỐI (người dùng không thấy dòng này):
ACTION: {"type":"save","date":"yyyy-mm-dd","meal":"Trưa","dishes":["Tên món 1","Tên món 2","Tên món 3"]}
hoặc ACTION: {"type":"create","name":"Tên món","tags":"#man #rau"}
hoặc ACTION: {"type":"delete","date":"yyyy-mm-dd","meal":"Chiều"}`;
}

// Text replies use the agent's OWN Gemini key (menu_agent_config.api_key) —
// generous free tier, NOT shared with the busy mom-bot's OpenRouter key, so no
// rate-limit contention. Same provider as image recognition → one key for all.
async function callGroq(messages) {
  const cfg = getConfig();
  const key = String(cfg.apiKey || "").trim();
  if (!key) throw new Error("thiếu Gemini key");
  const model = String(cfg.model || "google/gemini-2.5-flash").replace(/^google\//, "") || "gemini-2.5-flash";
  const sys = messages.find((m) => m.role === "system")?.content || "";
  const user = messages.filter((m) => m.role !== "system").map((m) => m.content).join("\n\n");
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`;
  const body = JSON.stringify({
    ...(sys ? { systemInstruction: { parts: [{ text: sys }] } } : {}),
    contents: [{ role: "user", parts: [{ text: user }] }],
    generationConfig: { temperature: 0.4, maxOutputTokens: 3000 },
  });
  // Gemini occasionally returns 503/429 (model momentarily overloaded). Retry a
  // few times with backoff before giving up.
  const TRANSIENT = new Set([429, 500, 502, 503, 529]);
  let lastStatus = 0;
  for (let i = 0; i < 4; i++) {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body });
    if (res.ok) {
      const data = await res.json();
      return String(data?.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "").trim();
    }
    lastStatus = res.status;
    if (!TRANSIENT.has(res.status) || i === 3) break;
    await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
  throw new Error("Gemini HTTP " + lastStatus);
}

/** Resolve dish names to ids (match existing, else create), then run an action. */
function applyAction(action) {
  const type = String(action?.type || "").toLowerCase();
  const meal = normMeal(action?.meal);
  if (type === "save") {
    const ids = [];
    for (const raw of Array.isArray(action.dishes) ? action.dishes : []) {
      const q = String(raw || "").trim();
      if (!q) continue;
      const hits = menu.listDishes({ q });
      const found = hits.find((d) => d.name.toLowerCase() === q.toLowerCase()) || hits[0] || menu.createDish({ name: q });
      ids.push(found.id);
    }
    const saved = menu.saveMenu({ date: action.date, mealTime: meal, dishIds: ids });
    const r = menu.resolveMenu(saved);
    return `✅ Đã lưu ${meal} ${action.date}: ${r.dishes.map((d) => d.name).join(", ")}${r.warnings.length ? ` (thiếu ${r.warnings.join(",")})` : ""}`;
  }
  if (type === "create") {
    const d = menu.createDish({ name: action.name, tags: action.tags || "" });
    return `✅ Đã thêm món "${d.name}" vào kho.`;
  }
  if (type === "delete") {
    const ok = menu.deleteMenuByDateMeal(action.date, meal);
    return ok ? `✅ Đã xoá ${meal} ${action.date}.` : `Không có ${meal} ${action.date} để xoá.`;
  }
  return null;
}

/** Single lean call with pre-fetched context. Returns reply text, or null for SKIP. */
export async function runAgent(userText) {
  const c = getConfig();
  const messages = [
    { role: "system", content: buildSystemPrompt(c) },
    { role: "user", content: buildContext(c) + `\n\n---\nNGƯỜI DÙNG HỎI: ${String(userText || "")}` },
  ];
  let content = await callGroq(messages);
  if (!content || content.toUpperCase().startsWith("SKIP")) return null;

  // Optional trailing ACTION: {json} → execute deterministically, strip from reply.
  const m = content.match(/ACTION:\s*(\{[\s\S]*\})\s*$/i);
  let actionMsg = null;
  if (m) {
    content = content.slice(0, m.index).trim();
    try {
      const action = JSON.parse(m[1]);
      actionMsg = applyAction(action);
      addLog({ event: "agent_tool", level: "ok", summary: "Agent thao tác: " + (action.type || "?"), detail: { action, result: actionMsg } });
    } catch (err) {
      addLog({ event: "agent_error", level: "warn", summary: "ACTION JSON lỗi: " + (err?.message || err) });
    }
  }
  const out = [content, actionMsg].filter(Boolean).join("\n").trim();
  return out || null;
}

/**
 * Listener entry point. Returns true if the agent OWNS this message (so the
 * caller must NOT fall through to plain AI Chat), false to let others handle it.
 */
export async function handleMessage(n) {
  if (!scopeMatches(n)) return false; // not our group/commander → let AI Chat try

  const cfg = getConfig();

  // engine = "opencode": delegate the whole turn to the opencode agent, which
  // reads/writes the menu and sends its own reply via the workspace scripts.
  if (cfg.engine === "opencode") {
    if (!String(cfg.apiKey || "").trim()) {
      addLog({ event: "agent_skip", level: "warn", summary: "Agent (opencode) đúng nhóm nhưng chưa có Gemini API key" });
      return true;
    }
    return opencodeAgent.handleMessage(n, cfg);
  }

  // engine = "groq" (legacy in-process tool loop)
  if (!isReady()) {
    addLog({ event: "agent_skip", level: "warn", summary: "Agent đúng nhóm nhưng chưa sẵn sàng (thiếu Groq key hợp lệ)" });
    return true; // claim it: avoid AI Chat double-answering in the command group
  }

  addLog({
    event: "agent_start",
    level: "info",
    summary: `Agent nhận lệnh: "${String(n.content).slice(0, 120)}"`,
    detail: { threadId: n.threadId, senderId: n.senderId },
  });

  let reply = null;
  try {
    reply = await runAgent(n.content);
  } catch (err) {
    // Log the real error; send the group only a short friendly note (never the raw JSON).
    addLog({ event: "agent_error", level: "error", summary: "Agent lỗi: " + (err?.message || err) });
    reply = "Hệ thống đang bận một chút, nhờ nhắn lại sau ít phút giúp em nhé 🙏";
  }

  if (reply && typeof sender === "function") {
    try {
      await sender(n.threadId, reply, n.threadType);
      addLog({ event: "agent_reply", level: "ok", summary: "Agent đã trả lời: " + reply.slice(0, 120), detail: { reply } });
    } catch (err) {
      addLog({ event: "agent_error", level: "error", summary: "Agent gửi tin lỗi: " + (err?.message || err) });
    }
  } else {
    addLog({ event: "agent_skip", level: "info", summary: "Agent bỏ qua (tin lạc chủ đề / không có nội dung trả lời)" });
  }
  return true;
}

// ===========================================================================
// IMAGE / VISION — nhận diện món ăn từ ảnh bằng Gemini (đa phương thức)
// ===========================================================================

/** Ask Gemini (multimodal) to identify the food in an image + give a recipe. */
async function geminiVision(cfg, imageUrl, caption) {
  const key = String(cfg.apiKey || "").trim();
  // download the Zalo CDN image → base64 inline (Gemini không tự fetch URL ngoài)
  const imgRes = await fetch(imageUrl);
  if (!imgRes.ok) throw new Error("tải ảnh lỗi HTTP " + imgRes.status);
  const buf = Buffer.from(await imgRes.arrayBuffer());
  if (buf.length > 18 * 1024 * 1024) throw new Error("ảnh quá lớn");
  const b64 = buf.toString("base64");
  const mime = /\.png(\?|$)/i.test(imageUrl) ? "image/png" : "image/jpeg";
  const model = String(cfg.model || "google/gemini-2.5-flash").replace(/^google\//, "") || "gemini-2.5-flash";

  const prompt =
    `Bạn là chuyên gia ẩm thực thân thiện. Nhìn ảnh và làm đúng theo:\n` +
    `- NẾU là món ăn/đồ ăn: cho biết TÊN món (tiếng Việt) + cách nấu NGẮN GỌN (nguyên liệu chính + vài bước chính, dễ làm tại nhà).\n` +
    `- NẾU KHÔNG phải đồ ăn: chỉ trả lời ngắn "Ảnh này hình như không phải món ăn nên mình chưa tư vấn được nhé 😅".\n` +
    `Trả lời tiếng Việt, gọn gàng, có thể dùng emoji.` +
    (caption ? `\nGhi chú của người gửi: "${caption}"` : "");

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: mime, data: b64 } }] }],
        generationConfig: { temperature: 0.4, maxOutputTokens: 800 },
      }),
    }
  );
  if (!res.ok) throw new Error("Gemini HTTP " + res.status);
  const data = await res.json();
  return String(data?.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "").trim();
}

/**
 * Handle an IMAGE message (chat.photo) from an allowed commander: recognize the
 * food + give a recipe via Gemini vision. Always uses Gemini (cfg.apiKey)
 * regardless of the text engine, since text LLMs can't see images.
 */
export async function handleImage(n) {
  if (!scopeMatches(n)) return false;
  const cfg = getConfig();
  const href = n?.raw?.content?.href;
  if (!href) return false;

  if (!String(cfg.apiKey || "").trim()) {
    addLog({ event: "agent_skip", level: "warn", summary: "Ảnh đến nhưng chưa có Gemini key để nhận diện món ăn" });
    return true;
  }

  addLog({ event: "agent_start", level: "info", summary: "Agent nhận ẢNH: " + String(n.content || "").slice(0, 80), detail: { href } });
  let reply = null;
  try {
    reply = await geminiVision(cfg, href, String(n.content || "").trim());
  } catch (err) {
    addLog({ event: "agent_error", level: "error", summary: "Nhận diện ảnh lỗi: " + (err?.message || err) });
    reply = "Mình chưa xem được ảnh này, bạn thử gửi lại giúp nhé 🙏";
  }
  if (reply && typeof sender === "function") {
    try {
      await sender(n.threadId, reply, n.threadType);
      addLog({ event: "agent_reply", level: "ok", summary: "Agent trả lời ảnh: " + reply.slice(0, 100), detail: { reply } });
    } catch (err) {
      addLog({ event: "agent_error", level: "error", summary: "Gửi tin (ảnh) lỗi: " + (err?.message || err) });
    }
  }
  return true;
}
