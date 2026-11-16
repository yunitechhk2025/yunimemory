import { createHmac, timingSafeEqual } from "node:crypto";
import express from "express";
import { config } from "./config.ts";
import { applySchema, pool } from "./db.ts";
import { kick, runWorker } from "./worker.ts";

function isValidSignature(body: Buffer, header: string | undefined): boolean {
  if (!header) return false;
  const expected = Buffer.from(
    "sha256=" + createHmac("sha256", config.appSecret).update(body).digest("hex"),
  );
  const received = Buffer.from(header);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

const app = express();

app.get("/health", async (_req, res) => {
  await pool.query("SELECT 1");
  res.json({ ok: true });
});

// Meta calls this once when you register the webhook URL.
app.get("/webhook", (req, res) => {
  if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === config.verifyToken) {
    res.status(200).send(String(req.query["hub.challenge"] ?? ""));
  } else {
    res.sendStatus(403);
  }
});

// Meta posts every message / status here. We only verify and store the raw
// payload before answering, so Meta gets its 200 fast; the worker does the rest.
app.post("/webhook", express.raw({ type: () => true, limit: "5mb" }), async (req, res) => {
  const body: unknown = req.body;
  if (!Buffer.isBuffer(body) || !isValidSignature(body, req.get("x-hub-signature-256"))) {
    res.sendStatus(401);
    return;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    res.sendStatus(400);
    return;
  }
  await pool.query("INSERT INTO webhook_events (payload) VALUES ($1)", [JSON.stringify(payload)]);
  res.sendStatus(200);
  kick();
});

await applySchema();
app.listen(config.port, () => {
  console.log(`WhatsApp collector listening on port ${config.port}`);
});
void runWorker();
