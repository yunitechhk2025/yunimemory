// Turns a raw webhook payload into contacts / conversations / messages / media rows.
import type pg from "pg";
import { pool } from "./db.ts";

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
  return new Date(Number(unixSeconds) * 1000);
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

async function saveMessage(
  db: pg.PoolClient,
  metadata: Metadata,
  msg: WaMessage,
  direction: "inbound" | "outbound",
  contactWaId: string | undefined,
  profileName: string | undefined,
): Promise<void> {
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
       (contact_id, business_phone_number_id, business_display_number, last_message_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (business_phone_number_id, contact_id) DO UPDATE
       SET last_message_at = GREATEST(conversations.last_message_at, EXCLUDED.last_message_at),
           business_display_number =
             COALESCE(EXCLUDED.business_display_number, conversations.business_display_number)
     RETURNING id`,
    [contact.rows[0].id, metadata.phone_number_id, metadata.display_phone_number ?? null, sentAt],
  );

  const inserted = await db.query(
    `INSERT INTO messages
       (wa_message_id, conversation_id, direction, type, text_body, reply_to_wa_message_id, sent_at, raw)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (wa_message_id) DO NOTHING
     RETURNING id`,
    [
      msg.id,
      conversation.rows[0].id,
      direction,
      msg.type,
      extractText(msg),
      msg.context?.id ?? null,
      sentAt,
      JSON.stringify(msg),
    ],
  );
  if (inserted.rowCount === 0) return; // duplicate delivery

  if (MEDIA_TYPES.includes(msg.type)) {
    const part = msg[msg.type] as { id?: string; mime_type?: string } | undefined;
    if (part?.id) {
      await db.query(
        `INSERT INTO media (message_id, wa_media_id, kind, mime_type) VALUES ($1, $2, $3, $4)`,
        [inserted.rows[0].id, part.id, msg.type, part.mime_type ?? null],
      );
    }
  }
}

async function saveStatus(db: pg.PoolClient, status: WaStatus): Promise<void> {
  await db.query(
    `INSERT INTO message_status_events (wa_message_id, status, recipient_wa_id, occurred_at, raw)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT DO NOTHING`,
    [status.id, status.status, status.recipient_id ?? null, toDate(status.timestamp), JSON.stringify(status)],
  );
}

async function ingestPayload(db: pg.PoolClient, payload: any): Promise<void> {
  for (const entry of payload?.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value ?? {};
      const metadata: Metadata = value.metadata ?? {};
      const names = new Map<string, string | undefined>(
        (value.contacts ?? []).map((c: any) => [c.wa_id, c.profile?.name]),
      );

      // Messages customers sent to the business number.
      for (const msg of (value.messages ?? []) as WaMessage[]) {
        await saveMessage(db, metadata, msg, "inbound", msg.from, msg.from ? names.get(msg.from) : undefined);
      }
      // Messages staff sent from the WhatsApp Business app (coexistence mode,
      // webhook field "smb_message_echoes"). Shape not yet confirmed against a
      // real payload; if it differs, the raw event is still in webhook_events.
      for (const msg of (value.message_echoes ?? []) as WaMessage[]) {
        await saveMessage(db, metadata, msg, "outbound", msg.to, undefined);
      }
      for (const status of (value.statuses ?? []) as WaStatus[]) {
        await saveStatus(db, status);
      }
    }
  }
}

/** Normalizes every stored webhook event that has not been processed yet. */
export async function ingestPendingEvents(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT id, payload FROM webhook_events
     WHERE processed_at IS NULL AND error IS NULL
     ORDER BY id LIMIT 100`,
  );
  for (const event of rows) {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await ingestPayload(db, event.payload);
      await db.query("UPDATE webhook_events SET processed_at = now() WHERE id = $1", [event.id]);
      await db.query("COMMIT");
    } catch (err) {
      await db.query("ROLLBACK");
      // Keep the raw event and record why it failed; clear `error` to retry it.
      await pool.query("UPDATE webhook_events SET error = $2 WHERE id = $1", [event.id, String(err)]);
      console.error(`webhook event ${event.id} failed to ingest:`, err);
    } finally {
      db.release();
    }
  }
}
