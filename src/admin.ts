import {executionMode} from "./intelligence/workflow.ts";
import {safeTimings} from "./diagnostics.ts";
import {memory} from "./admin/memory.ts";
import { agentChat } from "./admin/agent-chat.ts";
import { router as bossWiki } from "./admin/boss-wiki.ts";
import { router as numberA } from "./admin/number-a.ts";
import { watchChats } from "./admin/chat-updates.ts";
// Viewer for the stored conversations, served at /admin.
import { learningReport, setDefault } from "./learning.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import express from "express";
import { router as conversations } from "./admin/conversations.ts";
import { limit, requireXhr } from "./admin/request.ts";
import { createSettingsRouter } from "./admin/settings.ts";
import { demoAdmin } from "./cases/admin-routes.ts";
import { config } from "./config.ts";
import { numberADisplay } from "./number-a.ts";
import { pool } from "./db.ts";
import { usageReport } from "./usage.ts";

const page = (await readFile(new URL("./admin.html", import.meta.url), "utf8"))
  .replaceAll("{{numberADisplay}}", numberADisplay)
  .replace("{{agentConfig}}", config.channels.agent?.phoneNumberId && config.channels.agent.accessToken
    ? "Cloud API configured" : "Cloud API setup incomplete")
  .replace("{{bossWikiConfigured}}", String(Boolean(config.channels.agent?.phoneNumberId)))
  .replace("{{source}}", config.linked ? "linked" : "cloud");
const benchmarkScript=await readFile(new URL("./admin/benchmark.js",import.meta.url),"utf8");
const caseScript = await readFile(new URL("./admin/cases.js", import.meta.url), "utf8");

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function isAuthorized(header: string | undefined): boolean {
  if (!header?.startsWith("Basic ")) return false;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  const password = decoded.slice(decoded.indexOf(":") + 1);
  return timingSafeEqual(digest(password), digest(config.adminPassword));
}

export function createAdminRouter(wakeWorker: () => void, chat=agentChat) {
  const admin = express.Router();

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

  admin.get("/api/chat-updates", (_req, res) => watchChats(res));

  admin.get("/", (_req, res) => {
    res.set(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:",
    );
    res.type("html").send(page);
  });

  admin.get("/assets/benchmark.js",(_req,res)=>res.type("text/javascript").send(benchmarkScript));
  admin.get("/api/benchmark",async(_req,res)=>{
    const report=await readFile(new URL("./admin/intelligence.json",import.meta.url),"utf8");
    res.json({...JSON.parse(report),executionMode});
  });

  admin.get("/assets/cases.js", (_req, res) => {
    res.type("text/javascript").send(caseScript);
  });

  admin.use("/api/demo", demoAdmin);
  admin.use("/api/wiki", bossWiki);
  admin.use("/api/agent-chat", chat);
  admin.use("/api/memory",memory);
  if (config.linked) admin.use("/api/number-a", numberA);
  admin.use(conversations, createSettingsRouter(wakeWorker));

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

  admin.post("/api/events/retry-failed", async (req, res) => {
    if (!requireXhr(req, res)) return;
    const { rowCount } = await pool.query(
      "UPDATE webhook_events SET error = NULL WHERE processed_at IS NULL AND error IS NOT NULL",
    );
    wakeWorker();
    res.json({ retried: rowCount ?? 0 });
  });

  admin.post("/api/events/:id/retry", async (req, res) => {
    if (!requireXhr(req, res)) return;
    const { rowCount } = await pool.query(
      "UPDATE webhook_events SET error = NULL WHERE id = $1 AND processed_at IS NULL AND error IS NOT NULL",
      [Number(req.params.id) || 0],
    );
    wakeWorker();
    res.json({ retried: rowCount ?? 0 });
  });

  admin.get("/api/learning", async (_req, res) => {
    res.json(await learningReport());
  });

  admin.post("/api/learning", express.json({limit:"2kb"}), async (req, res) => {
    if (!requireXhr(req,res)) return;
    const {boss,issue,enabled} = req.body ?? {};
    if (!(await setDefault(boss,issue,enabled))) {
      res.status(400).json({error:"Invalid setting or insufficient recent feedback."});
      return;
    }
    res.json({ok:true});
  });

  admin.get("/api/usage", async (_req, res) => {
    res.json(await usageReport());
  });

  admin.get("/api/agent-runs", async (req, res) => {
    const { rows } = await pool.query<{input:unknown;stages:unknown}>(
      `SELECT r.id, r.conversation_id, r.status, r.delivery_state, r.model, CASE WHEN r.delivery_source='boss-api' THEN NULL ELSE r.input END AS input, r.output, r.error, r.latency_ms,
              r.created_at, r.finished_at, c.wa_id, c.profile_name, r.context_usage,
              r.input_tokens, r.output_tokens,
              greatest(0,round(extract(epoch FROM r.created_at-batch.received)*1000))::float8 AS wait_ms,
              round(extract(epoch FROM r.finished_at-batch.received)*1000)::float8 AS total_ms,
              coalesce(batch.media,'[]'::jsonb) || r.stage_timings AS stages
       FROM agent_runs r
       JOIN conversations cv ON cv.id = r.conversation_id
       JOIN contacts c ON c.id = cv.contact_id
       LEFT JOIN LATERAL (
         SELECT min(m.created_at) AS received,
           jsonb_agg(t.item ORDER BY m.id,t.ordinality) FILTER (WHERE t.item IS NOT NULL) AS media
         FROM messages m
         LEFT JOIN media md ON md.message_id=m.id
         LEFT JOIN LATERAL jsonb_array_elements(md.stage_timings) WITH ORDINALITY t(item,ordinality) ON true
         WHERE m.conversation_id=cv.id AND m.direction='inbound' AND m.id<=r.trigger_message_id
           AND m.id>COALESCE((SELECT max(prev.trigger_message_id) FROM agent_runs prev
             WHERE prev.conversation_id=cv.id AND prev.trigger_message_id<r.trigger_message_id),0)
       ) batch ON true
       WHERE cv.channel='agent' AND cv.business_phone_number_id=$2
       ORDER BY r.id DESC
       LIMIT $1`,
      [limit(req.query.limit,100,500),config.channels.agent?.phoneNumberId],
    );
    // Older diagnostics recorded the full tool transcript without reliable tool names.
    for (const row of rows) {
      row.stages=safeTimings(row.stages);
      if (
        Array.isArray(row.input) &&
        row.input.some((message) => message?.role === "tool") &&
        row.input.some((message) => message?.role === "system" &&
          typeof message.content === "string" && message.content.includes("linked_read_chat"))
      ) {
        row.input = null;
      }
    }
    res.json(rows);
  });

  return admin;
}
