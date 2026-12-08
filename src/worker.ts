// Background loop: normalize new webhook events (agent-number messages are
// acked as soon as they are stored), keep the typing indicator up, download
// media, transcribe audio, reply, then send a due boss brief. Briefs stay in
// this loop; there is no second process.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { keepPendingAgentTyping, replyToAgentConversations } from "./agent.ts";
import { sendDueBriefs } from "./briefs.ts";
import { config, type ChannelName } from "./config.ts";
import { pool } from "./db.ts";
import { ingestPendingEvents } from "./ingest.ts";
import { transcribeAudio, transcriptionEnabled } from "./transcribe.ts";
import { downloadMedia } from "./whatsapp.ts";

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

async function downloadPendingMedia(): Promise<void> {
  // Retry with a growing delay: 1 min after the 1st failure, 2 min after the 2nd, ...
  const { rows } = await pool.query(
    `SELECT md.id, md.wa_media_id, md.mime_type, md.created_at, cv.channel
     FROM media md
     JOIN messages m ON m.id = md.message_id
     JOIN conversations cv ON cv.id = m.conversation_id
     WHERE md.status = 'pending'
       AND (md.last_attempt_at IS NULL OR md.last_attempt_at < now() - make_interval(mins => md.attempts))
     ORDER BY md.id LIMIT 10`,
  );
  for (const row of rows) {
    try {
      const channelName = row.channel === "human" || row.channel === "agent" ? row.channel as ChannelName : undefined;
      const channel = channelName ? config.channels[channelName] : undefined;
      if (!channel?.accessToken) {
        const which = channelName === "human"
          ? "WA_HUMAN_ACCESS_TOKEN"
          : channelName === "agent"
            ? "WA_AGENT_ACCESS_TOKEN"
            : "an access token";
        throw new Error(`No access token for the ${channelName ?? "unknown"} channel (${which} is empty); the file cannot be downloaded`);
      }
      const { data, mimeType } = await downloadMedia(channel.accessToken, row.wa_media_id);
      const mime = mimeType ?? row.mime_type;
      const created: Date = row.created_at;
      const relPath = path.posix.join(
        String(created.getUTCFullYear()),
        String(created.getUTCMonth() + 1).padStart(2, "0"),
        `${row.id}.${EXTENSIONS[baseMime(mime)] ?? "bin"}`,
      );
      const absPath = path.join(config.mediaDir, relPath);
      await mkdir(path.dirname(absPath), { recursive: true });
      await writeFile(absPath, data);
      await pool.query(
        `UPDATE media
         SET status = 'stored', storage_path = $2, size_bytes = $3, sha256 = $4,
             mime_type = $5, error = NULL, last_attempt_at = now(), attempts = attempts + 1
         WHERE id = $1`,
        [row.id, relPath, data.length, createHash("sha256").update(data).digest("hex"), mime],
      );
    } catch (err) {
      await pool.query(
        `UPDATE media
         SET attempts = attempts + 1, last_attempt_at = now(), error = $2,
             status = CASE WHEN attempts + 1 >= $3 THEN 'failed' ELSE 'pending' END
         WHERE id = $1`,
        [row.id, String(err), MAX_DOWNLOAD_ATTEMPTS],
      );
      console.error(`media ${row.id} download failed:`, err);
    }
  }
}

async function transcribePendingAudio(): Promise<void> {
  if (!(await transcriptionEnabled())) return;

  const { rows } = await pool.query(
    `SELECT md.id, md.storage_path, md.mime_type FROM media md
     WHERE md.kind = 'audio' AND md.status = 'stored' AND md.transcribe_attempts < $1
       AND NOT EXISTS (SELECT 1 FROM transcripts t WHERE t.media_id = md.id)
     ORDER BY md.id LIMIT 5`,
    [config.transcribe.maxAttempts],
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
    }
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
      await downloadPendingMedia();
      // Transcription often runs longer than the indicator. Refresh first when the last one is old.
      await keepPendingAgentTyping();
      await transcribePendingAudio();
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
