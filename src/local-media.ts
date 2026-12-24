import { spawn } from "node:child_process";
import { redactSensitive, looksLikeSensitiveDocument, SENSITIVE_ATTACHMENT, UNSCREENED_ATTACHMENT } from "./sensitive.ts";

export const MAX_STORED_MEDIA_BYTES = 25 * 1024 * 1024;
export const MAX_LOCAL_MEDIA_BYTES = 8 * 1024 * 1024;
export const MAX_PROMPT_IMAGE_BYTES = 5 * 1024 * 1024;
export const PROMPT_IMAGES = new Set(["image/jpeg","image/png","image/webp"]);
const MAX_OUTPUT_BYTES = 32 * 1024;
export function canScreenMedia(kind: string): boolean {
  return kind === "document";
}

export function unavailableMediaMessage(kind: string): string {
  if (kind === "image") return "[Picture unavailable]";
  if (kind === "audio") return "[Voice note unavailable]";
  return UNSCREENED_ATTACHMENT;
}

export function convertAudio(input: Buffer, output: "ogg" | "wav"): Promise<Buffer> {
  const limit = output === "ogg" ? MAX_STORED_MEDIA_BYTES : 15_000_000;
  const videoPolicy = output === "ogg" ? ["-vn"] : ["-map","0:v?","-c:v","copy"];
  const codec = output === "ogg" ? ["-ar","24000","-c:a","libopus"] : ["-ar","16000","-c:a","pcm_s16le"];
  return new Promise((resolve,reject) => {
    const ffmpeg = spawn("ffmpeg", [
      "-nostdin","-loglevel","error","-protocol_whitelist","pipe",
      "-format_whitelist","ogg,mov,mp3,aac,amr,wav,flac,matroska,webm,aiff,caf",
      "-i","pipe:0","-map","0:a:0",...videoPolicy,"-ac","1",...codec,"-f",output,"pipe:1",
    ],{stdio:["pipe","pipe","ignore"],timeout:30000,killSignal:"SIGKILL",env:{PATH:process.env.PATH}});
    const chunks: Buffer[] = [];
    let length = 0;
    ffmpeg.on("error",reject);
    ffmpeg.stdin.on("error",()=>{});
    ffmpeg.stdout.on("data",(chunk:Buffer) => {
      length += chunk.length;
      if (length > limit) ffmpeg.kill("SIGKILL");
      else chunks.push(chunk);
    });
    ffmpeg.on("close",code => {
      if (code || code === null || length === 0 || length > limit) reject(new Error());
      else resolve(Buffer.concat(chunks,length));
    });
    ffmpeg.stdin.end(input);
  });
}

function runLocal(command: string, args: string[], input: Buffer): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "ignore"],
      env: { PATH: process.env.PATH, LANG: process.env.LANG, OMP_THREAD_LIMIT: "1" },
      timeout: 25_000,
      killSignal: "SIGKILL",
    });
    const chunks: Buffer[] = [];
    let length = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > MAX_OUTPUT_BYTES) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.on("error", () => resolve(null));
    child.on("close", (code) => {
      resolve(code === 0 && length <= MAX_OUTPUT_BYTES ? Buffer.concat(chunks).toString("utf8").trim() : null);
    });
    child.stdin.on("error", () => resolve(null));
    child.stdin.end(input);
  });
}

export async function screenMedia(kind: string, mime: string | null, data: Buffer): Promise<string> {
  if (!data.length || data.length > MAX_LOCAL_MEDIA_BYTES) return UNSCREENED_ATTACHMENT;
  if (kind === "document" && data.subarray(0, 5).toString() === "%PDF-") {
    const text = await runLocal("pdftotext", ["-enc", "UTF-8", "-l", "20", "-", "-"], data);
    if (!text || !/[\p{L}\p{N}]/u.test(text)) return UNSCREENED_ATTACHMENT;
    if (looksLikeSensitiveDocument(text)) return SENSITIVE_ATTACHMENT;
    return "[PDF text]\n" + text;
  }
  if (kind === "document" && mime?.split(";")[0].trim().toLowerCase() === "text/plain" && data.length <= MAX_OUTPUT_BYTES) {
    try {
      const text = new TextDecoder("utf-8",{fatal:true}).decode(data).trim();
      if (!/[\p{L}\p{N}]/u.test(text) || /[\x00-\x08\x0b-\x1f\x7f]/u.test(text)) return UNSCREENED_ATTACHMENT;
      return "[Text file]\n" + redactSensitive(text);
    } catch {
      return UNSCREENED_ATTACHMENT;
    }
  }
  return UNSCREENED_ATTACHMENT;
}
