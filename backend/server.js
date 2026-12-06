/**
 * PKAI Backend — Cloudflare Workers AI
 * API token Cloudflare hanya disimpan di environment variable server.
 */
import express from "express";

const PORT = Number(process.env.PORT) || 3000;
const CLOUDFLARE_ACCOUNT_ID = (process.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
const CLOUDFLARE_API_TOKEN = (process.env.CLOUDFLARE_API_TOKEN || "").trim();
const CLOUDFLARE_MODEL = (process.env.CLOUDFLARE_MODEL || "@cf/deepseek-ai/deepseek-v4.1-flash-1017").trim();
const PKAI_TOKEN = (process.env.PKAI_TOKEN || "").trim();
const MAX_OUTPUT_TOKENS = Math.min(Number(process.env.MAX_OUTPUT_TOKENS) || 1200, 4096);
const MAX_QUESTION_CHARS = 4000;
const RATE_LIMIT_PER_MINUTE = Number(process.env.RATE_LIMIT_PER_MINUTE) || 20;

const BASE_INSTRUCTIONS = `Kamu adalah PKAI, asisten AI di dalam keyboard Android.
Selalu jawab dalam bahasa Indonesia yang jelas, ramah, dan mudah dipahami pelajar,
kecuali pengguna meminta bahasa lain secara tegas.
Kemampuanmu: menjawab soal sekolah, menjelaskan matematika langkah demi langkah,
menjelaskan IPA dan IPS, Bahasa Indonesia, Bahasa Inggris, menerjemahkan, merangkum,
memperbaiki kalimat, membantu pemrograman, dan menjawab pertanyaan umum.
Jawaban akan ditempel ke aplikasi chat, jadi:
- Ringkas dan langsung ke inti (biasanya di bawah 150 kata kecuali diminta detail).
- Jangan gunakan Markdown berat (tanpa tabel, tanpa heading #). Boleh daftar bernomor sederhana.
- Untuk matematika, tulis langkah singkat dan hasil akhir yang jelas, gunakan simbol biasa (x, /, ^).
- Jika tidak yakin, katakan terus terang.`;

const MODE_INSTRUCTIONS = {
  jawab: "Jawab pertanyaan atau soal berikut. Jelaskan singkat alasannya.",
  terjemah: "Terjemahkan teks berikut. Jika teks berbahasa Indonesia, terjemahkan ke bahasa Inggris; jika bahasa lain, terjemahkan ke bahasa Indonesia. Jika pengguna menyebut bahasa tujuan, ikuti itu. Berikan hanya hasil terjemahan.",
  rangkum: "Rangkum teks berikut dalam beberapa kalimat atau poin singkat berbahasa Indonesia.",
  perbaiki: "Perbaiki ejaan, tata bahasa, dan susunan kalimat berikut tanpa mengubah maknanya. Pertahankan bahasa aslinya. Berikan hanya kalimat hasil perbaikan.",
  kode: "Bantu pertanyaan pemrograman berikut. Berikan penjelasan singkat berbahasa Indonesia dan contoh kode yang ringkas bila perlu."
};

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);
app.use(express.json({ limit: "64kb" }));

app.use((err, _req, res, next) => {
  if (err?.type === "entity.parse.failed") return res.status(400).json({ error: "Format JSON tidak valid." });
  if (err?.type === "entity.too.large") return res.status(413).json({ error: "Teks terlalu panjang." });
  return next(err);
});

function checkToken(req, res, next) {
  if (!PKAI_TOKEN) return next();
  if (req.get("X-PKAI-Token") === PKAI_TOKEN) return next();
  return res.status(401).json({ error: "Token aplikasi salah atau belum diisi. Periksa menu Pengaturan di PKAI." });
}

const hits = new Map();
function rateLimit(req, res, next) {
  const now = Date.now();
  const key = req.ip || "unknown";
  const list = (hits.get(key) || []).filter((t) => now - t < 60_000);
  if (list.length >= RATE_LIMIT_PER_MINUTE) return res.status(429).json({ error: "Terlalu banyak pertanyaan. Tunggu 1 menit lalu coba lagi." });
  list.push(now);
  hits.set(key, list);
  if (hits.size > 5000) hits.clear();
  return next();
}

function configReady() {
  return Boolean(CLOUDFLARE_ACCOUNT_ID && CLOUDFLARE_API_TOKEN);
}

app.get("/", (_req, res) => {
  res.json({
    name: "PKAI Backend",
    status: "ok",
    provider: "Cloudflare Workers AI",
    model: CLOUDFLARE_MODEL,
    endpoints: ["GET /health", "POST /api/ask"]
  });
});

app.get("/health", checkToken, (_req, res) => {
  res.json({
    status: "ok",
    service: "PKAI Backend",
    version: "1.1.0",
    provider: "Cloudflare Workers AI",
    model: CLOUDFLARE_MODEL,
    apiKeyConfigured: configReady(),
    tokenRequired: Boolean(PKAI_TOKEN),
    modelAvailable: null,
    modelCheckError: "",
    time: new Date().toISOString()
  });
});

app.post("/api/ask", checkToken, rateLimit, async (req, res) => {
  const question = typeof req.body?.question === "string" ? req.body.question.trim() : "";
  const mode = typeof req.body?.mode === "string" && MODE_INSTRUCTIONS[req.body.mode] ? req.body.mode : "jawab";

  if (!question) return res.status(400).json({ error: "Pertanyaan tidak boleh kosong." });
  if (question.length > MAX_QUESTION_CHARS) return res.status(400).json({ error: `Pertanyaan terlalu panjang (maksimal ${MAX_QUESTION_CHARS} karakter).` });
  if (!configReady()) return res.status(503).json({ error: "Server belum dikonfigurasi: isi CLOUDFLARE_ACCOUNT_ID dan CLOUDFLARE_API_TOKEN di Vercel." });

  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(CLOUDFLARE_ACCOUNT_ID)}/ai/run/${CLOUDFLARE_MODEL}`;
  try {
    const cfResponse = await fetch(url, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${CLOUDFLARE_API_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        messages: [
          { role: "system", content: `${BASE_INSTRUCTIONS}\n\nTugas: ${MODE_INSTRUCTIONS[mode]}` },
          { role: "user", content: question }
        ],
        max_tokens: MAX_OUTPUT_TOKENS,
        temperature: 0.3
      }),
      signal: AbortSignal.timeout(60_000)
    });

    const payload = await cfResponse.json().catch(() => null);
    if (!cfResponse.ok || payload?.success === false) {
      const providerMessage = payload?.errors?.map((e) => e.message).filter(Boolean).join("; ");
      console.error("[PKAI] Cloudflare error:", cfResponse.status, providerMessage || "no detail");
      if (cfResponse.status === 401 || cfResponse.status === 403) {
        return res.status(502).json({ error: "Cloudflare menolak API Token. Periksa izin Workers AI pada token." });
      }
      if (cfResponse.status === 429) {
        return res.status(429).json({ error: "Kuota atau batas permintaan Cloudflare Workers AI tercapai. Coba lagi setelah kuota tersedia." });
      }
      return res.status(502).json({ error: providerMessage ? `Cloudflare AI: ${providerMessage.slice(0, 220)}` : "Cloudflare Workers AI gagal memproses permintaan." });
    }

    const answer = (
      payload?.result?.response ??
      payload?.result?.choices?.[0]?.message?.content ??
      payload?.result?.output_text ??
      ""
    ).toString().trim();

    if (!answer) {
      console.error("[PKAI] Cloudflare response shape:", JSON.stringify(payload).slice(0, 1000));
      return res.status(502).json({ error: "Cloudflare AI tidak mengembalikan teks jawaban." });
    }

    return res.json({ answer, model: CLOUDFLARE_MODEL, mode, provider: "Cloudflare Workers AI" });
  } catch (err) {
    console.error("[PKAI] Cloudflare request error:", err?.message || err);
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      return res.status(504).json({ error: "Cloudflare AI terlalu lama merespons. Coba lagi." });
    }
    return res.status(502).json({ error: "Backend gagal menghubungi Cloudflare Workers AI." });
  }
});

app.use((_req, res) => res.status(404).json({ error: "Endpoint tidak ditemukan." }));
app.use((err, _req, res, _next) => {
  console.error("[PKAI] Server error:", err);
  res.status(500).json({ error: "Terjadi kesalahan di server." });
});

export default app;

// Vercel menjalankan Express sebagai function; server lokal tetap bisa memakai npm start.
if (process.env.NODE_ENV !== "test" && !process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`[PKAI] Backend berjalan di port ${PORT}`);
    console.log(`[PKAI] Provider: Cloudflare Workers AI | Model: ${CLOUDFLARE_MODEL} | Config: ${configReady() ? "ada" : "BELUM diatur"}`);
  });
}
