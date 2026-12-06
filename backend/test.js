// Uji backend tanpa memanggil Cloudflare sungguhan.
process.env.NODE_ENV = "test";
process.env.CLOUDFLARE_ACCOUNT_ID = "";
process.env.CLOUDFLARE_API_TOKEN = "";
process.env.PKAI_TOKEN = "rahasia";

const { default: app } = await import("./server.js");
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
let failed = 0;

async function check(name, fn) {
  try { await fn(); console.log("✓", name); }
  catch (e) { failed++; console.log("✗", name, "-", e.message); }
}
function eq(a, b) { if (a !== b) throw new Error(`diharapkan ${b}, didapat ${a}`); }
const H = { "Content-Type": "application/json", "X-PKAI-Token": "rahasia" };

await check("GET /health tanpa token → 401", async () => {
  const r = await fetch(`${base}/health`); eq(r.status, 401);
});
await check("GET /health dengan token → ok + provider Cloudflare", async () => {
  const r = await fetch(`${base}/health`, { headers: H });
  const j = await r.json();
  eq(r.status, 200); eq(j.status, "ok"); eq(j.provider, "Cloudflare Workers AI");
  eq(j.apiKeyConfigured, false); eq(j.tokenRequired, true);
});
await check("POST /api/ask kosong → 400", async () => {
  const r = await fetch(`${base}/api/ask`, { method: "POST", headers: H, body: JSON.stringify({ question: " " }) });
  eq(r.status, 400);
});
await check("POST /api/ask JSON rusak → 400", async () => {
  const r = await fetch(`${base}/api/ask`, { method: "POST", headers: H, body: "{rusak" });
  eq(r.status, 400);
});
await check("POST /api/ask tanpa konfigurasi Cloudflare → 503", async () => {
  const r = await fetch(`${base}/api/ask`, { method: "POST", headers: H, body: JSON.stringify({ question: "2+2?", mode: "jawab" }) });
  const j = await r.json(); eq(r.status, 503);
  if (!j.error.includes("CLOUDFLARE_API_TOKEN")) throw new Error(j.error);
});
await check("Endpoint tidak dikenal → 404", async () => {
  const r = await fetch(`${base}/xyz`); eq(r.status, 404);
});

server.close();
console.log(failed ? `\\n${failed} uji gagal` : "\\nSemua uji lulus");
process.exit(failed ? 1 : 0);
