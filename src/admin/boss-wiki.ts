import { bossWikiScope } from "../boss-wiki.ts";
import express from "express";
import { config } from "../config.ts";
import { pool } from "../db.ts";
import { limit, offset } from "./request.ts";

export const router = express.Router();
const phone = config.channels.agent?.phoneNumberId || null;
const scope = bossWikiScope("$1");

router.get("/", async (req,res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const { rows } = await pool.query(`
    WITH versions AS (
      SELECT p.id,p.title,b.wa_id,b.label,v.id AS version,v.state,v.body,v.created_at
      ${scope}
    ), latest AS (
      SELECT DISTINCT ON (id) * FROM versions ORDER BY id,version DESC
    ), published AS (
      SELECT DISTINCT ON (id) id,body FROM versions WHERE state='published' ORDER BY id,version DESC
    )
    SELECT l.*,p.body AS published_body FROM latest l LEFT JOIN published p USING (id)
    WHERE $2='' OR strpos(lower(concat_ws(' ',l.title,l.label,l.wa_id,l.body,p.body)),lower($2))>0
    ORDER BY l.version DESC LIMIT $3 OFFSET $4`,
    [phone,q,limit(req.query.limit,50,200),offset(req.query.offset)]);
  res.json(rows);
});

router.get("/:id", async (req,res) => {
  if (!/^[1-9]\d{0,17}$/.test(req.params.id)) return res.sendStatus(404);
  const { rows } = await pool.query(`
    SELECT v.id,v.body,v.state,v.author,v.created_at,m.text_body AS source
    ${scope} AND p.id=$2 ORDER BY v.id DESC`, [phone,req.params.id]);
  if (!rows.length) return res.sendStatus(404);
  res.json(rows);
});
