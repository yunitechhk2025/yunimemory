import { StageError } from "../diagnostics.ts";
// Calls to the WhatsApp Cloud API (Graph API).
import { config, type ChannelConfig } from "../config.ts";

export async function downloadMedia(
  accessToken: string,
  waMediaId: string,
  maxBytes: number,
): Promise<{ data: Buffer | null; mimeType: string | null }> {
  if (!accessToken) throw new Error("No access token configured for this channel");
  const headers = { Authorization: `Bearer ${accessToken}` };
  const signal = AbortSignal.timeout(30_000);

  // Step 1: media ID -> short-lived download URL.
  const metaRes = await fetch(`${config.graphUrl}/${encodeURIComponent(waMediaId)}`, { headers, signal });
  if (!metaRes.ok) throw new StageError("provider",`Media lookup failed: ${metaRes.status}`,metaRes.status);
  const meta = (await metaRes.json()) as { url?: string; mime_type?: string };
  if (!meta.url) throw new Error("Media lookup returned no url");

  // Step 2: download the file itself (also needs the token).
  const fileRes = await fetch(meta.url, { headers, signal });
  if (!fileRes.ok) throw new StageError("provider",`Media download failed: ${fileRes.status}`,fileRes.status);
  const mimeType = meta.mime_type ?? null;
  return { data: await readLimitedMedia(fileRes, maxBytes), mimeType };
}

async function readLimitedMedia(fileRes: Response, maxBytes: number): Promise<Buffer | null> {
  if (!fileRes.body || Number(fileRes.headers.get("content-length")) > maxBytes) {
    await fileRes.body?.cancel();
    return null;
  }
  const reader = fileRes.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, bytes);
  } finally {
    reader.releaseLock();
  }
}

export async function sendText(
  channel: ChannelConfig,
  to: string,
  body: string,
): Promise<{ waMessageId: string; request: object }> {
  return send(channel, { messaging_product: "whatsapp", recipient_type: "individual", to, type: "text", text: { body } });
}

/** Emoji reaction shown on the customer's own message bubble. */
export async function sendReaction(
  channel: ChannelConfig,
  to: string,
  waMessageId: string,
  emoji: string,
): Promise<void> {
  await send(channel, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "reaction",
    reaction: { message_id: waMessageId, emoji },
  });
}

/**
 * Blue ticks on this message (and every earlier one) plus "typing…".
 * WhatsApp clears the typing indicator on the next reply or after 25 seconds,
 * so the agent re-sends this about every 20 seconds until the reply goes out.
 */
export async function markReadWithTyping(
  channel: ChannelConfig,
  waMessageId: string,
  signal?: AbortSignal,
): Promise<void> {
  await post(
    channel,
    {
      messaging_product: "whatsapp",
      status: "read",
      message_id: waMessageId,
      typing_indicator: { type: "text" },
    },
    signal,
  );
}

async function send(channel: ChannelConfig, request: object): Promise<{ waMessageId: string; request: object }> {
  const result = (await post(channel, request)) as { messages?: { id?: string }[] };
  const waMessageId = result.messages?.[0]?.id;
  if (!waMessageId) throw new Error("Send response had no message id");
  return { waMessageId, request };
}

async function post(channel: ChannelConfig, request: object, signal?: AbortSignal): Promise<unknown> {
  if (channel.name !== "agent" || channel.phoneNumberId !== config.channels.agent?.phoneNumberId ||
      channel.phoneNumberId === config.channels.human?.phoneNumberId) {
    throw new Error("WhatsApp outbound operations are limited to the configured agent number");
  }
  if (!channel.accessToken || !channel.phoneNumberId) {
    throw new Error(`Channel ${channel.name} needs an access token and phone number ID to send`);
  }
  const res = await fetch(`${config.graphUrl}/${channel.phoneNumberId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${channel.accessToken}`, "content-type": "application/json" },
    body: JSON.stringify(request),
    signal,
  });
  if (!res.ok) throw new StageError("provider",`Send failed: ${res.status}`,res.status);
  return res.json();
}
