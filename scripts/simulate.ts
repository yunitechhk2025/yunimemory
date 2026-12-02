// Local end-to-end test without Meta: starts a fake Graph API + fake
// transcription + fake LLM on port 4010, then posts signed sample webhooks
// to both numbers:
//   agent: a text question and a voice note -> the agent should reply
//   human: a customer message and a staff reply from the Business app -> recorded only
//
// Run the server with the local settings in .env (GRAPH_BASE_URL,
// TRANSCRIBE_BASE_URL and LLM_BASE_URL pointing at http://localhost:4010).
import { createHmac } from "node:crypto";
import { createServer } from "node:http";

const MOCK_PORT = 4010;
const base = `http://localhost:${process.env.PORT || 3000}`;
const sent: { phoneId: string; body: any }[] = [];

function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

const mock = createServer(async (req, res) => {
  const url = req.url ?? "";
  res.setHeader("content-type", "application/json");
  if (url.endsWith("/audio/transcriptions")) {
    req.resume();
    res.end(JSON.stringify({ text: "请问可以送货到九龙吗？", language: "zh" }));
  } else if (url.endsWith("/chat/completions")) {
    const body = JSON.parse(await readBody(req));
    const lastUser = [...body.messages].reverse().find((m: any) => m.role === "user");
    res.end(JSON.stringify({ choices: [{ message: { content: `模拟回答：${lastUser?.content}` } }] }));
  } else if (req.method === "POST" && url.endsWith("/messages")) {
    const phoneId = url.split("/").at(-2)!;
    sent.push({ phoneId, body: JSON.parse(await readBody(req)) });
    res.end(JSON.stringify({ messaging_product: "whatsapp", messages: [{ id: `wamid.sent.${Date.now()}.${sent.length}` }] }));
  } else if (url.startsWith("/download/")) {
    res.setHeader("content-type", "audio/ogg");
    res.end(Buffer.from("OggS-fake-audio-bytes"));
  } else {
    // Media lookup: /{media-id} or /{version}/{media-id}
    res.end(JSON.stringify({ url: `http://localhost:${MOCK_PORT}/download/${url.split("/").pop()}`, mime_type: "audio/ogg; codecs=opus" }));
  }
}).listen(MOCK_PORT);

const now = Math.floor(Date.now() / 1000);
const run = Date.now();

function envelope(phoneId: string, display: string, field: string, value: object) {
  return {
    object: "whatsapp_business_account",
    entry: [{ id: "WABA_ID", changes: [{ field, value: {
      messaging_product: "whatsapp",
      metadata: { display_phone_number: display, phone_number_id: phoneId },
      ...value,
    } }] }],
  };
}

const agentPhone = process.env.WA_AGENT_PHONE_NUMBER_ID || "AGENT_PHONE_ID";
const humanPhone = process.env.WA_HUMAN_PHONE_NUMBER_ID || "HUMAN_PHONE_ID";
const agentUser = "85291110000";
const humanCustomer = "85292220000";

const posts: { channel: "agent" | "human"; payload: object }[] = [
  { channel: "agent", payload: envelope(agentPhone, "85230000001", "messages", {
    contacts: [{ profile: { name: "Agent User" }, wa_id: agentUser }],
    messages: [{ from: agentUser, id: `wamid.agent.text.${run}`, timestamp: String(now), type: "text", text: { body: "你们几点营业？" } }],
  }) },
  { channel: "agent", payload: envelope(agentPhone, "85230000001", "messages", {
    contacts: [{ profile: { name: "Agent User" }, wa_id: agentUser }],
    messages: [{ from: agentUser, id: `wamid.agent.audio.${run}`, timestamp: String(now + 1), type: "audio",
      audio: { id: `MEDIA_AGENT_${run}`, mime_type: "audio/ogg; codecs=opus", voice: true } }],
  }) },
  { channel: "human", payload: envelope(humanPhone, "85255832327", "messages", {
    contacts: [{ profile: { name: "Human Customer" }, wa_id: humanCustomer }],
    messages: [{ from: humanCustomer, id: `wamid.human.in.${run}`, timestamp: String(now), type: "text", text: { body: "我的订单到哪了？" } }],
  }) },
  { channel: "human", payload: envelope(humanPhone, "85255832327", "smb_message_echoes", {
    message_echoes: [{ from: "85255832327", to: humanCustomer, id: `wamid.human.echo.${run}`, timestamp: String(now + 5), type: "text", text: { body: "已经发货，明天送到。" } }],
  }) },
];

for (const { channel, payload } of posts) {
  const secret = process.env[channel === "agent" ? "WA_AGENT_APP_SECRET" : "WA_HUMAN_APP_SECRET"];
  if (!secret) throw new Error(`App secret for ${channel} is not set`);
  const body = JSON.stringify(payload);
  const signature = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
  const res = await fetch(`${base}/webhook/${channel}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": signature },
    body,
  });
  console.log(`POST /webhook/${channel} -> ${res.status}`);
}

console.log("Waiting 15s for ingest, media download, transcription and agent replies...");
await new Promise((resolve) => setTimeout(resolve, 15000));
console.log(`Replies the server sent through the fake Graph API: ${sent.length}`);
for (const s of sent) console.log(`  via ${s.phoneId} to ${s.body.to}: ${s.body.text?.body}`);
mock.close();
