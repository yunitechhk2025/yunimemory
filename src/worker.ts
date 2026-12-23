import {tickReports} from "./intelligence/monitor.ts";
import { scheduleCustomerSync } from "./customer/store.ts";
import { readNextWikiPhoto, transcribeNumberA } from "./number-a-media.ts";
// Background loop: normalize new webhook events (agent-number messages are
// acked as soon as they are stored), keep the typing indicator up, handle
// media, reply, then send a due boss brief. Briefs stay in
// this loop; there is no second process.
import { scheduleFeedback } from "./learning.ts";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { replyToAgentConversations } from "./conversation/agent.ts";
import { keepPendingAgentTyping } from "./conversation/typing.ts";
import { sendDueBriefs } from "./briefs.ts";
import { config, type ChannelName } from "./config.ts";
import { pool } from "./db.ts";
import { ingestPendingEvents } from "./ingest.ts";
import { canScreenMedia, MAX_LOCAL_MEDIA_BYTES, MAX_STORED_MEDIA_BYTES, screenMedia, unavailableMediaMessage } from "./local-media.ts";
import { transcribeAudio, transcriptionEnabled } from "./transcribe.ts";
import { videoApiKey } from "./integrations/gemini-video.ts";
import { downloadMedia } from "./integrations/whatsapp.ts";

const POLL_MS = 5000;
const MAX_DOWNLOAD_ATTEMPTS = 5;

const EXTENSIONS: Record<string, string> = {
  "audio/ogg": "ogg",
  "audio/opus": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/amr": "amr",
  "audio/webm": "webm",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/3gpp": "3gp",
  "application/pdf": "pdf",
};

function baseMime(mime: string | null | undefined): string {
  return (mime ?? "").split(";")[0].trim().toLowerCase();
}

async function screenPendingMedia(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT md.id, md.wa_media_id, md.kind, md.mime_type, md.created_at, cv.channel,
            cv.business_phone_number_id, m.direction
     FROM media md
     JOIN messages m ON m.id = md.message_id
     JOIN conversations cv ON cv.id = m.conversation_id
     WHERE md.status = 'pending'
       AND (cv.channel <> 'human' OR cv.business_phone_number_id = $1)
       AND (md.last_attempt_at IS NULL OR md.last_attempt_at < now() - make_interval(mins => md.attempts))
     ORDER BY md.id LIMIT 10`,
    [config.channels.human?.phoneNumberId || null],
  );
  for (const row of rows) {
    // The claimed agent turn handles these clips in memory. Preserve the caption in history.
    const directVideo = row.kind === "video" && row.direction === "inbound" && row.channel === "agent" &&
      row.business_phone_number_id === config.channels.agent?.phoneNumberId && Boolean(await videoApiKey());
    let screened = directVideo ? null : unavailableMediaMessage(row.kind);
    let retry = false;
    const channel = config.channels[row.channel as ChannelName];
    const restoreOriginal = row.kind === "audio" || row.kind === "image";
    if ((restoreOriginal || canScreenMedia(row.kind)) && channel?.accessToken) {
      try {
        const limit = restoreOriginal ? MAX_STORED_MEDIA_BYTES : MAX_LOCAL_MEDIA_BYTES;
        const { data, mimeType } = await downloadMedia(channel.accessToken, row.wa_media_id, limit);
        const mime = mimeType ?? row.mime_type;
        if (data && restoreOriginal) {
          const created: Date = row.created_at;
          const relPath = path.posix.join(
            String(created.getUTCFullYear()),
            String(created.getUTCMonth() + 1).padStart(2, "0"),
            `${row.id}.${EXTENSIONS[baseMime(mime)] ?? "bin"}`,
          );
          const absPath = path.join(config.mediaDir, relPath);
          await mkdir(path.dirname(absPath), { recursive: true });
          await writeFile(absPath, data, { mode: 0o600 });
          await pool.query(
            `UPDATE media SET status = 'stored', storage_path = $2, size_bytes = $3, sha256 = $4,
               mime_type = $5, error = NULL, last_attempt_at = now(), attempts = attempts + 1
             WHERE id = $1 AND status = 'pending'`,
            [row.id, relPath, data.length, createHash("sha256").update(data).digest("hex"), mime],
          );
          kick();
          continue;
        }
        if (data) screened = await screenMedia(row.kind, mime, data);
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
       FROM handled WHERE m.id = handled.message_id AND handled.status = 'screened' AND $4::text IS NOT NULL`,
      [row.id, retry, MAX_DOWNLOAD_ATTEMPTS, screened],
    );
    kick();
  }
}

let transcribingLinked = false;
async function transcribePendingAudio(): Promise<void> {
  if (!(await transcriptionEnabled())) return;
  if (config.linked && !transcribingLinked) {
    transcribingLinked = true;
    void transcribeNumberA().catch(() => console.error("Number A transcription unavailable"))
      .finally(() => { transcribingLinked = false; });
  }

  const { rows } = await pool.query(
    `SELECT md.id, md.storage_path, md.mime_type, md.transcribe_attempts FROM media md
     JOIN messages m ON m.id = md.message_id
     JOIN conversations cv ON cv.id = m.conversation_id
     WHERE md.kind = 'audio' AND md.status = 'stored' AND md.transcribe_attempts < $1
       AND (cv.channel <> 'human' OR cv.business_phone_number_id = $2)
       AND NOT EXISTS (SELECT 1 FROM transcripts t WHERE t.media_id = md.id)
     ORDER BY md.id LIMIT 5`,
    [config.transcribe.maxAttempts, config.channels.human?.phoneNumberId || null],
  );
  for (const row of rows) {
    try {
      const data = await readFile(path.join(config.mediaDir, row.storage_path));
      const result = await transcribeAudio({
        data,
        mime: row.mime_type,
        filename: path.basename(row.storage_path),
      });
      await pool.query(
        `INSERT INTO transcripts
           (media_id, model, language, text, input_tokens, output_tokens, audio_seconds, usage_captured)
         VALUES ($1, $2, $3, $4, $5, $6, $7, true)
         ON CONFLICT (media_id, model) DO NOTHING`,
        [row.id, result.model, result.language, result.text,
         result.usage.inputTokens, result.usage.outputTokens, result.usage.audioSeconds],
      );
      await pool.query(`UPDATE media SET transcribe_error = NULL WHERE id = $1`, [row.id]);
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      await pool.query(
        `UPDATE media SET transcribe_attempts = transcribe_attempts + 1, transcribe_error = $2 WHERE id = $1`,
        [row.id, message],
      );
      console.error(`media ${row.id} transcription failed: ${message}`);
      if (row.transcribe_attempts + 1 < config.transcribe.maxAttempts) continue;
    }
    kick();
  }
}

let readingPhoto = false;
let preparing = false;
let mediaRequested = false;
async function prepareMedia() {
  if (preparing) {
    mediaRequested = true;
    return;
  }
  mediaRequested = false;
  preparing = true;
  try {
    if (config.linked && !readingPhoto) {
      readingPhoto = true;
      void readNextWikiPhoto().catch(() => console.error("Number A photo analysis unavailable"))
        .finally(() => { readingPhoto = false; });
    }
    await screenPendingMedia();
    await transcribePendingAudio();
  } catch {
    console.error("Media preparation failed");
  } finally {
    preparing = false;
    if (mediaRequested) kick();
  }
}

let workRequested = false;
let wake: (() => void) | undefined;

/** Ask the worker to run now instead of waiting for the next poll. */
export function kick(): void {
  workRequested = true;
  wake?.();
}

export async function runWorker(respond=replyToAgentConversations): Promise<never> {
  for (;;) {
    workRequested = false;
    try {
      await ingestPendingEvents();
      await keepPendingAgentTyping();
      void prepareMedia();
      scheduleCustomerSync();
      await respond(kick);
      scheduleFeedback();
      tickReports();
      await sendDueBriefs();
    } catch (err) {
      console.error("worker tick failed:", err);
    }
    if (!workRequested) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, POLL_MS);
        wake = () => { clearTimeout(timer); resolve(); };
      });
      wake = undefined;
    }
  }
}
