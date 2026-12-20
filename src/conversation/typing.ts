import { config, type ChannelConfig } from "../config.ts";
import { pool } from "../db.ts";
import { markReadWithTyping, sendReaction } from "../integrations/whatsapp.ts";

const ACK_EMOJI = "👌";
// WhatsApp drops the typing indicator after about 25 seconds.
const TYPING_REFRESH_MS = 20_000;
// Older than this, send again before a long wait instead of hoping the interval lands in time.
const TYPING_STALE_MS = 10_000;

interface TypingRefresh {
  waId: string;
  waMessageId: string;
  timer?: ReturnType<typeof setInterval>;
  lastRefreshAt: number;
  stopped: boolean;
  // One controller per attempt. Aborting a refresh must not poison the next one.
  inflight: Set<AbortController>;
}

// One timer per customer, on the agent number only. The human number is never typed on.
const typingRefreshers = new Map<string, TypingRefresh>();
// Chats this process will still answer. A claimed run is not "done" until send or a real skip.
const typingHeld = new Set<string>();

function isAbort(err: unknown): boolean {
  return typeof err === "object" && err !== null && "name" in err && err.name === "AbortError";
}

function scheduleTyping(entry: TypingRefresh): void {
  if (entry.timer) clearInterval(entry.timer);
  entry.timer = setInterval(() => {
    try {
      if (!entry.stopped && typingRefreshers.get(entry.waId) === entry) refreshTyping(entry);
    } catch (err) {
      console.error("typing refresh failed:", err);
    }
  }, TYPING_REFRESH_MS);
  entry.timer.unref();
}

function refreshTyping(entry: TypingRefresh): void {
  if (entry.stopped) return;
  const channel = config.channels.agent;
  if (!channel?.phoneNumberId || !entry.waMessageId) return;
  const attempt = new AbortController();
  entry.inflight.add(attempt);
  entry.lastRefreshAt = Date.now();
  void markReadWithTyping(channel, entry.waMessageId, attempt.signal)
    .catch((err: unknown) => {
      // A failed or aborted attempt leaves the interval in place for the next one.
      if (isAbort(err) || entry.stopped) return;
      console.error(`typing refresh failed for ${entry.waMessageId}:`, err);
    })
    .finally(() => {
      entry.inflight.delete(attempt);
    });
}

function typingIsStale(entry: TypingRefresh): boolean {
  return Date.now() - entry.lastRefreshAt >= TYPING_STALE_MS;
}

/** Keep the agent-number typing indicator up. A second call for this chat does not stack timers. */
export function keepTyping(waId: string, waMessageId: string, immediate = false): void {
  if (!waId || !waMessageId) return;
  const channel = config.channels.agent;
  if (!channel?.phoneNumberId) return;

  const existing = typingRefreshers.get(waId);
  if (existing && !existing.stopped) {
    existing.waMessageId = waMessageId;
    // The interval is already running, but its next tick can be too late for a long await.
    if (immediate && typingIsStale(existing)) {
      refreshTyping(existing);
      scheduleTyping(existing);
    }
    return;
  }

  const entry: TypingRefresh = {
    waId,
    waMessageId,
    lastRefreshAt: immediate ? 0 : Date.now(),
    stopped: false,
    inflight: new Set(),
  };
  typingRefreshers.set(waId, entry);
  scheduleTyping(entry);
  if (immediate) refreshTyping(entry);
}

function stopTyping(waId: string): void {
  const existing = typingRefreshers.get(waId);
  if (!existing) return;
  existing.stopped = true;
  if (existing.timer) clearInterval(existing.timer);
  typingRefreshers.delete(waId);
  for (const attempt of existing.inflight) attempt.abort();
  existing.inflight.clear();
}

export function beginTyping(waId: string, waMessageId: string): void {
  if (!waId || !config.channels.agent?.phoneNumberId) return;
  typingHeld.add(waId);
  keepTyping(waId, waMessageId, true);
}

export function endTyping(waId: string): void {
  typingHeld.delete(waId);
  stopTyping(waId);
}

/**
 * Agent chats that still have no reply. A restarted worker has lost its timer,
 * so those chats get a typing indicator now and then every 20 seconds.
 * A chat this process is still answering stays up after its run is claimed.
 * Chats already answered, skipped, or failed drop any leftover timer.
 * A failure is logged and cannot fail the reply.
 */
export async function keepPendingAgentTyping(): Promise<void> {
  const phoneNumberId = config.channels.agent?.phoneNumberId;
  if (!phoneNumberId) return;
  try {
    const { rows } = await pool.query(
      `SELECT c.wa_id,
              (array_agg(m.wa_message_id ORDER BY m.id DESC))[1] AS wa_message_id
       FROM conversations cv
       JOIN contacts c ON c.id = cv.contact_id
       CROSS JOIN LATERAL (
         SELECT COALESCE(max(trigger_message_id), 0) AS after_id
         FROM agent_runs r WHERE r.conversation_id = cv.id
       ) p
       JOIN messages m ON m.conversation_id = cv.id AND m.direction = 'inbound' AND m.id > p.after_id
       WHERE cv.channel = 'agent' AND cv.business_phone_number_id = $1
       GROUP BY c.wa_id`,
      [phoneNumberId],
    );
    const stillWaiting = new Set<string>();
    for (const row of rows) {
      stillWaiting.add(row.wa_id);
      keepTyping(row.wa_id, row.wa_message_id, true);
    }
    for (const waId of [...typingRefreshers.keys()]) {
      if (!stillWaiting.has(waId) && !typingHeld.has(waId)) stopTyping(waId);
    }
  } catch (err) {
    console.error("typing refresh failed:", err);
  }
}

/**
 * Blue ticks, "typing…" and 👌, fired in parallel as soon as an agent-number
 * message is stored. Typing keeps refreshing until the reply is sent.
 * Not awaited: a Graph failure is logged and cannot fail ingest or block the later reply.
 * Call this once per WhatsApp message.
 */
export function acknowledgeInbound(waId: string, waMessageId: string): void {
  try {
    const channel = config.channels.agent;
    if (!channel?.phoneNumberId || !waMessageId) return;
    // 👌 and the first dots go out now. This interval's first refresh is 20s later.
    void deliverAcknowledgement(channel, waId, waMessageId);
    keepTyping(waId, waMessageId);
  } catch (err) {
    console.error(`acknowledgement failed for ${waMessageId}:`, err);
  }
}

async function deliverAcknowledgement(channel: ChannelConfig, waId: string, waMessageId: string): Promise<void> {
  try {
    const results = await Promise.allSettled([
      markReadWithTyping(channel, waMessageId),
      sendReaction(channel, waId, waMessageId, ACK_EMOJI),
    ]);
    for (const r of results) {
      if (r.status === "rejected") console.error(`acknowledgement failed for ${waMessageId}:`, r.reason);
    }
  } catch (err) {
    console.error(`acknowledgement failed for ${waMessageId}:`, err);
  }
}
