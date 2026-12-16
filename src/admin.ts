import { redactSensitive } from "./sensitive.ts";
// Viewer for the stored conversations, served at /admin.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import express from "express";
import { briefSettings, saveBriefSettings } from "./briefs.ts";
import { config } from "./config.ts";
import { pool } from "./db.ts";
import { demoAdmin } from "./demo-admin.ts";
import {
  disconnectGoogle,
  finishGoogleAuth,
  googleAuthUrl,
  googleAccessCheck,
  googleView,
  saveGoogleClient,
} from "./google.ts";
import { GEMINI_OPENAI_BASE, checkAllRoutes, listRoutes, setEnvLlmPriority, testRoute } from "./llm.ts";
import { usageReport } from "./usage.ts";
import { addLinkedPhone, disconnectLinkedDevice, LinkedSyncError, linkedDeviceView, readLinkedChat, syncLinkedPhone } from "./linked-device.ts";
import { kick } from "./worker.ts";
import { clearTranscribeConfig, saveTranscribeConfig, transcribeView } from "./transcribe.ts";
import { sendText } from "./whatsapp.ts";

const page = await readFile(new URL("./admin.html", import.meta.url), "utf8");

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function isAuthorized(header: string | undefined): boolean {
  if (!header?.startsWith("Basic ")) return false;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  const password = decoded.slice(decoded.indexOf(":") + 1);
  return timingSafeEqual(digest(password), digest(config.adminPassword));
}

function limit(value: unknown, fallback: number, max: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

export const admin = express.Router();

admin.use((req, res, next) => {
  if (!config.adminPassword) {
    res.sendStatus(404);
    return;
  }
  res.set("X-Robots-Tag", "noindex, nofollow");
  res.set("Cache-Control", "no-store");
  if (!isAuthorized(req.get("authorization"))) {
    res.set("WWW-Authenticate", 'Basic realm="yunimemory", charset="UTF-8"');
    res.sendStatus(401);
    return;
  }
  next();
});

admin.get("/", (_req, res) => {
  res.set(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; media-src 'self'",
  );
  res.type("html").send(page);
});

admin.use("/api/demo", demoAdmin);

admin.get("/api/stats", async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT
      (SELECT count(*) FROM contacts)::int AS contacts,
      (SELECT count(*) FROM conversations)::int AS conversations,
      (SELECT count(*) FROM messages)::int AS messages,
      (SELECT count(*) FROM webhook_events)::int AS events,
      (SELECT count(*) FROM webhook_events WHERE processed_at IS NULL AND error IS NULL)::int AS events_pending,
      (SELECT count(*) FROM webhook_events WHERE error IS NOT NULL)::int AS events_failed,
      (SELECT count(*) FROM media WHERE status = 'failed')::int AS media_failed,
      (SELECT count(*) FROM agent_runs)::int AS agent_runs,
      (SELECT count(*) FROM agent_runs WHERE status = 'failed')::int AS agent_runs_failed
  `);
  res.json(rows[0]);
});

admin.get("/api/conversations", async (req, res) => {
  const channel = req.query.channel === "human" || req.query.channel === "agent" ? req.query.channel : null;
  const q = typeof req.query.q === "string" && req.query.q.trim() ? `%${req.query.q.trim()}%` : null;
  const { rows } = await pool.query(
    `SELECT cv.id, cv.channel, cv.business_display_number, cv.last_message_at,
            c.wa_id, c.profile_name,
            (SELECT count(*) FROM messages m WHERE m.conversation_id = cv.id)::int AS message_count,
            last.content AS last_content, last.type AS last_type, last.direction AS last_direction
     FROM conversations cv
     JOIN contacts c ON c.id = cv.contact_id
     LEFT JOIN LATERAL (
       SELECT content, type, direction FROM ai_messages
       WHERE conversation_id = cv.id
       ORDER BY sent_at DESC, message_id DESC
       LIMIT 1
     ) last ON true
     WHERE ($1::text IS NULL OR cv.channel = $1)
       AND ($2::text IS NULL
            OR c.wa_id ILIKE $2
            OR c.profile_name ILIKE $2
            OR EXISTS (SELECT 1 FROM ai_messages a WHERE a.conversation_id = cv.id AND a.content ILIKE $2))
     ORDER BY cv.last_message_at DESC NULLS LAST, cv.id DESC
     LIMIT $3`,
    [channel, q, limit(req.query.limit, 200, 1000)],
  );
  res.json(rows);
});

admin.get("/api/conversations/:id/messages", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.sendStatus(400);
    return;
  }
  const { rows } = await pool.query(
    `SELECT * FROM (
       SELECT a.message_id, a.direction, a.type, a.sent_at, a.content, a.content_source,
              a.transcript_language, a.sender_type, a.reply_to_wa_message_id,
              m.wa_message_id, m.source,
              md.id AS media_id, md.kind AS media_kind, md.mime_type AS media_mime, md.status AS media_status,
              md.error AS media_error, md.transcribe_error, md.transcribe_attempts,
              (SELECT s.status FROM message_status_events s
               WHERE s.wa_message_id = m.wa_message_id
               ORDER BY s.occurred_at DESC LIMIT 1) AS delivery_status
       FROM ai_messages a
       JOIN messages m ON m.id = a.message_id
       LEFT JOIN media md ON md.message_id = a.message_id
       WHERE a.conversation_id = $1
       ORDER BY a.sent_at DESC, a.message_id DESC
       LIMIT $2
     ) recent
     ORDER BY sent_at, message_id`,
    [id, limit(req.query.limit, 500, 5000)],
  );
  res.json(rows);
});

const WHATSAPP_TEXT_LIMIT = 4096;

admin.post("/api/conversations/:id/reply", express.json({ limit: "16kb" }), async (req, res) => {
  if (!requireXhr(req, res)) return;
  const id = Number(req.params.id);
  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  if (!Number.isInteger(id) || !text || text.length > WHATSAPP_TEXT_LIMIT) {
    res.status(400).json({ error: "Enter a message of at most 4096 characters." });
    return;
  }
  if (redactSensitive(text) !== text) {
    res.status(400).json({ error: "Remove card and identity details before sending." });
    return;
  }
  const channel = config.channels.human;
  if (!channel?.accessToken || !channel.phoneNumberId) {
    res.status(400).json({ error: "Human number cannot send yet. Set WA_HUMAN_ACCESS_TOKEN and redeploy." });
    return;
  }
  const { rows } = await pool.query(
    `SELECT c.wa_id FROM conversations cv
     JOIN contacts c ON c.id = cv.contact_id
     WHERE cv.id = $1 AND cv.channel = 'human' AND cv.business_phone_number_id = $2`,
    [id, channel.phoneNumberId],
  );
  if (!rows[0]) {
    res.status(404).json({ error: "This chat is not on the human number." });
    return;
  }
  try {
    const sent = await sendText(channel, rows[0].wa_id, text);
    await pool.query(
      `INSERT INTO messages
         (wa_message_id, conversation_id, direction, type, text_body, sent_at, raw, sender_type, source)
       VALUES ($1, $2, 'outbound', 'text', $3, now(), $4, 'staff', 'admin')
       ON CONFLICT (wa_message_id) DO NOTHING`,
      [sent.waMessageId, id, text, JSON.stringify(sent.request)],
    );
    await pool.query("UPDATE conversations SET last_message_at = now() WHERE id = $1", [id]);
    res.json({ ok: true, waMessageId: sent.waMessageId });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(502).json({ error: message.slice(0, 500) });
  }
});

admin.get("/api/messages/:id/raw", async (req, res) => {
  const { rows } = await pool.query("SELECT raw FROM messages WHERE id = $1", [Number(req.params.id) || 0]);
  if (!rows[0]) {
    res.sendStatus(404);
    return;
  }
  res.json(rows[0].raw);
});

admin.get("/api/events", async (req, res) => {
  const failedOnly = req.query.failed === "1";
  const { rows } = await pool.query(
    `SELECT id, received_at, channel, processed_at, error, payload
     FROM webhook_events
     WHERE NOT $1 OR error IS NOT NULL
     ORDER BY id DESC
     LIMIT $2`,
    [failedOnly, limit(req.query.limit, 100, 500)],
  );
  res.json(rows);
});

// Browsers auto-send basic auth cross-site; a custom header forces a CORS preflight that fails.
function requireXhr(req: express.Request, res: express.Response): boolean {
  if (req.get("x-requested-with") === "yunimemory") return true;
  res.sendStatus(403);
  return false;
}

admin.post("/api/events/retry-failed", async (req, res) => {
  if (!requireXhr(req, res)) return;
  const { rowCount } = await pool.query(
    "UPDATE webhook_events SET error = NULL WHERE processed_at IS NULL AND error IS NOT NULL",
  );
  kick();
  res.json({ retried: rowCount ?? 0 });
});

admin.post("/api/events/:id/retry", async (req, res) => {
  if (!requireXhr(req, res)) return;
  const { rowCount } = await pool.query(
    "UPDATE webhook_events SET error = NULL WHERE id = $1 AND processed_at IS NULL AND error IS NOT NULL",
    [Number(req.params.id) || 0],
  );
  kick();
  res.json({ retried: rowCount ?? 0 });
});

admin.get("/api/models", async (_req, res) => {
  res.json(await listRoutes());
});

admin.post("/api/models", express.json({ limit: "32kb" }), async (req, res) => {
  if (!requireXhr(req, res)) return;
  const provider = req.body?.provider === "gemini" ? "gemini" : req.body?.provider === "openai" ? "openai" : null;
  const model = typeof req.body?.model === "string" ? req.body.model.trim() : "";
  const apiKey = typeof req.body?.apiKey === "string" ? req.body.apiKey.trim() : "";
  let baseUrl = typeof req.body?.baseUrl === "string" ? req.body.baseUrl.trim().replace(/\/$/, "") : "";
  if (provider === "gemini" && !baseUrl) baseUrl = GEMINI_OPENAI_BASE;
  const priority = Number.isInteger(req.body?.priority) ? req.body.priority : provider === "gemini" ? 0 : 10;
  if (!provider || !model || model.length > 120 || !apiKey || !baseUrl.startsWith("https://") || priority < 0 || priority > 1000) {
    res.status(400).json({ error: "Need provider (gemini|openai), model, an https base URL, and an API key." });
    return;
  }
  const { rows } = await pool.query(
    `INSERT INTO llm_routes (provider, model, base_url, api_key, priority)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [provider, model, baseUrl, apiKey, priority],
  );
  res.status(201).json({ id: String(rows[0].id) });
});

admin.post("/api/models/test", express.json({ limit: "8kb" }), async (req, res) => {
  if (!requireXhr(req, res)) return;
  const raw = req.body?.id;
  const id = raw === undefined || raw === null || raw === "" ? undefined : Number(raw);
  if (id !== undefined && !Number.isInteger(id)) {
    res.status(400).json({ ok: false, model: "", error: "Invalid id" });
    return;
  }
  res.json(await testRoute(id));
});

admin.post("/api/models/check", async (req, res) => {
  if (!requireXhr(req, res)) return;
  res.json(await checkAllRoutes());
});

admin.post("/api/models/:id", express.json({ limit: "8kb" }), async (req, res) => {
  if (!requireXhr(req, res)) return;
  if (req.params.id === "env") {
    const priority = req.body?.priority;
    if (!Number.isInteger(priority) || priority < 0 || priority > 1000) {
      res.sendStatus(400);
      return;
    }
    await setEnvLlmPriority(priority);
    res.json({ ok: true });
    return;
  }
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.sendStatus(400);
    return;
  }
  if (req.body?.enabled !== undefined) {
    await pool.query("UPDATE llm_routes SET enabled = $2 WHERE id = $1", [id, Boolean(req.body.enabled)]);
  }
  if (Number.isInteger(req.body?.priority) && req.body.priority >= 0 && req.body.priority <= 1000) {
    await pool.query("UPDATE llm_routes SET priority = $2 WHERE id = $1", [id, req.body.priority]);
  }
  res.json({ ok: true });
});

admin.delete("/api/models/:id", async (req, res) => {
  if (!requireXhr(req, res)) return;
  await pool.query("DELETE FROM llm_routes WHERE id = $1", [Number(req.params.id) || 0]);
  res.json({ ok: true });
});

admin.get("/api/boss", async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT b.wa_id, b.label, b.created_at, c.profile_name
     FROM boss_numbers b LEFT JOIN contacts c ON c.wa_id = b.wa_id
     ORDER BY b.created_at`,
  );
  res.json(rows);
});

admin.post("/api/boss", express.json({ limit: "8kb" }), async (req, res) => {
  if (!requireXhr(req, res)) return;
  const waId = typeof req.body?.number === "string" ? req.body.number.replace(/\D/g, "") : "";
  const label = typeof req.body?.label === "string" ? req.body.label.trim().slice(0, 80) : "";
  if (!/^[0-9]{6,20}$/.test(waId)) {
    res.status(400).json({ error: "Enter the full number with country code, e.g. +852 5123 4567." });
    return;
  }
  await pool.query(
    `INSERT INTO boss_numbers (wa_id, label) VALUES ($1, $2)
     ON CONFLICT (wa_id) DO UPDATE SET label = EXCLUDED.label`,
    [waId, label],
  );
  res.json({ ok: true, waId });
});

admin.delete("/api/boss/:waId", async (req, res) => {
  if (!requireXhr(req, res)) return;
  await pool.query("DELETE FROM boss_numbers WHERE wa_id = $1", [String(req.params.waId)]);
  res.json({ ok: true });
});

admin.get("/api/briefs", async (_req, res) => {
  res.json(await briefSettings());
});

admin.post("/api/briefs", express.json({ limit: "2kb" }), async (req, res) => {
  if (!requireXhr(req, res)) return;
  const morning = req.body?.morning;
  const friday = req.body?.friday;
  if (typeof morning !== "boolean" || typeof friday !== "boolean") {
    res.status(400).json({ error: "morning and friday must be true or false." });
    return;
  }
  await saveBriefSettings({ morning, friday });
  res.json({ ok: true, morning, friday });
});

admin.get("/api/google", async (_req, res) => {
  res.json(await googleView());
});

admin.post("/api/google/client", express.json({ limit: "8kb" }), async (req, res) => {
  if (!requireXhr(req, res)) return;
  const clientId = typeof req.body?.clientId === "string" ? req.body.clientId.trim() : "";
  const clientSecret = typeof req.body?.clientSecret === "string" ? req.body.clientSecret.trim() : "";
  try {
    await saveGoogleClient(clientId, clientSecret);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Invalid Google client" });
  }
});

admin.post("/api/google/disconnect", async (req, res) => {
  if (!requireXhr(req, res)) return;
  await disconnectGoogle();
  res.json({ ok: true });
});

admin.post("/api/google/test", async (req, res) => {
  if (!requireXhr(req, res)) return;
  res.json({ checks: await googleAccessCheck() });
});

// Google sends the browser back here; it must match the redirect URI saved in Google Cloud.
function googleRedirectUri(req: express.Request): string {
  const host = req.get("host") ?? "";
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  return `${local ? "http" : "https"}://${host}/admin/google/callback`;
}

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const oauthStates = new Map<string, number>();

admin.get("/google/connect", async (req, res) => {
  const now = Date.now();
  for (const [key, expires] of oauthStates) if (expires < now) oauthStates.delete(key);
  const state = randomBytes(24).toString("hex");
  oauthStates.set(state, now + OAUTH_STATE_TTL_MS);
  try {
    res.redirect(await googleAuthUrl(googleRedirectUri(req), state));
  } catch (err) {
    res.status(400).type("text").send(err instanceof Error ? err.message : "Google is not configured");
  }
});

admin.get("/google/callback", async (req, res) => {
  const state = typeof req.query.state === "string" ? req.query.state : "";
  const code = typeof req.query.code === "string" ? req.query.code : "";
  const expires = oauthStates.get(state);
  oauthStates.delete(state);
  if (!expires || expires < Date.now()) {
    res.status(400).type("text").send("This Google sign-in link expired. Go back to /admin and click Connect Google again.");
    return;
  }
  if (!code) {
    const reason = typeof req.query.error === "string" ? req.query.error : "no code returned";
    res.status(400).type("text").send(`Google sign-in was cancelled or failed: ${reason}`);
    return;
  }
  try {
    await finishGoogleAuth(code, googleRedirectUri(req));
    res.redirect("/admin/?view=google");
  } catch (err) {
    res.status(502).type("text").send(err instanceof Error ? err.message : "Google sign-in failed");
  }
});


admin.get("/api/transcribe", async (_req, res) => {
  res.json(await transcribeView());
});

admin.post("/api/transcribe", express.json({ limit: "8kb" }), async (req, res) => {
  if (!requireXhr(req, res)) return;
  const baseUrl = typeof req.body?.baseUrl === "string" ? req.body.baseUrl.trim() : "";
  const model = typeof req.body?.model === "string" ? req.body.model.trim() : "";
  const apiKey = typeof req.body?.apiKey === "string" ? req.body.apiKey.trim() : "";
  const enabled = req.body?.enabled !== false;
  try {
    await saveTranscribeConfig({ baseUrl, model, apiKey, enabled });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Invalid speech-to-text settings" });
    return;
  }
  kick();
  res.json(await transcribeView());
});

admin.delete("/api/transcribe", async (req, res) => {
  if (!requireXhr(req, res)) return;
  await clearTranscribeConfig();
  kick();
  res.json(await transcribeView());
});

admin.get("/api/linked", async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q : null;
  const session = typeof req.query.session === "string" ? req.query.session : null;
  res.json(await linkedDeviceView(q, session));
});

admin.get("/api/linked/chats/:id/messages", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.sendStatus(400);
    return;
  }
  const chat = await readLinkedChat(id, 500, true);
  if (!chat) {
    res.sendStatus(404);
    return;
  }
  res.json({
    id: chat.id,
    title: chat.title,
    is_group: chat.isGroup,
    phone_label: chat.phoneLabel,
    older_omitted: chat.olderOmitted,
    messages: chat.messages.map((message) => ({
      sender: message.sender,
      sent_at: message.sentAt,
      text: message.text,
      transcript: message.transcript,
      note: message.note,
      from_me: message.fromMe,
      transcript_error: message.transcriptError,
    })),
  });
});

admin.post("/api/linked/phones", async (req, res) => {
  if (!requireXhr(req, res)) return;
  try {
    const phone = await addLinkedPhone();
    res.json({ ok: true, id: phone.id });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not add a phone";
    res.status(400).json({ error: message });
  }
});

admin.post("/api/linked/phones/:id/disconnect", async (req, res) => {
  if (!requireXhr(req, res)) return;
  const raw = req.params.id;
  const id = typeof raw === "string" ? raw : Array.isArray(raw) ? raw[0] ?? "" : "";
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(id)) {
    res.sendStatus(400);
    return;
  }
  const removed = await disconnectLinkedDevice(id);
  if (!removed) {
    res.sendStatus(404);
    return;
  }
  res.json({ ok: true });
});

admin.post("/api/linked/:id/sync", async (req, res) => {
  if (!requireXhr(req, res)) return;
  const raw = req.params.id;
  const id = typeof raw === "string" ? raw : Array.isArray(raw) ? raw[0] ?? "" : "";
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(id)) {
    res.sendStatus(400);
    return;
  }
  try {
    const result = await syncLinkedPhone(id);
    res.json({ ok: true, chats: result.chats, messages: result.messages });
  } catch (err) {
    if (err instanceof LinkedSyncError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    const message = err instanceof Error ? err.message : "Could not sync chat history";
    res.status(500).json({ error: message.replace(/https?:\/\/\S+/gi, "[url]").replace(/\s+/g, " ").slice(0, 200) });
  }
});

admin.get("/api/usage", async (_req, res) => {
  res.json(await usageReport());
});

admin.get("/api/agent-runs", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT r.id, r.conversation_id, r.status, r.model, r.input, r.output, r.error, r.latency_ms,
            r.created_at, r.finished_at, c.wa_id, c.profile_name, r.context_usage,
            r.input_tokens, r.output_tokens
     FROM agent_runs r
     JOIN conversations cv ON cv.id = r.conversation_id
     JOIN contacts c ON c.id = cv.contact_id
     ORDER BY r.id DESC
     LIMIT $1`,
    [limit(req.query.limit, 100, 500)],
  );
  res.json(rows);
});

admin.get("/media/:id", async (req, res) => {
  const { rows } = await pool.query(
    "SELECT storage_path, mime_type FROM media WHERE id = $1 AND status = 'stored'",
    [Number(req.params.id) || 0],
  );
  if (!rows[0]?.storage_path) {
    res.sendStatus(404);
    return;
  }
  if (rows[0].mime_type) res.type(rows[0].mime_type.split(";")[0]);
  res.sendFile(rows[0].storage_path, { root: path.resolve(config.mediaDir), dotfiles: "deny" });
});
