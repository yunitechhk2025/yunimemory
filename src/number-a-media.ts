import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { extractMessageContent, type WAMessage, type WASocket } from "@whiskeysockets/baileys";
import { parseBuffer } from "music-metadata";
import { fileTypeFromBuffer } from "file-type";
import { notifyChats } from "./admin/chat-updates.ts";
import { config } from "./config.ts";
import { pool } from "./db.ts";
import { MAX_STORED_MEDIA_BYTES } from "./local-media.ts";
import { numberADigits, numberASession } from "./number-a.ts";
import { transcribeAudio } from "./transcribe.ts";

const formats = new Map([
  ["image/jpeg","jpg"], ["image/png","png"], ["image/webp","webp"], ["image/gif","gif"],
  ["audio/ogg","ogg"], ["audio/mpeg","mp3"], ["audio/mp4","m4a"], ["audio/aac","aac"],
  ["audio/amr","amr"], ["audio/webm","webm"], ["audio/wav","wav"], ["audio/flac","flac"],
]);

export const numberAScope = `
  FROM linked_chats c JOIN linked_sessions s ON s.id=c.session_id
  JOIN linked_messages m ON m.session_id=c.session_id AND m.chat_jid=c.jid
  WHERE s.id=$1 AND s.phone=$2 AND NOT c.is_group`;
export const identity = [numberASession, numberADigits];

function relativePath(id: string, mime: string) {
  return numberASession + "/" + id + "." + formats.get(mime);
}

export function storedFile(row: {id:string; media_path:string; media_mime:string; raw_type:string}) {
  const mime = row.media_mime;
  if (!formats.has(mime) || !mime.startsWith(row.raw_type + "/") || row.media_path !== relativePath(row.id, mime)) return;
  return path.resolve(config.mediaDir, row.media_path);
}

async function download(sock: WASocket, message: WAMessage, current: () => boolean) {
  const stream = (item: WAMessage) => sock.downloadMediaMessage(item, "stream", {
    options: { signal: AbortSignal.timeout(30000) },
  });
  const file = await stream(message).catch(async (err) => {
    const status = err?.output?.statusCode ?? err?.status;
    const content = extractMessageContent(message.message);
    const media = content?.audioMessage ?? content?.imageMessage;
    const missing = media?.mediaKey?.length && !media.directPath && !media.url;
    if (!current() || (!missing && ![403,404,410].includes(status))) throw err;
    const updated = await sock.updateMediaMessage(message);
    if (!current()) throw new Error();
    return stream(updated);
  });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of file) {
    size += chunk.length;
    if (size > MAX_STORED_MEDIA_BYTES || !current()) throw new Error();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function saveFile(relative:string,bytes:Uint8Array,current:()=>boolean) {
  const dest = path.resolve(config.mediaDir, relative);
  const temp = dest + "." + randomUUID();
  await mkdir(path.dirname(dest), {recursive:true,mode:0o700});
  try {
    await writeFile(temp,bytes,{mode:0o600,flag:"wx"});
    if (!current()) throw new Error();
    await rename(temp,dest);
  } finally {
    await rm(temp,{force:true});
  }
}

export function previewPath(id:string) {
  return numberASession + "/" + id + ".preview.jpg";
}

async function savePreview(msg:WAMessage,id:string,current:()=>boolean) {
  const preview = extractMessageContent(msg.message)?.imageMessage?.jpegThumbnail;
  if (!current() || !preview?.length || preview.length>256*1024) return false;
  if ((await fileTypeFromBuffer(preview))?.mime !== "image/jpeg") return false;
  await saveFile(previewPath(id),preview,current);
  return true;
}

function browserAudio(input: Buffer): Promise<Buffer> {
  return new Promise((resolve,reject) => {
    const ffmpeg = spawn("ffmpeg", [
      "-nostdin","-loglevel","error","-protocol_whitelist","pipe",
      "-format_whitelist","ogg,mov,mp3,aac,amr,wav,flac,matroska,webm,aiff,caf",
      "-i","pipe:0","-map","0:a:0","-vn","-ac","1","-ar","24000","-c:a","libopus","-f","ogg","pipe:1",
    ],{stdio:["pipe","pipe","ignore"],timeout:30000,killSignal:"SIGKILL",env:{PATH:process.env.PATH}});
    const chunks: Buffer[] = [];
    let length = 0;
    ffmpeg.on("error",reject);
    ffmpeg.stdin.on("error",()=>{});
    ffmpeg.stdout.on("data",(chunk:Buffer) => {
      length += chunk.length;
      if (length > MAX_STORED_MEDIA_BYTES) ffmpeg.kill("SIGKILL");
      else chunks.push(chunk);
    });
    ffmpeg.on("close",code => {
      if (code || code === null || length === 0 || length > MAX_STORED_MEDIA_BYTES) reject(new Error());
      else resolve(Buffer.concat(chunks,length));
    });
    ffmpeg.stdin.end(input);
  });
}

export async function saveNumberAMedia(sock: WASocket, msg: WAMessage, id: string, kind: string,
  caption: string | null, current: () => boolean) {
  let reason = "Download unavailable";
  try {
    const content = extractMessageContent(msg.message);
    const meta = kind === "image" ? content?.imageMessage : content?.audioMessage;
    if (!current() || !meta) throw new Error();
    if (Number(meta.fileLength) > MAX_STORED_MEDIA_BYTES) {
      reason = "File exceeds 25 MiB";
      throw new Error();
    }
    let bytes: Buffer = await download(sock, msg, current);
    reason = "Incomplete file";
    if (meta.fileSha256?.length && !createHash("sha256").update(bytes).digest().equals(meta.fileSha256)) throw new Error();
    reason = "Unsupported file format";
    const type = await fileTypeFromBuffer(bytes).catch(() => undefined);
    let mime = type?.mime.split(";")[0];
    if (mime === "audio/x-m4a") mime = "audio/mp4";
    if (kind === "audio" && (mime === "video/mp4" || mime === "video/webm")) {
      const audioType = mime === "video/mp4" ? "audio/mp4" : "audio/webm";
      const {format} = await parseBuffer(bytes,{mimeType:audioType},{skipCovers:true});
      if (format.hasAudio && !format.hasVideo) mime = audioType;
    }
    if (kind === "audio" && current() && (!mime || !formats.has(mime) || ["audio/amr","audio/aac"].includes(mime))) {
      bytes = await browserAudio(bytes);
      mime = "audio/ogg";
    }
    if (!mime?.startsWith(kind + "/") || !formats.has(mime) || !current()) throw new Error();
    reason = "Storage unavailable";
    const relative = relativePath(id, mime);
    await saveFile(relative,bytes,current);
    if (kind === "image") await rm(path.resolve(config.mediaDir,previewPath(id)),{force:true}).catch(() => {});
    await pool.query(
      `UPDATE linked_messages SET media_path=$3, media_mime=$4, media_state='stored', media_error=NULL,
         text_body=CASE WHEN text_body LIKE '%[Voice transcript]%' THEN text_body ELSE $5 END
       WHERE id=$1 AND session_id=$2 AND raw_type=$6 AND media_path IS NULL`,
      [id,numberASession,relative,mime,caption,kind]);
  } catch (error) {
    const code = (error as {output?:{statusCode?:number}})?.output?.statusCode;
    if (code === 404 || code === 410) reason = "Original no longer available";
    if (code === 403) reason = "Phone could not share this file";
    if (code === 408 || error instanceof Error && error.name === "TimeoutError") reason = "Download timed out";
    if (!current()) reason = "Phone disconnected";
    const preview = kind === "image" && await savePreview(msg,id,current).catch(() => false);
    await pool.query("UPDATE linked_messages SET media_state=$4, media_error=$3 WHERE id=$1 AND session_id=$2 AND media_path IS NULL",
      [id,numberASession,reason,preview ? "preview" : "failed"]);
  }
  notifyChats();
}

export async function transcribeNumberA() {
  if (!config.linked) return;
  const {rows} = await pool.query(
    `SELECT m.id,m.media_path,m.media_mime,m.raw_type ${numberAScope}
     AND m.raw_type='audio' AND m.media_state='stored' AND m.transcript IS NULL
     AND m.transcript_attempts < $3 AND coalesce(m.text_body,'') NOT LIKE '%[Voice transcript]%'
     ORDER BY m.id DESC LIMIT 3`, [...identity,config.transcribe.maxAttempts]);
  for (const row of rows) {
    const file = storedFile(row);
    if (!file) continue;
    try {
      const data = await readFile(file);
      const result = await transcribeAudio({data,mime:row.media_mime,filename:path.basename(file)});
      await pool.query(
        `UPDATE linked_messages SET transcript=$3, transcript_model=$4, transcript_usage_captured=true,
           transcript_error=NULL, text_body=concat_ws(chr(10),text_body,'[Voice transcript]', $3::text)
         WHERE session_id=$1 AND id=$2 AND transcript IS NULL`,
        [numberASession,row.id,result.text,result.model]);
    } catch {
      await pool.query(
        `UPDATE linked_messages SET transcript_attempts=transcript_attempts+1, transcript_error='Transcription failed'
         WHERE session_id=$1 AND id=$2`, [numberASession,row.id]);
    }
    notifyChats();
  }
}
