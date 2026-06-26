// Loky Food agent → read/write the menu database.
// Run by the opencode agent, e.g.:
//   node menu.mjs today
//   node menu.mjs day 2026-06-09
//   node menu.mjs search "#man"
//   node menu.mjs suggest 2026-06-10 Trưa
//   node menu.mjs save 2026-06-10 Trưa 12,45,78 "ghi chú"
//   node menu.mjs create "Canh chua cá" "#man #rau" "nấu me"
//   node menu.mjs delete 2026-06-10 Trưa
// Prints the JSON result. Talks to the zalo-web internal endpoint (single DB
// connection on the server) so there are no concurrent-writer issues.
const [op, ...args] = process.argv.slice(2);
const port = process.env.AGENT_PORT || "3789";
const token = process.env.AGENT_TOKEN || "";

if (!op) {
  console.log(JSON.stringify({ error: "thiếu op. Vd: node menu.mjs day 2026-06-09" }));
  process.exit(1);
}

try {
  const r = await fetch(`http://127.0.0.1:${port}/api/internal/agent-menu`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-agent-token": token },
    body: JSON.stringify({ op, args }),
  });
  const t = await r.text();
  console.log(t);
} catch (e) {
  console.log(JSON.stringify({ error: "kết nối server lỗi: " + e.message }));
  process.exit(1);
}
