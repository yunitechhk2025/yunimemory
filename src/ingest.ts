// Turns a sanitized webhook payload into contacts / conversations / messages / media rows.
import type pg from "pg";
import { acknowledgeInbound } from "./agent.ts";
import { config, type ChannelConfig, type ChannelName } from "./config.ts";
import { pool } from "./db.ts";
import { sanitizeWebhook } from "./sensitive.ts";

const MEDIA_TYPES = ["audio", "image", "video", "document", "sticker"];

interface Metadata {
  phone_number_id?: string;
  display_phone_number?: string;
}

// Only the fields we read; the full object is stored in messages.raw.
interface WaMessage {
  id: string;
  from?: string;
  to?: string;
  timestamp: string;
  type: string;
  context?: { id?: string };
  text?: { body?: string };
  button?: { text?: string };
  interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
  [key: string]: unknown;
}

interface WaStatus {
  id: string;
  status: string;
  timestamp: string;
  recipient_id?: string;
}

function toDate(unixSeconds: string): Date {
  const date = new Date(Number(unixSeconds) * 1000);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid timestamp: ${unixSeconds}`);
  return date;
}

interface Origin {
  channel: ChannelName | null;
  direction: "inbound" | "outbound";
  senderType: "customer" | "staff" | "agent";
  source: "webhook" | "echo" | "api";
}

function extractText(msg: WaMessage): string | null {
  const mediaPart = msg[msg.type] as { caption?: string } | undefined;
  return (
    msg.text?.body ??
    mediaPart?.caption ??
    msg.button?.text ??
    msg.interactive?.button_reply?.title ??
    msg.interactive?.list_reply?.title ??
    null
  );
}

interface AgentInbound {
  waId: string;
  waMessageId: string;
}

async function saveMessage(
  db: pg.PoolClient,
  metadata: Metadata,
  msg: WaMessage,
  origin: Origin,
  contactWaId: string | undefined,
  profileName: string | undefined,
): Promise<AgentInbound | null> {
  if (!contactWaId) throw new Error(`Message ${msg.id} has no customer WhatsApp ID`);
  if (!metadata.phone_number_id) throw new Error(`Message ${msg.id} has no business phone_number_id`);
  const sentAt = toDate(msg.timestamp);

  const contact = await db.query(
    `INSERT INTO contacts (wa_id, profile_name) VALUES ($1, $2)
     ON CONFLICT (wa_id) DO UPDATE
       SET profile_name = COALESCE(EXCLUDED.profile_name, contacts.profile_name)
     RETURNING id`,
    [contactWaId, profileName ?? null],
  );

  const conversation = await db.query(
    `INSERT INTO conversations
       (contact_id, business_phone_number_id, business_display_number, last_message_at, channel)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (business_phone_number_id, contact_id) DO UPDATE
       SET last_message_at = GREATEST(conversations.last_message_at, EXCLUDED.last_message_at),
           business_display_number =
             COALESCE(EXCLUDED.business_display_number, conversations.business_display_number),
           channel = COALESCE(EXCLUDED.channel, conversations.channel)
     RETURNING id`,
    [contact.rows[0].id, metadata.phone_number_id, metadata.display_phone_number ?? null, sentAt, origin.channel],
  );

  const inserted = await db.query(
    `INSERT INTO messages
       (wa_message_id, conversation_id, direction, type, text_body, reply_to_wa_message_id, sent_at, raw,
        sender_type, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (wa_message_id) DO NOTHING
     RETURNING id`,
    [
      msg.id,
      conversation.rows[0].id,
      origin.direction,
      msg.type,
      extractText(msg),
      msg.context?.id ?? null,
      sentAt,
      JSON.stringify(msg),
      origin.senderType,
      origin.source,
    ],
  );
  if (inserted.rowCount === 0) return null; // duplicate delivery

  if (MEDIA_TYPES.includes(msg.type)) {
    const part = msg[msg.type] as { id?: string; mime_type?: string } | undefined;
    if (part?.id) {
      await db.query(
        `INSERT INTO media (message_id, wa_media_id, kind, mime_type) VALUES ($1, $2, $3, $4)`,
        [inserted.rows[0].id, part.id, msg.type, part.mime_type ?? null],
      );
    }
  }

  // Customers and boss numbers both get the ack. Only a newly stored inbound
  // message on the agent number; the human number is never acked or replied to.
  const agentNumber = config.channels.agent?.phoneNumberId;
  if (
    origin.channel === "agent" &&
    origin.direction === "inbound" &&
    agentNumber &&
    metadata.phone_number_id === agentNumber
  ) {
    return { waId: contactWaId, waMessageId: msg.id };
  }
  return null;
}

async function saveStatus(db: pg.PoolClient, status: WaStatus): Promise<void> {
  await db.query(
    `INSERT INTO message_status_events (wa_message_id, status, recipient_wa_id, occurred_at, raw)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT DO NOTHING`,
    [status.id, status.status, status.recipient_id ?? null, toDate(status.timestamp), JSON.stringify(status)],
  );
}

/**
 * The channel a business number belongs to. One Meta app (= one webhook URL)
 * can deliver events for several numbers, so the URL's channel is only a
 * fallback when that channel has no phone number ID configured.
 */
export function resolveChannel(
  phoneNumberId: string | undefined,
  webhookChannel: ChannelName | null,
  channels: Record<ChannelName, ChannelConfig | undefined> = config.channels,
): ChannelName | null {
  if (phoneNumberId) {
    if (phoneNumberId === channels.human?.phoneNumberId) return "human";
    if (phoneNumberId === channels.agent?.phoneNumberId) return "agent";
  }
  if (!phoneNumberId || !(webhookChannel && channels[webhookChannel]?.phoneNumberId)) return webhookChannel;
  throw new Error(
    `Event for unassigned phone_number_id ${phoneNumberId} arrived on the ${webhookChannel} webhook; ` +
      `set WA_HUMAN_PHONE_NUMBER_ID or WA_AGENT_PHONE_NUMBER_ID to ${phoneNumberId} to assign it to a channel`,
  );
}

async function ingestPayload(db: pg.PoolClient, payload: any, webhookChannel: ChannelName | null): Promise<AgentInbound[]> {
  const inbound: AgentInbound[] = [];
  for (const entry of payload?.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value ?? {};
      const metadata: Metadata = value.metadata ?? {};
      const channel = resolveChannel(metadata.phone_number_id, webhookChannel);
      const names = new Map<string, string | undefined>(
        (value.contacts ?? []).map((c: any) => [c.wa_id, c.profile?.name]),
      );

      // Messages customers sent to the business number.
      for (const msg of (value.messages ?? []) as WaMessage[]) {
        const origin: Origin = { channel, direction: "inbound", senderType: "customer", source: "webhook" };
        const saved = await saveMessage(db, metadata, msg, origin, msg.from, msg.from ? names.get(msg.from) : undefined);
        if (saved) inbound.push(saved);
      }
      // Messages staff sent from the WhatsApp Business app (coexistence mode,
      // webhook field "smb_message_echoes").
      for (const msg of (value.message_echoes ?? []) as WaMessage[]) {
        const origin: Origin = { channel, direction: "outbound", senderType: "staff", source: "echo" };
        await saveMessage(db, metadata, msg, origin, msg.to, msg.to ? names.get(msg.to) : undefined);
      }
      for (const status of (value.statuses ?? []) as WaStatus[]) {
        await saveStatus(db, status);
      }
    }
  }
  return inbound;
}

/** Normalizes every stored webhook event that has not been processed yet. */
export async function ingestPendingEvents(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT id, channel, payload FROM webhook_events
     WHERE processed_at IS NULL AND error IS NULL
     ORDER BY id LIMIT 100`,
  );
  for (const event of rows) {
    const db = await pool.connect();
    let inbound: AgentInbound[] = [];
    try {
      await db.query("BEGIN");
      inbound = await ingestPayload(db, sanitizeWebhook(event.payload), event.channel);
      await db.query("UPDATE webhook_events SET processed_at = now() WHERE id = $1", [event.id]);
      await db.query("COMMIT");
    } catch (err) {
      inbound = [];
      await db.query("ROLLBACK");
      // Keep the sanitized event and record why it failed; clear `error` to retry it.
      await pool.query("UPDATE webhook_events SET error = $2 WHERE id = $1", [event.id, "Could not normalize WhatsApp event"]);
      console.error(`webhook event ${event.id} failed to ingest`);
    } finally {
      db.release();
    }
    // After commit, and before this function returns to download media.
    // Not awaited, so Graph latency cannot hold ingest or the later reply.
    for (const message of inbound) acknowledgeInbound(message.waId, message.waMessageId);
  }
}
