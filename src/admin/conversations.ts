import path from "node:path";
import express from "express";
import { config } from "../config.ts";
import { pool } from "../db.ts";
import { requestHistory } from "./history-sync.ts";
import { limit, offset, requireXhr } from "./request.ts";

export const router = express.Router();

let requestingHistory = false;

router.post("/api/number-a/history", async (req, res) => {
  if (!requireXhr(req, res)) return;
  if (config.linked) return res.sendStatus(404);
  if (requestingHistory) {
    res.status(409).json({ error: "A history request is already in progress." });
    return;
  }
  requestingHistory = true;
  try {
    const result = await requestHistory();
    res.status(result.status).json(result);
  } finally {
    requestingHistory = false;
  }
});

const archiveReplyJoin=`JOIN messages m ON m.id=a.message_id
  LEFT JOIN admin_agent_replies reply ON reply.message_id=m.id
    AND cv.channel='agent' AND cv.business_phone_number_id=$6
    AND m.direction='outbound' AND m.sender_type='agent' AND m.source='archive-api'`;

router.get("/api/conversations", async (req, res) => {
  const channel = req.query.channel === "human" || req.query.channel === "agent" ? req.query.channel : null;
  const q = typeof req.query.q === "string" && req.query.q.trim() ? `%${req.query.q.trim()}%` : null;
  const { rows } = await pool.query(
    `SELECT cv.id, cv.channel, cv.business_display_number, cv.last_message_at,
            (cv.channel = 'human' AND cv.business_phone_number_id IS DISTINCT FROM $4::text) AS retired_human,
            c.wa_id, c.profile_name,
            (SELECT count(*) FROM messages m WHERE m.conversation_id = cv.id)::int AS message_count,
            last.content AS last_content, last.type AS last_type, last.direction AS last_direction
     FROM conversations cv
     JOIN contacts c ON c.id = cv.contact_id
     LEFT JOIN LATERAL (
       SELECT COALESCE(reply.body,a.content) AS content, a.type, a.direction
       FROM ai_messages a ${archiveReplyJoin}
       WHERE a.conversation_id = cv.id
       ORDER BY a.sent_at DESC, a.message_id DESC
       LIMIT 1
     ) last ON true
     WHERE ($1::text IS NULL OR cv.channel = $1)
       AND ($1::text IS DISTINCT FROM 'human' OR cv.business_phone_number_id = $4)
       AND ($2::text IS NULL
            OR c.wa_id ILIKE $2
            OR c.profile_name ILIKE $2
            OR EXISTS (SELECT 1 FROM ai_messages a ${archiveReplyJoin}
                       WHERE a.conversation_id = cv.id AND COALESCE(reply.body,a.content) ILIKE $2))
     ORDER BY cv.last_message_at DESC NULLS LAST, cv.id DESC
     LIMIT $3 OFFSET $5`,
    [channel, q, limit(req.query.limit, 200, 1000), config.channels.human?.phoneNumberId || null, offset(req.query.offset),config.channels.agent?.phoneNumberId || null],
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
       SELECT a.message_id, a.direction, a.type, a.sent_at, COALESCE(reply.body, a.content) AS content, a.content_source,
              a.transcript_language, a.sender_type, a.reply_to_wa_message_id,
              m.wa_message_id, m.source,
              md.id AS media_id, md.kind AS media_kind, md.mime_type AS media_mime, md.status AS media_status,
              md.error AS media_error, md.transcribe_error, md.transcribe_attempts,
              (SELECT s.status FROM message_status_events s
               WHERE s.wa_message_id = m.wa_message_id
               ORDER BY s.occurred_at DESC LIMIT 1) AS delivery_status
       FROM ai_messages a
       JOIN messages m ON m.id = a.message_id
       JOIN conversations cv ON cv.id = a.conversation_id
       LEFT JOIN admin_agent_replies reply ON reply.message_id = m.id
         AND cv.channel = 'agent' AND cv.business_phone_number_id = $3
         AND m.direction = 'outbound' AND m.sender_type = 'agent'
         AND m.source IN ('archive-api', 'memory-api', 'wiki-api')
       LEFT JOIN media md ON md.message_id = a.message_id
       WHERE a.conversation_id = $1
       ORDER BY a.sent_at DESC, a.message_id DESC
       LIMIT $2
     ) recent
     ORDER BY sent_at, message_id`,
    [id, limit(req.query.limit, 500, 5000), config.channels.agent?.phoneNumberId || null],
  );
  res.json(rows);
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
