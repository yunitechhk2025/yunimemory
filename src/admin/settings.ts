import {qwen} from "../qwen.ts";
import {flashLiteOnly} from "../config.ts";
import {geminiRouting,saveGeminiTransport} from "../gemini-routing.ts";
import {allowedModel} from "../model-policy.ts";
import { randomBytes } from "node:crypto";
import express from "express";
import { briefSettings, saveBriefSettings } from "../briefs.ts";
import { pool } from "../db.ts";
import {
  disconnectGoogle,
  finishGoogleAuth,
  googleAuthUrl,
  googleAccessCheck,
  googleView,
  saveGoogleClient,
} from "../google.ts";
import { GEMINI_OPENAI_BASE, checkAllRoutes, listRoutes, setEnvLlmPriority, testRoute } from "../llm.ts";
import { clearTranscribeConfig, saveTranscribeConfig, transcribeView } from "../transcribe.ts";
import { requireXhr } from "./request.ts";

export function createSettingsRouter(wakeWorker: () => void) {
  const router = express.Router();

  if(flashLiteOnly){
    router.all(["/api/models","/api/models/:id","/api/transcribe","/api/gemini-routing"],(req,res,next)=>{
      if(req.method==="GET" || req.method==="HEAD" ||
        (req.method==="POST" && ["/api/models/check","/api/models/test"].includes(req.path))) return next();
      if(!requireXhr(req,res)) return;
      res.status(409).json({error:qwen?"Qwen Plus and Flash Lite are managed by the server.":"Flash Lite is managed by the server."});
    });
  }
  router.get("/api/gemini-routing", async (_req,res) => {
    res.json({...await geminiRouting(),...(flashLiteOnly && {flashLiteOnly:true})});
  });
  router.post("/api/gemini-routing", (req,res,next) => {
    if (requireXhr(req,res)) next();
  }, express.json({limit:"1kb"}), async (req,res) => {
    const transport = req.body?.transport;
    if ((transport !== "native" && transport !== "compat") || Object.keys(req.body).length !== 1) {
      res.status(400).json({error:"Choose Google GenAI SDK or OpenAI-compatible."});
      return;
    }
    if (!await saveGeminiTransport(transport)) {
      res.status(409).json({error:"The server has locked Gemini to OpenAI-compatible mode."});
      return;
    }
    res.json({...await geminiRouting(),...(flashLiteOnly && {flashLiteOnly:true})});
  });

  router.get("/api/models", async (_req, res) => {
    res.json(await listRoutes());
  });

  router.post("/api/models", express.json({ limit: "32kb" }), async (req, res) => {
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
    if(!allowedModel(model,baseUrl)){
      res.status(400).json({error:"This model or endpoint is blocked."});
      return;
    }
    const { rows } = await pool.query(
      `INSERT INTO llm_routes (provider, model, base_url, api_key, priority)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [provider, model, baseUrl, apiKey, priority],
    );
    res.status(201).json({ id: String(rows[0].id) });
  });

  router.post("/api/models/test", express.json({ limit: "8kb" }), async (req, res) => {
    if (!requireXhr(req, res)) return;
    const raw = req.body?.id;
    const id = raw === undefined || raw === null || raw === "" ? undefined : Number(raw);
    if (id !== undefined && !Number.isInteger(id)) {
      res.status(400).json({ ok: false, model: "", error: "Invalid id" });
      return;
    }
    res.json(await testRoute(id));
  });

  router.post("/api/models/check", async (req, res) => {
    if (!requireXhr(req, res)) return;
    res.json(await checkAllRoutes());
  });

  router.post("/api/models/:id", express.json({ limit: "8kb" }), async (req, res) => {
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
      if(req.body.enabled && !(await listRoutes()).some(row=>row.id===String(id) && !row.blocked)){
        res.status(400).json({error:"Model unavailable or blocked."});
        return;
      }
      await pool.query("UPDATE llm_routes SET enabled = $2 WHERE id = $1", [id, Boolean(req.body.enabled)]);
    }
    if (Number.isInteger(req.body?.priority) && req.body.priority >= 0 && req.body.priority <= 1000) {
      await pool.query("UPDATE llm_routes SET priority = $2 WHERE id = $1", [id, req.body.priority]);
    }
    res.json({ ok: true });
  });

  router.delete("/api/models/:id", async (req, res) => {
    if (!requireXhr(req, res)) return;
    await pool.query("DELETE FROM llm_routes WHERE id = $1", [Number(req.params.id) || 0]);
    res.json({ ok: true });
  });

  router.get("/api/boss", async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT b.wa_id, b.label, b.created_at, c.profile_name, b.archive_grant IS NOT NULL AS archive_enabled
       FROM boss_numbers b LEFT JOIN contacts c ON c.wa_id = b.wa_id
       ORDER BY b.created_at`,
    );
    res.json(rows);
  });

  router.post("/api/boss", express.json({ limit: "8kb" }), async (req, res) => {
    if (!requireXhr(req, res)) return;
    const waId = typeof req.body?.number === "string" ? req.body.number.replace(/\D/g, "") : "";
    const label = typeof req.body?.label === "string" ? req.body.label.trim().slice(0, 80) : "";
    if (!/^[0-9]{6,20}$/.test(waId)) {
      res.status(400).json({ error: "Enter the full number with country code, e.g. +852 5123 4567." });
      return;
    }
    const archive = req.body?.archive_enabled;
    if (archive !== undefined && typeof archive !== "boolean") {
      res.status(400).json({ error: "Expected a boolean archive_enabled value." });
      return;
    }
    await pool.query(
      `INSERT INTO boss_numbers (wa_id, label, archive_grant)
       VALUES ($1, $2, ${archive === false ? "NULL" : "DEFAULT"})
       ON CONFLICT (wa_id) DO UPDATE SET label = EXCLUDED.label`,
      [waId, label],
    );
    res.json({ ok: true, waId });
  });

  router.post("/api/boss/:waId/archive", express.json({ limit: "1kb" }), async (req, res) => {
    if (!requireXhr(req, res)) return;
    if (!/^[0-9]{6,20}$/.test(req.params.waId) || typeof req.body?.enabled !== "boolean") {
      res.status(400).json({ error: "Expected a boss number and a boolean enabled value." });
      return;
    }
    const result = await pool.query(
      `UPDATE boss_numbers SET archive_grant = CASE WHEN $2 THEN COALESCE(archive_grant, gen_random_uuid()) END
       WHERE wa_id = $1`, [req.params.waId, req.body.enabled]);
    if (!result.rowCount) {
      res.status(404).json({ error: "Boss number not found." });
      return;
    }
    res.json({ ok: true, enabled: req.body.enabled });
  });

  router.delete("/api/boss/:waId", async (req, res) => {
    if (!requireXhr(req, res)) return;
    await pool.query("DELETE FROM boss_numbers WHERE wa_id = $1", [String(req.params.waId)]);
    res.json({ ok: true });
  });

  router.get("/api/briefs", async (_req, res) => {
    res.json(await briefSettings());
  });

  router.post("/api/briefs", express.json({ limit: "2kb" }), async (req, res) => {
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

  router.get("/api/google", async (_req, res) => {
    res.json(await googleView());
  });

  router.post("/api/google/client", express.json({ limit: "8kb" }), async (req, res) => {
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

  router.post("/api/google/disconnect", async (req, res) => {
    if (!requireXhr(req, res)) return;
    await disconnectGoogle();
    res.json({ ok: true });
  });

  router.post("/api/google/test", async (req, res) => {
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

  router.get("/google/connect", async (req, res) => {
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

  router.get("/google/callback", async (req, res) => {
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


  router.get("/api/transcribe", async (_req, res) => {
    res.json(await transcribeView());
  });

  router.post("/api/transcribe", express.json({ limit: "8kb" }), async (req, res) => {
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
    wakeWorker();
    res.json(await transcribeView());
  });

  router.delete("/api/transcribe", async (req, res) => {
    if (!requireXhr(req, res)) return;
    await clearTranscribeConfig();
    wakeWorker();
    res.json(await transcribeView());
  });

  return router;
}
