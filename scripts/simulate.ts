// Local end-to-end test without Meta: starts a fake Graph API + fake
// transcription API on port 4010, then posts signed sample webhooks
// (one text message, one voice note, one delivery status) to the collector.
//
// Run the collector with these overrides in .env first:
//   GRAPH_BASE_URL=http://localhost:4010
//   WA_ACCESS_TOKEN=test-token
//   TRANSCRIBE_BASE_URL=http://localhost:4010
//   TRANSCRIBE_API_KEY=test-key
import { createHmac } from "node:crypto";
import { createServer } from "node:http";

const MOCK_PORT = 4010;
const target = `http://localhost:${process.env.PORT || 3000}/webhook`;
const appSecret = process.env.WA_APP_SECRET;
if (!appSecret) throw new Error("WA_APP_SECRET is not set");

const mock = createServer((req, res) => {
  const url = req.url ?? "";
  if (url.endsWith("/audio/transcriptions")) {
    req.resume();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ text: "This is a simulated transcript.", language: "en" }));
  } else if (url.startsWith("/download/")) {
    res.setHeader("content-type", "audio/ogg");
    res.end(Buffer.from("OggS-fake-audio-bytes"));
  } else {
    // Media lookup: /{media-id} or /{version}/{media-id}
    const mediaId = url.split("/").pop();
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        url: `http://localhost:${MOCK_PORT}/download/${mediaId}`,
        mime_type: "audio/ogg; codecs=opus",
      }),
    );
  }
}).listen(MOCK_PORT);

const now = Math.floor(Date.now() / 1000);
const run = Date.now();
const customer = "60123456789";

function envelope(value: object) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "WABA_ID",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "60300000000", phone_number_id: "PHONE_NUMBER_ID" },
              ...value,
            },
          },
        ],
      },
    ],
  };
}

const contacts = [{ profile: { name: "Test Customer" }, wa_id: customer }];
const payloads = [
  envelope({
    contacts,
    messages: [
      { from: customer, id: `wamid.text.${run}`, timestamp: String(now), type: "text", text: { body: "Hello, I want to ask about my order" } },
    ],
  }),
  envelope({
    contacts,
    messages: [
      {
        from: customer,
        id: `wamid.audio.${run}`,
        timestamp: String(now + 1),
        type: "audio",
        audio: { id: `MEDIA_${run}`, mime_type: "audio/ogg; codecs=opus", voice: true },
      },
    ],
  }),
  envelope({
    statuses: [{ id: `wamid.outbound.${run}`, status: "delivered", timestamp: String(now + 2), recipient_id: customer }],
  }),
];

for (const payload of payloads) {
  const body = JSON.stringify(payload);
  const signature = "sha256=" + createHmac("sha256", appSecret).update(body).digest("hex");
  const res = await fetch(target, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": signature },
    body,
  });
  console.log(`POST ${target} -> ${res.status}`);
}

console.log("Waiting 15s so the collector can fetch media from the mock server...");
await new Promise((resolve) => setTimeout(resolve, 15000));
mock.close();
