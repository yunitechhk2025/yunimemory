// Background loop: normalize new webhook events (agent-number messages are
// acked as soon as they are stored), keep the typing indicator up, screen
// media in memory, reply, then send a due boss brief. Briefs stay in
// this loop; there is no second process.
import { keepPendingAgentTyping, replyToAgentConversations } from "./agent.ts";
import { sendDueBriefs } from "./briefs.ts";
import { config, type ChannelName } from "./config.ts";
import { pool } from "./db.ts";
import { ingestPendingEvents } from "./ingest.ts";
import { canScreenMedia, MAX_LOCAL_MEDIA_BYTES, screenMedia } from "./local-media.ts";
import { UNSCREENED_ATTACHMENT } from "./sensitive.ts";
import { downloadMedia } from "./whatsapp.ts";

const POLL_MS = 5000;
const MAX_DOWNLOAD_ATTEMPTS = 5;

async function screenPendingMedia(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT md.id, md.wa_media_id, md.kind, md.mime_type, cv.channel
     FROM media md
     JOIN messages m ON m.id = md.message_id
     JOIN conversations cv ON cv.id = m.conversation_id
     WHERE md.status = 'pending'
       AND (md.last_attempt_at IS NULL OR md.last_attempt_at < now() - make_interval(mins => md.attempts))
     ORDER BY md.id LIMIT 10`,
  );
  for (const row of rows) {
    let screened = UNSCREENED_ATTACHMENT;
    let retry = false;
    const channel = config.channels[row.channel as ChannelName];
    if (canScreenMedia(row.kind) && channel?.accessToken) {
      try {
        const { data, mimeType } = await downloadMedia(channel.accessToken, row.wa_media_id, MAX_LOCAL_MEDIA_BYTES);
        if (data) screened = await screenMedia(row.kind, mimeType ?? row.mime_type, data);
      } catch {
        retry = true;
      }
    }
    await pool.query(
      `WITH handled AS (
         UPDATE media
         SET status = CASE WHEN $2 AND attempts + 1 < $3 THEN 'pending' ELSE 'screened' END,
             attempts = attempts + 1, last_attempt_at = now(), error = NULL
         WHERE id = $1 AND status = 'pending'
         RETURNING message_id, status
       )
       UPDATE messages m
       SET text_body = concat_ws(chr(10), NULLIF(m.text_body, ''), $4::text)
       FROM handled WHERE m.id = handled.message_id AND handled.status = 'screened'`,
      [row.id, retry, MAX_DOWNLOAD_ATTEMPTS, screened],
    );
  }
}

let workRequested = false;
let wake: (() => void) | undefined;

/** Ask the worker to run now instead of waiting for the next poll. */
export function kick(): void {
  workRequested = true;
  wake?.();
}

export async function runWorker(): Promise<never> {
  for (;;) {
    workRequested = false;
    try {
      await ingestPendingEvents();
      // Dots expire after ~25s. Refresh them before download and transcription, which can run longer.
      await keepPendingAgentTyping();
      await screenPendingMedia();
      // Transcription often runs longer than the indicator. Refresh first when the last one is old.
      await keepPendingAgentTyping();
      await replyToAgentConversations();
      await sendDueBriefs();
    } catch (err) {
      console.error("worker tick failed:", err);
    }
    if (!workRequested) {
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(resolve, POLL_MS);
      });
      wake = undefined;
    }
  }
}
