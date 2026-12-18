import { createHmac, timingSafeEqual } from "node:crypto";
import express from "express";
import { admin } from "./admin.ts";
import { config, isBusinessPhoneNumberId, type ChannelConfig } from "./config.ts";
import { applySchema, pool } from "./db.ts";
import { sanitizeWebhook } from "./sensitive.ts";
import { kick, runWorker } from "./worker.ts";

function isValidSignature(appSecret: string, body: Buffer, header: string | undefined): boolean {
  if (!header) return false;
  const expected = Buffer.from("sha256=" + createHmac("sha256", appSecret).update(body).digest("hex"));
  const received = Buffer.from(header);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function channelFor(name: string): ChannelConfig | undefined {
  return name === "human" || name === "agent" ? config.channels[name] : undefined;
}

const app = express();

app.get("/health", async (_req, res) => {
  await pool.query("SELECT 1");
  res.json({ ok: true });
});

app.use("/admin", admin);

// Meta calls this once when you register the webhook URL.
app.get("/webhook/:channel", (req, res) => {
  const channel = channelFor(req.params.channel);
  if (
    channel &&
    req.query["hub.mode"] === "subscribe" &&
    req.query["hub.verify_token"] === channel.verifyToken
  ) {
    res.status(200).send(String(req.query["hub.challenge"] ?? ""));
  } else {
    res.sendStatus(403);
  }
});

// Meta posts every message / status here. We only verify and store a sanitized
// payload before answering, so Meta gets its 200 fast; the worker does the rest.
app.post("/webhook/:channel", express.raw({ type: () => true, limit: "5mb" }), async (req, res) => {
  const channel = channelFor(req.params.channel);
  if (!channel) {
    res.sendStatus(404);
    return;
  }
  const body: unknown = req.body;
  if (!Buffer.isBuffer(body) || !isValidSignature(channel.appSecret, body, req.get("x-hub-signature-256"))) {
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
  if (!payload || typeof payload !== "object" || !("object" in payload) ||
      payload.object !== "whatsapp_business_account") {
    res.sendStatus(200);
    return;
  }
  const businessPayload = sanitizeWebhook(payload, isBusinessPhoneNumberId);
  if (businessPayload.entry.length === 0) {
    res.sendStatus(200);
    return;
  }
  await pool.query("INSERT INTO webhook_events (channel, payload) VALUES ($1, $2)", [
    channel.name,
    JSON.stringify(businessPayload),
  ]);
  res.sendStatus(200);
  kick();
});

await applySchema();
const enabled = Object.values(config.channels).filter(Boolean).map((c) => c!.name);
app.listen(config.port, () => {
  console.log(`Yuni memory listening on port ${config.port}; channels: ${enabled.join(", ") || "none"}`);
});
void runWorker();
