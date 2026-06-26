// Loky Food agent → reply into the configured Zalo group.
// Run by the opencode agent:  node reply.mjs "<nội dung trả lời>"
// Calls the zalo-web server's token-protected internal endpoint; the server
// sends the message to whichever group the agent is currently bound to.
const text = process.argv.slice(2).join(" ").trim();
const port = process.env.AGENT_PORT || "3789";
const token = process.env.AGENT_TOKEN || "";

if (!text) {
  console.log("LỖI: thiếu nội dung. Dùng: node reply.mjs \"<nội dung>\"");
  process.exit(1);
}

try {
  const r = await fetch(`http://127.0.0.1:${port}/api/internal/agent-reply`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-agent-token": token },
    body: JSON.stringify({ text }),
  });
  const j = await r.json().catch(() => ({}));
  console.log(r.ok && j.ok ? "ĐÃ GỬI tin trả lời vào nhóm Zalo." : "LỖI gửi tin: " + (j.error || r.status));
} catch (e) {
  console.log("LỖI kết nối server: " + e.message);
  process.exit(1);
}
