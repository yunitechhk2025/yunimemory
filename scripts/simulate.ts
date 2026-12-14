// Sends signed privacy fixtures through a disposable app, Graph mock, and model mock.
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import pg from "pg";

const MOCK_PORT = 4010;
const base = `http://localhost:${process.env.PORT || 3000}`;
const sent: { phoneId: string; body: any }[] = [];
const pictureBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==", "base64");
const voiceRequests: string[] = [];
const pictureCaption = "这张图片里面有什么？";
const card = "4111 1111 1111 1111";
const hkid = "A123456(3)";
const modelRequests: string[] = [];
const downloads: string[] = [];
const textOnlyCaption = "请根据说明回复：这是示例商品。";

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
    voiceRequests.push(await readBody(req));
    res.end(JSON.stringify({ text: `Voice test CVV is 123` }));
  } else if (url.endsWith("/chat/completions")) {
    const json = await readBody(req);
    modelRequests.push(json);
    const body = JSON.parse(json);
    const lastUser = [...body.messages].reverse().find((m: any) => m.role === "user");
    const text = Array.isArray(lastUser?.content)
      ? lastUser.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join(" ")
      : lastUser?.content;
    res.end(JSON.stringify({ choices: [{ message: { content: `模拟回答：${text}` } }] }));
  } else if (req.method === "POST" && url.endsWith("/messages")) {
    const phoneId = url.split("/").at(-2)!;
    sent.push({ phoneId, body: JSON.parse(await readBody(req)) });
    res.end(JSON.stringify({ messaging_product: "whatsapp", messages: [{ id: `wamid.sent.${Date.now()}.${sent.length}` }] }));
  } else {
    downloads.push(url);
    const image = url.includes("MEDIA_PICTURE");
    const mime = image ? "image/png" : "audio/ogg";
    if (url.startsWith("/download/")) {
      res.setHeader("content-type", mime);
      res.end(image ? pictureBytes : Buffer.from("OggS-local-test"));
    } else {
      res.end(JSON.stringify({ url: `http://localhost:${MOCK_PORT}/download/${url.split("/").at(-1)}`, mime_type: mime }));
    }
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
const pictureUser = "85293330000";
const textOnlyUser = "85294440000";
const humanCustomer = agentUser;

function pictureEventFor(user: string, caption: string, fixture = "safe") {
  return {
    channel: "agent" as const,
    payload: envelope(agentPhone, "85230000001", "messages", {
      contacts: [{ profile: { name: "Picture User" }, wa_id: user }],
      messages: [{
        from: user, id: `wamid.agent.picture.${run}.${user}`, timestamp: String(now), type: "image",
        image: { id: `MEDIA_PICTURE_${run}_${fixture}`, mime_type: "image/png", caption, filename: card },
      }],
    }),
  };
}

const pictureEvent = pictureEventFor(pictureUser, pictureCaption);
const posts: { channel: "agent" | "human"; payload: object }[] = [
  { channel: "human", payload: envelope(humanPhone, "85255832327", "messages", {
    messages: [{ from: humanCustomer, id: `wamid.human.picture.${run}`, timestamp: String(now - 2), type: "image",
      image: { id: `MEDIA_PICTURE_${run}_sensitive`, mime_type: "image/png", caption: `HKID ${hkid}` } }],
  }) },
  { channel: "human", payload: envelope(humanPhone, "85255832327", "messages", {
    messages: [{ from: humanCustomer, id: `wamid.human.audio.${run}`, timestamp: String(now - 1), type: "audio",
      audio: { id: `MEDIA_HUMAN_AUDIO_${run}`, mime_type: "audio/ogg" } }],
  }) },
  { channel: "agent", payload: envelope(agentPhone, "85230000001", "messages", {
    contacts: [{ profile: { name: "Agent User" }, wa_id: agentUser }],
    messages: [{ from: agentUser, id: `wamid.agent.text.${run}`, timestamp: String(now), type: "text", text: { body: `你们几点营业？ HKID ${hkid}` } }],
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
    message_echoes: [{ from: "85255832327", to: humanCustomer, id: `wamid.human.echo.${run}`, timestamp: String(now - 1), type: "text", text: { body: `已经发货，明天送到。card number: ${card}` } }],
  }) },
  pictureEvent,
  pictureEvent, // Meta redelivery must produce only one image reply.
  pictureEventFor(textOnlyUser, textOnlyCaption, "sensitive"),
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
  assert.equal(res.status, 200);
  console.log(`POST /webhook/${channel} -> ${res.status}`);
}

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (sent.filter((entry) => entry.body.type === "text").length >= 3) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const replies = sent.filter((entry) => entry.body.type === "text");
  const pictureReplies = replies.filter((entry) => entry.body.to === pictureUser);
  assert.equal(pictureReplies.length, 1, "Meta redelivery should produce one picture reply");
  assert.match(pictureReplies[0].body.text.body, /这张图片里面有什么/);
  assert.equal(replies.filter((entry) => entry.body.to === textOnlyUser).length, 1);
  assert.equal(replies.some((entry) => entry.phoneId === humanPhone), false);
  assert.equal(modelRequests.some((body) => body.includes(card) || body.includes(hkid)), false);

  const events = (await db.query("SELECT channel, payload FROM webhook_events")).rows;
  const messages = (await db.query(
    "SELECT cv.channel, m.text_body, m.raw FROM messages m JOIN conversations cv ON cv.id = m.conversation_id",
  )).rows;
  const media = (await db.query(
    `SELECT cv.channel, md.status, md.storage_path FROM media md
     JOIN messages m ON md.message_id = m.id JOIN conversations cv ON cv.id = m.conversation_id`,
  )).rows;
  assert.ok(events.length >= posts.length);
  for (const channel of ["agent", "human"]) {
    const stored = JSON.stringify([...events, ...messages].filter((item) => item.channel === channel));
    assert.equal(stored.includes(card), false);
    assert.equal(stored.includes(hkid), false);
    assert.match(stored, /ID REMOVED/);
    const channelMedia = media.filter((item) => item.channel === channel);
    assert.ok(channelMedia.length > 0);
    assert.ok(channelMedia.every((item) => item.status === "stored" && item.storage_path !== null));
  }
  assert.match(JSON.stringify(messages.filter((item) => item.channel === "human")), /CARD REMOVED/);
  assert.ok(downloads.some((url) => url.startsWith("/download/MEDIA_PICTURE")));
  assert.ok(modelRequests.some((body) => body.includes(`data:image/png;base64,${pictureBytes.toString("base64")}`)));
  assert.ok(voiceRequests.length >= 2, "Both numbers should send a voice fixture for transcription");
  assert.ok(voiceRequests.every((body) => body.includes("OggS-local-test")));
  const transcripts = (await db.query("SELECT text FROM transcripts")).rows;
  assert.ok(transcripts.length >= 2);
  assert.ok(transcripts.every((row) => row.text === "Voice test CVV is [CARD DETAIL REMOVED]"));
  if (process.env.ADMIN_PASSWORD) {
    const { rows } = await db.query("SELECT id FROM conversations WHERE channel = 'human' LIMIT 1");
    const res = await fetch(`${base}/admin/api/conversations/${rows[0].id}/reply`, {
      method: "POST",
      headers: {
        Authorization: "Basic " + Buffer.from(`fixture:${process.env.ADMIN_PASSWORD}`).toString("base64"),
        "Content-Type": "application/json",
        "X-Requested-With": "yunimemory",
      },
      body: JSON.stringify({ text: `Card number: ${card}` }),
    });
    assert.equal(res.status, 400, "The staff reply must be rejected");
    assert.equal(sent.some((entry) => entry.phoneId === humanPhone && entry.body.type === "text"), false);
  }
  console.log("Privacy simulation passed for webhook storage, screened media, duplicate delivery, and model requests.");
} finally {
  await db.end();
  mock.close();
}
