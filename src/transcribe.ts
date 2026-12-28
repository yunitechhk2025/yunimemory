import {flashLiteOnly} from "./config.ts";
import {allowedModel} from "./model-policy.ts";
import {failure,measure,StageError} from "./diagnostics.ts";
import { numberASession } from "./number-a.ts";
// Speech-to-text target. An enabled Gemini route is used first. A row in
// transcribe_config (or env TRANSCRIBE_*) is the Whisper-compatible fallback.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { redactSensitive } from "./sensitive.ts";
import { config } from "./config.ts";
import { pool } from "./db.ts";
import { enabledGeminiModel, transcribeWithGemini } from "./llm.ts";
import { readModelUsage, recordModelUsage, type ModelUsage } from "./usage.ts";

export interface TranscribeTarget {
  baseUrl: string;
  apiKey: string;
  model: string;
}

interface StoredConfig {
  base_url: string;
  model: string;
  api_key: string;
  enabled: boolean;
}

async function storedConfig(): Promise<StoredConfig | undefined> {
  const { rows } = await pool.query(
    `SELECT base_url, model, api_key, enabled FROM transcribe_config WHERE id = 1`,
  );
  return rows[0];
}

/** True when voice notes should be transcribed (Gemini route or Whisper settings). */
export async function transcriptionEnabled(): Promise<boolean> {
  if (await enabledGeminiModel()) return true;
  return (await activeTranscribe()) !== null;
}

/**
 * Transcribe one stored audio file. Gemini is preferred.
 * Whisper /audio/transcriptions runs when Gemini is not enabled, or when the
 * Gemini call fails and a separate speech-to-text key is configured.
 */
export async function transcribeAudio(input: {
  source?: "admin-chat";
  data: Buffer;
  mime: string | null;
  filename: string;
}): Promise<{ text: string; model: string; language: string | null; usage: ModelUsage }> {
  const [whisper,gemini]=await Promise.all([activeTranscribe(),enabledGeminiModel(input.source)]);
  if (!gemini && !whisper) throw new StageError("unavailable","Transcription is not configured");

  let geminiError: string | null = null;
  if (gemini) {
    try {
      const result = await transcribeWithGemini(input.data,baseMime(input.mime),()=>audioForGemini(input.data,input.mime),input.source);
      return { text: redactSensitive(result.text), model: result.model, language: null, usage: result.usage };
    } catch (err) {
      geminiError = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      console.error("Gemini transcription failed",failure(err));
      if (!whisper) throw new StageError(failure(err),geminiError);
    }
  }

  if (!whisper) throw new Error(geminiError ?? "Transcription is not configured");
  try {
    return await measure("speech",()=>whisperTranscribe(whisper,input));
  } catch (err) {
    const message = redact(err instanceof Error ? err.message : String(err), whisper.apiKey).slice(0, 300);
    throw new StageError(failure(err),geminiError ? `${geminiError} | ${message}` : message);
  }
}

/** Settings the worker should call for the Whisper fallback. Null means that fallback is off. */
export async function activeTranscribe(): Promise<TranscribeTarget | null> {
  if(flashLiteOnly) return null;
  const row = await storedConfig();
  if (row) {
    const apiKey = String(row.api_key || "").trim();
    if (!row.enabled || !apiKey || !allowedModel(row.model,row.base_url)) return null;
    return {
      baseUrl: String(row.base_url).replace(/\/$/, ""),
      apiKey,
      model: String(row.model).trim(),
    };
  }
  if (!config.transcribe.apiKey || !allowedModel(config.transcribe.model,config.transcribe.baseUrl)) return null;
  return {
    baseUrl: config.transcribe.baseUrl,
    apiKey: config.transcribe.apiKey,
    model: config.transcribe.model,
  };
}

function hint(key: string): string {
  return key.length <= 4 ? "••••" : `••••${key.slice(-4)}`;
}

/** What /admin may show. Never includes the API key. */
export async function transcribeView(): Promise<{
  baseUrl: string;
  model: string;
  enabled: boolean;
  keyHint: string;
  source: "admin" | "env" | "none";
  locked?:boolean;
  geminiModel: string | null;
}> {
  const geminiModel = await enabledGeminiModel();
  if(flashLiteOnly) return {locked:true,baseUrl:"",model:"",enabled:false,keyHint:"",source:"none",geminiModel};
  const row = await storedConfig();
  if (row) {
    const apiKey = String(row.api_key || "").trim();
    return {
      baseUrl: String(row.base_url),
      model: String(row.model),
      enabled: row.enabled && allowedModel(row.model,row.base_url),
      keyHint: apiKey ? hint(apiKey) : "",
      source: "admin",
      geminiModel,
    };
  }
  if (config.transcribe.apiKey) {
    return {
      baseUrl: config.transcribe.baseUrl,
      model: config.transcribe.model,
      enabled: allowedModel(config.transcribe.model,config.transcribe.baseUrl),
      keyHint: hint(config.transcribe.apiKey),
      source: "env",
      geminiModel,
    };
  }
  return {
    baseUrl: config.transcribe.baseUrl,
    model: config.transcribe.model,
    enabled: false,
    keyHint: "",
    source: "none",
    geminiModel,
  };
}

export function acceptableBaseUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
}

export async function saveTranscribeConfig(input: {
  baseUrl: string;
  model: string;
  apiKey: string;
  enabled: boolean;
}): Promise<void> {
  const existing = await storedConfig();
  let apiKey = input.apiKey.trim();
  if (!apiKey) apiKey = String(existing?.api_key || "").trim();
  if (!apiKey) apiKey = config.transcribe.apiKey;
  const baseUrl = input.baseUrl.replace(/\/$/, "");
  const model = input.model.trim();
  if (!model || model.length > 120) throw new Error("Model is required");
  if (!acceptableBaseUrl(baseUrl)) throw new Error("Base URL must be https (or http://localhost)");
  if (!allowedModel(model,baseUrl)) throw new Error("This speech model or endpoint is blocked.");
  if (!apiKey) throw new Error("API key required");
  await pool.query(
    `INSERT INTO transcribe_config (id, base_url, model, api_key, enabled, updated_at)
     VALUES (1, $1, $2, $3, $4, now())
     ON CONFLICT (id) DO UPDATE
       SET base_url = EXCLUDED.base_url, model = EXCLUDED.model, api_key = EXCLUDED.api_key,
           enabled = EXCLUDED.enabled, updated_at = now()`,
    [baseUrl, model, apiKey, input.enabled],
  );
  if (input.enabled) {
    if (config.linked) await pool.query(
      "UPDATE linked_messages SET transcript_attempts=0, transcript_error=NULL WHERE session_id=$1 AND raw_type='audio' AND transcript IS NULL",
      [numberASession]);
    await pool.query(
      `UPDATE media md
       SET transcribe_attempts = 0, transcribe_error = NULL
       WHERE md.kind = 'audio' AND md.status = 'stored'
         AND NOT EXISTS (
           SELECT 1 FROM transcripts t WHERE t.media_id = md.id AND t.model = $1
         )`,
      [model],
    );
  }
}

export async function clearTranscribeConfig(): Promise<void> {
  await pool.query("DELETE FROM transcribe_config WHERE id = 1");
}

function baseMime(mime: string | null | undefined): string {
  return (mime ?? "").split(";")[0].trim().toLowerCase();
}

function redact(message: string, secret: string): string {
  return secret ? message.split(secret).join("••••") : message;
}

// The OpenAI-compatible Gemini endpoint accepts only wav and mp3 input_audio.
const GEMINI_DIRECT: Record<string, "wav" | "mp3"> = {
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mp3": "mp3",
  "audio/mpeg": "mp3",
  "audio/mpga": "mp3",
};

const AUDIO_EXT: Record<string, string> = {
  "audio/ogg": "ogg",
  "audio/opus": "ogg",
  "audio/webm": "webm",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/amr": "amr",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
};

async function audioForGemini(data: Buffer, mime: string | null): Promise<{ data: Buffer; format: "wav" | "mp3" }> {
  const direct = GEMINI_DIRECT[baseMime(mime)];
  if (direct) return { data, format: direct };
  const wav = await toWav(data, baseMime(mime));
  if (wav.length > 15_000_000) throw new Error("Converted audio is too large to send inline");
  return { data: wav, format: "wav" };
}

async function toWav(data: Buffer, mime: string): Promise<Buffer> {
  if (data.length === 0) throw new Error("Audio file is empty");
  const dir = await mkdtemp(path.join(tmpdir(), "yunimemory-audio-"));
  const input = path.join(dir, `in.${AUDIO_EXT[mime] ?? "bin"}`);
  const output = path.join(dir, "out.wav");
  try {
    await writeFile(input, data);
    await runFfmpeg(input, output);
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function runFfmpeg(input: string, output: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", [
      "-nostdin", "-hide_banner", "-loglevel", "error",
      "-y", "-i", input,
      "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
      output,
    ], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 300) stderr += chunk.toString("utf8");
    });
    proc.on("error", (err) => reject(err));
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.trim().slice(0, 300)}`));
    });
  });
}

async function whisperRequest(
  target: TranscribeTarget,
  input: { data: Buffer; mime: string | null; filename: string },
  format: "verbose_json" | "json",
): Promise<Response> {
  const bytes = new Uint8Array(input.data.byteLength);
  bytes.set(input.data);
  const form = new FormData();
  form.append(
    "file",
    new Blob([bytes], { type: baseMime(input.mime) || "application/octet-stream" }),
    input.filename,
  );
  form.append("model", target.model);
  form.append("response_format", format);
  return fetch(`${target.baseUrl}/audio/transcriptions`, {
    method: "POST",
    redirect: "error",
    headers: { Authorization: `Bearer ${target.apiKey}` },
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
}

async function whisperTranscribe(target: TranscribeTarget, input: {
  data: Buffer;
  mime: string | null;
  filename: string;
}): Promise<{ text: string; model: string; language: string | null; usage: ModelUsage }> {
  // verbose_json includes duration, which is what Whisper bills. Fall back when the server rejects that format.
  let res = await whisperRequest(target, input, "verbose_json");
  if ([400,415,422].includes(res.status)) {
    await res.body?.cancel();
    res = await whisperRequest(target, input, "json");
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new StageError("provider",`Transcription failed with HTTP ${res.status}`,res.status);
  }
  const result = (await res.json()) as { text?: string; language?: string };
  const usage = readModelUsage(result);
  await recordModelUsage({ kind: "transcription", model: target.model, usage });
  const text = result.text?.trim();
  if (!text) throw new StageError("incomplete","Transcription response had no text");
  return { text: redactSensitive(text), model: target.model, language: result.language ?? null, usage };
}
