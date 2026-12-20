import path from "node:path";
import express from "express";
import { config } from "../config.ts";
import { pool } from "../db.ts";
import { sendText } from "../integrations/whatsapp.ts";
import { redactSensitive } from "../sensitive.ts";
import { limit, requireXhr } from "./request.ts";

export const router = express.Router();

router.get("/api/conversations", async (req, res) => {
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

router.get("/api/conversations/:id/messages", async (req, res) => {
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

router.post("/api/conversations/:id/reply", express.json({ limit: "16kb" }), async (req, res) => {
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

router.get("/api/messages/:id/raw", async (req, res) => {
  const { rows } = await pool.query("SELECT raw FROM messages WHERE id = $1", [Number(req.params.id) || 0]);
  if (!rows[0]) {
    res.sendStatus(404);
    return;
  }
  res.json(rows[0].raw);
});

router.get("/media/:id", async (req, res) => {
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
