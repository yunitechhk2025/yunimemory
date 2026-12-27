import {expireThreads} from "./intelligence/turn-memory.ts";
import {failure,mark,measure,timings} from "./diagnostics.ts";
import {tickReports} from "./intelligence/monitor.ts";
import { scheduleCustomerSync } from "./customer/store.ts";
import { readNextWikiPhoto, transcribeNumberA } from "./number-a-media.ts";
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
  const { rows } = await pool.query<Download>(
    `SELECT md.id, md.wa_media_id, md.kind, md.mime_type, md.created_at, cv.channel,
            cv.business_phone_number_id, m.direction
     FROM media md
     JOIN messages m ON m.id = md.message_id
     JOIN conversations cv ON cv.id = m.conversation_id
     WHERE md.status = 'pending' AND NOT (md.kind='audio' AND cv.channel='agent' AND m.direction='inbound')
       AND ((cv.channel='human' AND cv.business_phone_number_id=$1) OR (cv.channel='agent' AND cv.business_phone_number_id=$2))
       AND (md.last_attempt_at IS NULL OR md.last_attempt_at < now() - make_interval(mins => md.attempts))
     ORDER BY md.id LIMIT 10`,
    [config.channels.human?.phoneNumberId || null,config.channels.agent?.phoneNumberId || null],
  );
  for(const row of rows) { await download(row); kick(); }
}

type Download = {id:string;wa_media_id:string;kind:string;mime_type:string|null;created_at:Date;
  channel:ChannelName;business_phone_number_id:string;direction:string};
type Recording = {id:string;storage_path:string;mime_type:string|null};

async function download(row:Download) {
  const start=performance.now();
  // The claimed agent turn handles these clips in memory. Preserve the caption in history.
  const directVideo = row.kind === "video" && row.direction === "inbound" && row.channel === "agent" &&
    row.business_phone_number_id === config.channels.agent?.phoneNumberId && Boolean(await videoApiKey());
  let screened = directVideo ? null : unavailableMediaMessage(row.kind);
  let retry = false;
  const channel = config.channels[row.channel];
  const restoreOriginal = row.kind === "audio" || row.kind === "image";
  if ((restoreOriginal || canScreenMedia(row.kind)) && channel?.accessToken) {
    try {
      const limit = restoreOriginal ? MAX_STORED_MEDIA_BYTES : MAX_LOCAL_MEDIA_BYTES;
      const { data, mimeType } = await measure("download",()=>downloadMedia(channel.accessToken,row.wa_media_id,limit));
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
        const saved=await pool.query(
          `UPDATE media SET status = 'stored', storage_path = $2, size_bytes = $3, sha256 = $4,
             mime_type = $5, error = NULL, last_attempt_at = now(), attempts = attempts + 1,
             stage_timings=stage_timings || $6::jsonb
           WHERE id = $1 AND status = 'pending'`,
          [row.id, relPath, data.length, createHash("sha256").update(data).digest("hex"), mime,JSON.stringify(timings.getStore()??[])],
        );
        if(saved.rowCount && row.kind==="audio") {
          return {recording:{id:row.id,storage_path:relPath,mime_type:mime},data};
        }
        return;
      }
      if (data) screened = await screenMedia(row.kind, mime, data);
    } catch(err) {
      if(!timings.getStore()?.at(-1)?.reason) mark("download",start,failure(err));
      retry = true;
    }
  }
  if(!retry && restoreOriginal) mark("download",start,"unavailable");
  await pool.query(
    `WITH handled AS (
       UPDATE media
       SET status = CASE WHEN $2 AND attempts + 1 < $3 THEN 'pending' ELSE 'screened' END,
           attempts = attempts + 1, last_attempt_at = now(), error = NULL, stage_timings=stage_timings || $5::jsonb
       WHERE id = $1 AND status = 'pending'
       RETURNING message_id, status
     )
     UPDATE messages m
     SET text_body = concat_ws(chr(10), NULLIF(m.text_body, ''), $4::text)
     FROM handled WHERE m.id = handled.message_id AND handled.status = 'screened' AND $4::text IS NOT NULL`,
    [row.id, retry, MAX_DOWNLOAD_ATTEMPTS, screened,JSON.stringify(timings.getStore()??[])],
  );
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
    `SELECT md.id, md.storage_path, md.mime_type FROM media md
     JOIN messages m ON m.id = md.message_id
     JOIN conversations cv ON cv.id = m.conversation_id
     WHERE md.kind = 'audio' AND md.status = 'stored' AND md.transcribe_attempts < $1
       AND ((cv.channel='human' AND cv.business_phone_number_id=$2)
          OR (cv.channel='agent' AND cv.business_phone_number_id=$3 AND m.direction<>'inbound'))
       AND NOT EXISTS (SELECT 1 FROM transcripts t WHERE t.media_id = md.id)
     ORDER BY md.id LIMIT 5`,
    [config.transcribe.maxAttempts, config.channels.human?.phoneNumberId || null,config.channels.agent?.phoneNumberId || null],
  );
  for(const row of rows) { await transcribe(row); kick(); }
}

async function transcribe(row:Recording,buffered?:Buffer) {
  const start=performance.now();
  try {
    const data = buffered ?? await readFile(path.join(config.mediaDir, row.storage_path));
    const result = await transcribeAudio({
      data,
      mime: row.mime_type,
      filename: path.basename(row.storage_path),
    });
    mark("transcription",start);
    await pool.query(
      `WITH stored AS (INSERT INTO transcripts
         (media_id, model, language, text, input_tokens, output_tokens, audio_seconds, usage_captured)
       VALUES ($1, $2, $3, $4, $5, $6, $7, true)
       ON CONFLICT (media_id, model) DO NOTHING)
       UPDATE media SET transcribe_error=NULL, stage_timings=stage_timings || $8::jsonb WHERE id=$1`,
      [row.id, result.model, result.language, result.text,
       result.usage.inputTokens, result.usage.outputTokens, result.usage.audioSeconds,JSON.stringify(timings.getStore()??[])],
    );
  } catch (err) {
    const reason=failure(err);
    mark("transcription",start,reason);
    await pool.query(
      `UPDATE media SET transcribe_attempts=transcribe_attempts+1, transcribe_error=$2,last_attempt_at=now(),
       stage_timings=stage_timings || $3::jsonb WHERE id=$1`,
      [row.id, reason,JSON.stringify(timings.getStore()??[])],
    );
  }
}

const activeVoice=new Set<string>();
const voiceSlots=3;

async function dispatchVoice() {
  const phone=config.channels.agent?.phoneNumberId;
  if(!phone || activeVoice.size>=voiceSlots) return;
  const enabled=await transcriptionEnabled();
  const {rows}=await pool.query<Download & Recording & {status:string}>(`
    SELECT md.id,md.wa_media_id,md.kind,md.mime_type,md.created_at,md.status,md.storage_path,
      cv.channel,cv.business_phone_number_id,m.direction
    FROM media md JOIN messages m ON m.id=md.message_id JOIN conversations cv ON cv.id=m.conversation_id
    WHERE cv.channel='agent' AND cv.business_phone_number_id=$1 AND m.direction='inbound'
      AND md.kind='audio' AND md.id<>ALL($2::bigint[]) AND (
        (md.status='pending' AND (md.last_attempt_at IS NULL OR md.last_attempt_at<now()-make_interval(mins=>md.attempts)))
        OR ($3 AND md.status='stored' AND md.transcribe_attempts<$4
          AND (md.transcribe_attempts=0 OR md.last_attempt_at IS NULL OR md.last_attempt_at<now()-interval '5 seconds')
          AND NOT EXISTS (
          SELECT 1 FROM transcripts t WHERE t.media_id=md.id)))
    ORDER BY row_number() OVER (PARTITION BY cv.id ORDER BY md.id),md.id LIMIT $5`,[phone,[...activeVoice],enabled,config.transcribe.maxAttempts,voiceSlots-activeVoice.size]);
  for(const row of rows){
    activeVoice.add(row.id);
    void prepareVoice(row,enabled).finally(()=>activeVoice.delete(row.id))
      .then(kick,()=>console.error("Agent voice preparation failed"));
  }
}

async function prepareVoice(row:Download & Recording & {status:string},enabled:boolean) {
  if(row.status==="stored") return timings.run([],()=>transcribe(row));
  const saved=await timings.run([],()=>download(row));
  if(saved && enabled && config.transcribe.maxAttempts>0) {
    await timings.run([],()=>transcribe(saved.recording,saved.data));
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

let briefing=false;
export async function runWorker(respond=replyToAgentConversations): Promise<never> {
  for (;;) {
    workRequested = false;
    try {
      await ingestPendingEvents();
      void prepareMedia();
      await Promise.all([keepPendingAgentTyping(),dispatchVoice()]);
      scheduleCustomerSync();
      await respond(kick);
      scheduleFeedback();
      tickReports();
      expireThreads();
      if(!briefing){
        briefing=true;
        void sendDueBriefs().catch(()=>console.error("Brief check failed")).finally(()=>{briefing=false});
      }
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
