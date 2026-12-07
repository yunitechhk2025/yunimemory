// Tries configured models in priority order. The env LLM_* settings are the last fallback.
import { config } from "./config.ts";
import { pool } from "./db.ts";

const TIMEOUT_MS = 60_000;

export const GEMINI_OPENAI_BASE = "https://generativelanguage.googleapis.com/v1beta/openai";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface Route {
  model: string;
  baseUrl: string;
  apiKey: string;
}

export async function listRoutes(): Promise<{
  id: string;
  provider: string;
  model: string;
  baseUrl: string;
  priority: number;
  enabled: boolean;
  keyHint: string;
  source: "admin" | "env";
}[]> {
  const { rows } = await pool.query(
    `SELECT id, provider, model, base_url, api_key, priority, enabled
     FROM llm_routes ORDER BY priority, id`,
  );
  const admin = rows.map((row) => ({
    id: String(row.id),
    provider: row.provider as string,
    model: row.model as string,
    baseUrl: row.base_url as string,
    priority: row.priority as number,
    enabled: row.enabled as boolean,
    keyHint: hint(row.api_key as string),
    source: "admin" as const,
  }));
  const env = config.agent.baseUrl && config.agent.apiKey
    ? [{
        id: "env",
        provider: "env",
        model: config.agent.model,
        baseUrl: config.agent.baseUrl,
        priority: 1000,
        enabled: true,
        keyHint: hint(config.agent.apiKey),
        source: "env" as const,
      }]
    : [];
  return [...admin, ...env];
}

/** First model that answers wins. Later routes (including the env model) are fallbacks. */
export async function completeChat(messages: ChatMessage[]): Promise<{ text: string; model: string }> {
  const routes = await enabledRoutes();
  if (routes.length === 0) throw new Error("No LLM configured. Add one in /admin or set LLM_BASE_URL and LLM_API_KEY.");
  const errors: string[] = [];
  for (const route of routes) {
    try {
      return { text: await callOne(route, messages), model: route.model };
    } catch (err) {
      errors.push(`${route.model}: ${err instanceof Error ? err.message : String(err)}`);
      console.error(`LLM ${route.model} failed:`, err);
    }
  }
  throw new Error(errors.join(" | "));
}

/** One short completion on a saved route. The API key stays in the database. */
export async function testRoute(id?: number): Promise<{ ok: boolean; model: string; text?: string; error?: string }> {
  const route = await probeRoute(id);
  if (!route) {
    return {
      ok: false,
      model: "",
      error: id == null ? "No enabled Gemini route" : "Route not found",
    };
  }
  try {
    const text = await callOne(route, [{
      role: "user",
      content: "用廣東話用一句話介紹你自己，唔好用普通話。",
    }]);
    return { ok: true, model: route.model, text };
  } catch (err) {
    return { ok: false, model: route.model, error: publicError(err, route.apiKey) };
  }
}

async function probeRoute(id?: number): Promise<Route | null> {
  const { rows } = id == null
    ? await pool.query(
        `SELECT model, base_url, api_key FROM llm_routes
         WHERE enabled AND provider = 'gemini'
         ORDER BY priority, id
         LIMIT 1`,
      )
    : await pool.query(
        `SELECT model, base_url, api_key FROM llm_routes WHERE id = $1`,
        [id],
      );
  const row = rows[0];
  if (!row) return null;
  return {
    model: row.model as string,
    baseUrl: String(row.base_url).replace(/\/$/, ""),
    apiKey: row.api_key as string,
  };
}

function publicError(err: unknown, secret: string): string {
  let message = err instanceof Error ? err.message : String(err);
  if (secret) message = message.split(secret).join("••••");
  return message.slice(0, 300);
}

/** First enabled Gemini route's model, or null when voice notes should not use Gemini. */
export async function enabledGeminiModel(): Promise<string | null> {
  const route = await probeRoute();
  return route?.model ?? null;
}

const TRANSCRIBE_PROMPT =
  "Transcribe this audio verbatim. Write exactly what is spoken. " +
  "If the speaker uses Cantonese (廣東話), keep the Cantonese wording as spoken. " +
  "Do not translate it into Mandarin (普通話) or any other language. " +
  "Do not add a translation, summary, labels, or commentary. Return only the transcript.";

/**
 * Official OpenAI-compatible audio input: chat/completions with input_audio.
 * Documented formats are wav and mp3.
 * https://ai.google.dev/gemini-api/docs/openai
 */
export async function transcribeWithGemini(
  audio: Buffer,
  format: "wav" | "mp3",
): Promise<{ text: string; model: string }> {
  const route = await probeRoute();
  if (!route) throw new Error("No enabled Gemini route");
  const res = await fetch(`${route.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${route.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: route.model,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: TRANSCRIBE_PROMPT },
          { type: "input_audio", input_audio: { data: audio.toString("base64"), format } },
        ],
      }],
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300).split(route.apiKey).join("••••");
    throw new Error(`HTTP ${res.status} ${body}`);
  }
  const result = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
  const text = messageText(result.choices?.[0]?.message?.content);
  if (!text) throw new Error("Transcription response had no text");
  return { text, model: route.model };
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    if (typeof part === "string") return part;
    if (part && typeof part === "object" && "text" in part && typeof part.text === "string") return part.text;
    return "";
  }).join("").trim();
}

async function enabledRoutes(): Promise<Route[]> {
  const { rows } = await pool.query(
    `SELECT model, base_url, api_key FROM llm_routes
     WHERE enabled ORDER BY priority, id`,
  );
  const routes: Route[] = rows.map((row) => ({
    model: row.model,
    baseUrl: String(row.base_url).replace(/\/$/, ""),
    apiKey: row.api_key,
  }));
  if (config.agent.baseUrl && config.agent.apiKey) {
    routes.push({ model: config.agent.model, baseUrl: config.agent.baseUrl, apiKey: config.agent.apiKey });
  }
  return routes;
}

async function callOne(route: Route, messages: ChatMessage[]): Promise<string> {
  const res = await fetch(`${route.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${route.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: route.model, messages }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  const result = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  const content = result.choices?.[0]?.message?.content?.trim();
  if (!content) throw new Error("response had no content");
  return content;
}

function hint(key: string): string {
  return key.length <= 4 ? "••••" : `••••${key.slice(-4)}`;
}
