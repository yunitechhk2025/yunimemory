// Speech-to-text target. A row in transcribe_config overrides env TRANSCRIBE_*.
import { config } from "./config.ts";
import { pool } from "./db.ts";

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

/** Settings the worker should call. Null means transcription is off. */
export async function activeTranscribe(): Promise<TranscribeTarget | null> {
  const row = await storedConfig();
  if (row) {
    const apiKey = String(row.api_key || "").trim();
    if (!row.enabled || !apiKey) return null;
    return {
      baseUrl: String(row.base_url).replace(/\/$/, ""),
      apiKey,
      model: String(row.model).trim(),
    };
  }
  if (!config.transcribe.apiKey) return null;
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
}> {
  const row = await storedConfig();
  if (row) {
    const apiKey = String(row.api_key || "").trim();
    return {
      baseUrl: String(row.base_url),
      model: String(row.model),
      enabled: Boolean(row.enabled),
      keyHint: apiKey ? hint(apiKey) : "",
      source: "admin",
    };
  }
  if (config.transcribe.apiKey) {
    return {
      baseUrl: config.transcribe.baseUrl,
      model: config.transcribe.model,
      enabled: true,
      keyHint: hint(config.transcribe.apiKey),
      source: "env",
    };
  }
  return {
    baseUrl: config.transcribe.baseUrl,
    model: config.transcribe.model,
    enabled: false,
    keyHint: "",
    source: "none",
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
