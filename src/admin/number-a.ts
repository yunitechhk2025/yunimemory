import { customerSources } from "./customer-sources.ts";
import { customerDisplayName, linkedContent } from "../number-a-archive.ts";
import { customerWiki } from "../sales-wiki.ts";
import path from "node:path";
import { config } from "../config.ts";
import express from "express";
import { pool } from "../db.ts";
import { numberADisplay } from "../number-a.ts";
import { numberALink } from "../number-a-link.ts";
import { limit, offset, requireXhr } from "./request.ts";

import { numberAScope as scope, identity, adminMediaFields, readableMediaText, storedFile, previewPath, retryableVideo, visualSettings, setVisualSettings } from "../number-a-media.ts";

export const router = express.Router();
router.use(customerSources);

router.post("/chats/:id/recover", async (req,res) => {
  if (!requireXhr(req,res)) return;
  if (!/^[1-9]\d{0,17}$/.test(req.params.id)) return res.sendStatus(400);
  const status = await numberALink.recover(req.params.id);
  if (status === 202) return res.status(status).json({requested:true});
  res.status(status).json({error:status === 409 ? "Connect Number A first." : status === 429
    ? "Wait a minute before requesting this chat again." : status === 404
    ? "No files available to retry." : "The phone could not be reached."});
});

router.get("/media/:id", async (req,res) => {
  if (!/^[1-9]\d{0,17}$/.test(req.params.id)) return res.sendStatus(400);
  const {rows:[row]} = await pool.query(
    `SELECT m.id,m.media_mime,m.raw_type,m.media_path,m.media_state ${scope}
     AND m.id=$3 AND m.media_state IN ('stored','preview') AND m.raw_type IN ('audio','image')`,
    [...identity,req.params.id]);
  const preview = row?.media_state === "preview" && row.raw_type === "image";
  const file = preview ? path.resolve(config.mediaDir,previewPath(row.id)) : row && storedFile(row);
  if (!file) return res.sendStatus(404);
  res.set({"Content-Type":preview ? "image/jpeg" : row.media_mime,"X-Content-Type-Options":"nosniff","Cross-Origin-Resource-Policy":"same-origin"});
  res.sendFile(file,{cacheControl:false}, error => {
    if (error && !res.headersSent) res.sendStatus(404);
  });
});

router.get("/status", async (_req, res) => {
  const { rows: [stats] } = await pool.query(
    `SELECT count(DISTINCT c.id)::int AS chats, max(m.created_at) AS last_saved,
            count(*) FILTER (WHERE m.media_state='stored')::int AS saved_media,
            count(*) FILTER (WHERE m.media_state='preview')::int AS previews,
            count(*) FILTER (WHERE m.raw_type IN ('audio','image'))::int AS total_media
     ${scope}`, identity);
  res.json({ ...numberALink.status(), ...stats });
});

router.get("/wiki-settings", async (_req,res) => res.json(await visualSettings()));

router.post("/wiki-settings", express.json({limit:"1kb"}), async (req,res) => {
  if (!requireXhr(req,res)) return;
  const {image,video} = req.body ?? {};
  if (typeof image !== "boolean" || typeof video !== "boolean") return res.sendStatus(400);
  const status = await visualSettings();
  if ((image && !status.image && !status.photoConfigured) || (video && !status.video && !status.videoConfigured)) {
    return res.status(409).json({error:"Configure the corresponding model before enabling media analysis."});
  }
  await setVisualSettings(image,video);
  res.json(await visualSettings());
});

router.post("/names", async (req,res) => {
  if (!requireXhr(req,res)) return;
  const status = await numberALink.refreshNames();
  if (status === 202) return res.status(status).json({requested:true});
  res.status(status).json({error:status === 409 ? "Connect Number A first." : status === 429
    ? "Wait a minute before refreshing names again." : "Could not refresh names from WhatsApp."});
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
       SELECT c.id, c.phone_digits AS wa_id, ${customerDisplayName} AS profile_name,
              c.saved_name, c.notify_name,
              m.sent_at AS last_message_at, ${linkedContent} AS last_content, m.raw_type AS last_type,
              CASE WHEN m.from_me THEN 'outbound' ELSE 'inbound' END AS last_direction,
              row_number() OVER w AS pos, count(*) OVER (PARTITION BY c.id)::int AS message_count,
              bool_or(strpos(lower(${linkedContent}),lower($3))>0) OVER (PARTITION BY c.id) AS found
       ${scope}
       WINDOW w AS (PARTITION BY c.id ORDER BY m.sent_at DESC,m.id DESC)
     )
     SELECT *, 'human' AS channel, $4::text AS business_display_number FROM matches
     WHERE pos=1 AND ($3='' OR found OR strpos(lower(profile_name),lower($3))>0 OR strpos(wa_id,$3)>0
       OR strpos(lower(saved_name),lower($3))>0 OR strpos(lower(notify_name),lower($3))>0)
     ORDER BY last_message_at DESC,id DESC LIMIT $5 OFFSET $6`,
    [...identity, q, numberADisplay, limit(req.query.limit, 200, 1000), offset(req.query.offset)]);
  res.json(rows);
});

router.get("/chats/:id/wiki", async (req,res) => {
  if (!/^[1-9]\d{0,17}$/.test(req.params.id)) return res.sendStatus(400);
  const search = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (search.length > 80) return res.sendStatus(400);
  const { media, offset: start = "0" } = req.query;
  if (media !== undefined && media !== "image" && media !== "audio") return res.sendStatus(400);
  if (typeof start !== "string" || !/^\d{1,9}$/.test(start)) return res.sendStatus(400);
  const wiki = await customerWiki({ kind:"admin", chat:req.params.id, search, media, offset:Number(start) });
  if (!wiki.items.length && !search) return res.sendStatus(404);
  res.json(wiki);
});

router.get("/chats/:id/messages", async (req, res) => {
  if (!/^[1-9]\d{0,17}$/.test(req.params.id)) return res.sendStatus(400);
  const message = req.query.message;
  if (message !== undefined && (typeof message !== "string" || !/^[1-9]\d{0,17}$/.test(message))) return res.sendStatus(400);
  const { rows } = await pool.query(
    `SELECT m.id AS message_id, m.sent_at, ${linkedContent} AS content, m.raw_type AS type,
            ${adminMediaFields}, m.media_mime, m.media_error, ${retryableVideo} AS retry_video,
            m.transcript_error AS transcribe_error,
            CASE WHEN m.from_me THEN 'outbound' ELSE 'inbound' END AS direction,
            CASE WHEN m.from_me THEN 'staff' ELSE 'customer' END AS sender_type
     ${scope} AND c.id=$3 AND ($5::bigint IS NULL OR m.id=$5) ORDER BY m.sent_at DESC,m.id DESC LIMIT $4`,
    [...identity, req.params.id, limit(req.query.limit, 500, 5000),message ?? null]);
  if (!rows.length) return res.sendStatus(404);
  for (const row of rows) row.content = readableMediaText(row.type,row.content);
  res.json(rows.reverse());
});
