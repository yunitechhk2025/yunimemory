// Local end-to-end test without Meta: starts a fake Graph API + fake
// transcription + fake LLM on port 4010, then posts signed sample webhooks
// to both numbers:
//   agent: text, a voice note, and a picture with a caption -> the agent should reply
//   human: a customer message and a staff reply from the Business app -> recorded only
//
// Run the server with the local settings in .env (GRAPH_BASE_URL,
// TRANSCRIBE_BASE_URL and LLM_BASE_URL pointing at http://localhost:4010).
import { createHmac } from "node:crypto";
import { createServer } from "node:http";

const MOCK_PORT = 4010;
const base = `http://localhost:${process.env.PORT || 3000}`;
const sent: { phoneId: string; body: any }[] = [];
const pictureCaption = "这张图片里面有什么？";
const pictureBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==";
const pictureDataUrl = `data:image/png;base64,${pictureBase64}`;
const pictureReply = "模拟图片回答：收到图片和说明。";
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
    req.resume();
    res.end(JSON.stringify({ text: "请问可以送货到九龙吗？", language: "zh" }));
  } else if (url.endsWith("/chat/completions")) {
    const body = JSON.parse(await readBody(req));
    const lastUser = [...body.messages].reverse().find((m: any) => m.role === "user");
    const content = lastUser?.content;
    if (Array.isArray(content) && content.some((part) => part.type === "text" && part.text === textOnlyCaption)) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: "This mock route cannot read this picture." }));
      return;
    }
    const pictureReceived = Array.isArray(content) &&
      content.some((part) => part.type === "text" && part.text === pictureCaption) &&
      content.some((part) => part.type === "image_url" && part.image_url.url === pictureDataUrl);
    res.end(JSON.stringify({ choices: [{ message: { content: pictureReceived ? pictureReply : `模拟回答：${content}` } }] }));
  } else if (req.method === "POST" && url.endsWith("/messages")) {
    const phoneId = url.split("/").at(-2)!;
    sent.push({ phoneId, body: JSON.parse(await readBody(req)) });
    res.end(JSON.stringify({ messaging_product: "whatsapp", messages: [{ id: `wamid.sent.${Date.now()}.${sent.length}` }] }));
  } else if (url.startsWith("/download/MEDIA_PICTURE_")) {
    res.setHeader("content-type", "image/png");
    res.end(Buffer.from(pictureBase64, "base64"));
  } else if (url.startsWith("/download/")) {
    res.setHeader("content-type", "audio/ogg");
    res.end(Buffer.from("OggS-fake-audio-bytes"));
  } else {
    // Media lookup: /{media-id} or /{version}/{media-id}
    const mediaId = url.split("/").pop();
    const mimeType = mediaId?.startsWith("MEDIA_PICTURE_") ? "image/png" : "audio/ogg; codecs=opus";
    res.end(JSON.stringify({ url: `http://localhost:${MOCK_PORT}/download/${mediaId}`, mime_type: mimeType }));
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
const humanCustomer = "85292220000";

function pictureEventFor(user: string, caption: string) {
  return {
    channel: "agent" as const,
    payload: envelope(agentPhone, "85230000001", "messages", {
      contacts: [{ profile: { name: "Picture User" }, wa_id: user }],
      messages: [{
        from: user, id: `wamid.agent.picture.${run}.${user}`, timestamp: String(now), type: "image",
        image: { id: `MEDIA_PICTURE_${run}`, mime_type: "image/png", caption },
      }],
    }),
  };
}

const pictureEvent = pictureEventFor(pictureUser, pictureCaption);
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
  pictureEvent,
  pictureEvent, // Meta redelivery must produce only one image reply.
  pictureEventFor(textOnlyUser, textOnlyCaption),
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
const replies = sent.filter((s) => s.body.type === "text");
console.log(`Text replies the server sent through the fake Graph API: ${replies.length}`);
for (const s of replies) console.log(`  via ${s.phoneId} to ${s.body.to}: ${s.body.text.body}`);
mock.close();
const pictureReplies = replies.filter((s) => s.phoneId === agentPhone && s.body.to === pictureUser);
if (pictureReplies.length !== 1 || pictureReplies[0].body.text.body !== pictureReply) {
  throw new Error("Expected one reply for the picture with its image data and caption.");
}
const fallbackReplies = replies.filter((s) => s.phoneId === agentPhone && s.body.to === textOnlyUser);
if (fallbackReplies.length !== 1 || !fallbackReplies[0].body.text.body.includes(textOnlyCaption)) {
  throw new Error("Expected one caption-based reply after the mock model rejects the picture.");
}
