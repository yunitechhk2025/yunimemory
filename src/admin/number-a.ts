import express from "express";
import { pool } from "../db.ts";
import { numberADigits, numberADisplay, numberASession } from "../number-a.ts";
import { numberALink } from "../number-a-link.ts";
import { limit, requireXhr } from "./request.ts";

export const router = express.Router();
const scope = `
  FROM linked_chats c JOIN linked_sessions s ON s.id=c.session_id
  JOIN linked_messages m ON m.session_id=c.session_id AND m.chat_jid=c.jid
  WHERE s.id=$1 AND s.phone=$2 AND NOT c.is_group`;
const identity = [numberASession, numberADigits];

router.get("/status", async (_req, res) => {
  const { rows: [stats] } = await pool.query(
    `SELECT count(DISTINCT c.id)::int AS chats, max(m.created_at) AS last_saved ${scope}`, identity);
  res.json({ ...numberALink.status(), ...stats });
});

router.post("/pair", async (req, res) => {
  if (!requireXhr(req, res)) return;
  await numberALink.pair();
  res.json(numberALink.status());
});

router.post("/code", (req, res) => {
  if (!requireXhr(req, res)) return;
  res.json({ qr: numberALink.code() });
});

router.delete("/link", async (req, res) => {
  if (!requireXhr(req, res)) return;
  await numberALink.disconnect();
  res.json(numberALink.status());
});

router.get("/chats", async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const { rows } = await pool.query(
    `WITH matches AS (
       SELECT c.id, c.phone_digits AS wa_id, c.title AS profile_name,
              m.sent_at AS last_message_at, m.text_body AS last_content, m.raw_type AS last_type,
              CASE WHEN m.from_me THEN 'outbound' ELSE 'inbound' END AS last_direction,
              row_number() OVER w AS pos, count(*) OVER (PARTITION BY c.id)::int AS message_count,
              bool_or(strpos(lower(m.text_body),lower($3))>0) OVER (PARTITION BY c.id) AS found
       ${scope}
       WINDOW w AS (PARTITION BY c.id ORDER BY m.sent_at DESC,m.id DESC)
     )
     SELECT *, 'human' AS channel, $4::text AS business_display_number FROM matches
     WHERE pos=1 AND ($3='' OR found OR strpos(lower(profile_name),lower($3))>0 OR strpos(wa_id,$3)>0)
     ORDER BY last_message_at DESC,id DESC LIMIT $5`,
    [...identity, q, numberADisplay, limit(req.query.limit, 200, 1000)]);
  res.json(rows);
});

router.get("/chats/:id/messages", async (req, res) => {
  if (!/^[1-9]\d{0,17}$/.test(req.params.id)) return res.sendStatus(400);
  const { rows } = await pool.query(
    `SELECT m.id AS message_id, m.sent_at, m.text_body AS content, m.raw_type AS type,
            CASE WHEN m.from_me THEN 'outbound' ELSE 'inbound' END AS direction,
            CASE WHEN m.from_me THEN 'staff' ELSE 'customer' END AS sender_type
     ${scope} AND c.id=$3 ORDER BY m.sent_at DESC,m.id DESC LIMIT $4`,
    [...identity, req.params.id, limit(req.query.limit, 500, 5000)]);
  if (!rows.length) return res.sendStatus(404);
  res.json(rows.reverse());
});
