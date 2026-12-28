import {flashLiteRate} from "./flash-lite.ts";
// API usage and list-price estimates. Token counts are stored only when a provider
// response includes them. Older replies are counted, and their tokens stay unknown.
import { pool } from "./db.ts";

export interface ModelUsage {
  inputTokens: number | null;
  cachedTokens?: number;
  outputTokens: number | null;
  audioSeconds: number | null;
}

export const EMPTY_USAGE: ModelUsage = { inputTokens: null, outputTokens: null, audioSeconds: null };

/**
 * Published list prices for the models this server calls.
 * A model that is not listed here is shown with cost "unknown". Do not add a guessed rate.
 *
 * gemini-4-hydrogen paid tier, per 1M tokens: input $1.50, output $7.50 (thinking tokens included).
 * That price table has no separate audio rate. Transcription audio is part of the input token count,
 * billed at the same input price as text. Output is the transcript, and thinking tokens are output.
 * https://aistudio.google.com/docs/pricing
 *
 * qwen4-max Singapore International deployment, per 1M tokens: input $1.50, output $4.50.
 * Thinking and non-thinking use the same price, for requests up to 1M input tokens.
 * This is not the Global deployment price ($1.413 / $4.24). Cache discounts and the
 * 1M-token free quota are not applied.
 * https://www.alibabacloud.com/help/en/model-studio/model-pricing
 *
 * whisper-1 is $0.006 per minute of audio, not per token.
 * https://developers.openai.com/api/docs/pricing
 */
export const MODEL_RATES = [
  flashLiteRate,
  {
    model: "gemini-4-hydrogen",
    billing: "tokens" as const,
    inputPerMillionUsd: 1.5,
    outputPerMillionUsd: 7.5,
    source: "https://aistudio.google.com/docs/pricing",
  },
  {
    model: "qwen4-max",
    billing: "tokens" as const,
    inputPerMillionUsd: 1.5,
    outputPerMillionUsd: 4.5,
    source: "https://www.alibabacloud.com/help/en/model-studio/model-pricing",
  },
  {
    model: "whisper-1",
    billing: "audio_minutes" as const,
    usdPerMinute: 0.006,
    source: "https://developers.openai.com/api/docs/pricing",
  },
];

type ModelRate = (typeof MODEL_RATES)[number];

const EXCLUDED = "WhatsApp Cloud API conversation fees and the Alibaba server are not included.";

const NOTES = [
  EXCLUDED,
  "Cached input shows provider-reported hits only. Estimates use full list prices before cache discounts.",
  "Token counts are saved only from responses that include them, starting with this log. Earlier calls are counted, and their tokens are unknown. Those missing counts are not estimated.",
  "Gemini 4 Hydrogen has no separate audio price. Transcription audio is billed as input tokens at $1.50 per 1M, the same rate as text. Output, including thinking tokens, is $7.50 per 1M.",
  "whisper-1 is $0.006 per minute of audio, not per token. The estimate uses the duration on the transcription response. A call with no duration stays unknown.",
  "qwen4-max uses the Singapore International list price ($1.50 input and $4.50 output per 1M tokens). Cache discounts and the free quota are not applied.",
  "Chat calls include agent replies (one call per model round, including tool rounds), brief phrasing, and model checks. Estimates use paid-tier list prices, not an invoice.",
];

export function addUsage(total: ModelUsage | null, next: ModelUsage): ModelUsage {
  if (!total) return next;
  return {
    inputTokens: total.inputTokens == null || next.inputTokens == null ? null : total.inputTokens + next.inputTokens,
    outputTokens: total.outputTokens == null || next.outputTokens == null ? null : total.outputTokens + next.outputTokens,
    ...((total.cachedTokens!=null || next.cachedTokens!=null) && {cachedTokens:(total.cachedTokens??0)+(next.cachedTokens??0)}),
    audioSeconds: total.audioSeconds == null && next.audioSeconds == null
      ? null
      : (total.audioSeconds ?? 0) + (next.audioSeconds ?? 0),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function firstNumber(values: unknown[]): number | null {
  for (const value of values) {
    const n = finiteNumber(value);
    if (n != null) return n;
  }
  return null;
}

/** Reads token counts and audio duration when the provider included them. Missing fields stay null. */
export function readModelUsage(body: unknown, geminiCompatible=false): ModelUsage {
  const record = asRecord(body);
  const native=asRecord(record?.usageMetadata);
  if(native) {
    const input=finiteNumber(native.promptTokenCount);
    const total=finiteNumber(native.totalTokenCount);
    const visible=finiteNumber(native.candidatesTokenCount);
    const cached=finiteNumber(native.cachedContentTokenCount);
    return {
      inputTokens:input,
      outputTokens:total!=null && input!=null && total>=input ? total-input :
        visible==null ? null : visible+(finiteNumber(native.thoughtsTokenCount)??0),
      ...(cached!=null && input!=null && cached<=input && {cachedTokens:cached}),
      audioSeconds:null
    };
  }
  const usage = asRecord(record?.usage);
  const seconds = firstNumber([usage?.seconds, usage?.duration, record?.duration]);
  const input = firstNumber([usage?.prompt_tokens, usage?.input_tokens]);
  const total = geminiCompatible ? finiteNumber(usage?.total_tokens) : null;
  const output = total!=null && input!=null && total>=input ? total-input : firstNumber([usage?.completion_tokens, usage?.output_tokens]);
  return {
    inputTokens: input == null ? null : Math.round(input),
    outputTokens: output == null ? null : Math.round(output),
    audioSeconds: seconds,
  };
}

/** One successful HTTP call. A logging failure must not fail the reply or the transcription. */
export async function recordModelUsage(input: {
  kind: "chat" | "transcription";
  model: string;
  usage: ModelUsage;
}): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO llm_usage (kind, model, input_tokens, output_tokens, audio_seconds, cached_tokens)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [input.kind, input.model, input.usage.inputTokens, input.usage.outputTokens, input.usage.audioSeconds, input.usage.cachedTokens??null],
    );
  } catch (err) {
    console.error("llm usage log failed:", err instanceof Error ? err.message : err);
  }
}

interface UsageRow {
  model: string;
  kind: string;
  calls: number;
  calls_with_tokens: number;
  input_tokens: string | number;
  cached_tokens: string | number | null;
  output_tokens: string | number;
  calls_with_audio: number;
  audio_seconds: number;
}

const USAGE_SQL = `
WITH calls AS (
  SELECT kind, model, input_tokens, output_tokens, audio_seconds, created_at, cached_tokens
  FROM llm_usage
  UNION ALL
  SELECT 'chat', model, input_tokens, output_tokens, NULL::numeric, created_at, NULL
  FROM agent_runs
  WHERE model IS NOT NULL AND usage_captured = false
  UNION ALL
  SELECT 'transcription', model, input_tokens, output_tokens, audio_seconds, created_at, NULL
  FROM transcripts
  WHERE usage_captured = false
  UNION ALL
  SELECT 'transcription', transcript_model, transcript_input_tokens, transcript_output_tokens,
         transcript_audio_seconds, created_at, NULL
  FROM linked_messages
  WHERE transcript IS NOT NULL
    AND transcript_model IS NOT NULL
    AND transcript_usage_captured = false
)
SELECT model, kind,
       sum(cached_tokens)::bigint AS cached_tokens,
       count(*)::int AS calls,
       count(*) FILTER (WHERE input_tokens IS NOT NULL AND output_tokens IS NOT NULL)::int AS calls_with_tokens,
       COALESCE(sum(input_tokens) FILTER (WHERE input_tokens IS NOT NULL AND output_tokens IS NOT NULL), 0)::bigint AS input_tokens,
       COALESCE(sum(output_tokens) FILTER (WHERE input_tokens IS NOT NULL AND output_tokens IS NOT NULL), 0)::bigint AS output_tokens,
       count(*) FILTER (WHERE audio_seconds IS NOT NULL)::int AS calls_with_audio,
       COALESCE(sum(audio_seconds) FILTER (WHERE audio_seconds IS NOT NULL), 0)::float8 AS audio_seconds
FROM calls
WHERE ($1::timestamptz IS NULL OR created_at >= $1)
GROUP BY model, kind
ORDER BY model, kind
`;

function asNumber(value: string | number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function rateFor(model: string): ModelRate | undefined {
  return MODEL_RATES.find((rate) => rate.model === model);
}

interface Folded {
  chatCalls: number;
  transcriptions: number;
  calls: number;
  callsWithTokens: number;
  inputTokens: number;
  cachedTokens: number | null;
  outputTokens: number;
  callsWithAudio: number;
  audioSeconds: number;
}

function fold(rows: UsageRow[]): Map<string, Folded> {
  const byModel = new Map<string, Folded>();
  for (const row of rows) {
    const folded = byModel.get(row.model) ?? {
      chatCalls: 0,
      transcriptions: 0,
      calls: 0,
      callsWithTokens: 0,
      inputTokens: 0,
      cachedTokens: null,
      outputTokens: 0,
      callsWithAudio: 0,
      audioSeconds: 0,
    };
    const calls = row.calls;
    if (row.kind === "transcription") folded.transcriptions += calls;
    else folded.chatCalls += calls;
    folded.calls += calls;
    folded.callsWithTokens += row.calls_with_tokens;
    if(row.cached_tokens!=null) folded.cachedTokens=(folded.cachedTokens??0)+asNumber(row.cached_tokens);
    folded.inputTokens += asNumber(row.input_tokens);
    folded.outputTokens += asNumber(row.output_tokens);
    folded.callsWithAudio += row.calls_with_audio;
    folded.audioSeconds += row.audio_seconds;
    byModel.set(row.model, folded);
  }
  return byModel;
}

export interface UsageModel {
  model: string;
  billing: "tokens" | "audio_minutes" | null;
  chat_calls: number;
  transcriptions: number;
  input_tokens: number | null;
  cached_tokens: number | null;
  output_tokens: number | null;
  audio_seconds: number | null;
  estimated_usd: number | null;
}

function modelLine(model: string, folded: Folded): UsageModel {
  const rate = rateFor(model);
  const billing = rate?.billing ?? null;
  const tokensKnown = folded.calls > 0 && folded.callsWithTokens === folded.calls;
  const audioKnown = folded.calls > 0 && folded.callsWithAudio === folded.calls;
  let estimated: number | null = null;
  if (rate?.billing === "tokens" && tokensKnown) {
    estimated = roundUsd(
      (folded.inputTokens / 1_000_000) * rate.inputPerMillionUsd
      + (folded.outputTokens / 1_000_000) * rate.outputPerMillionUsd,
    );
  } else if (rate?.billing === "audio_minutes" && audioKnown) {
    estimated = roundUsd((folded.audioSeconds / 60) * rate.usdPerMinute);
  }
  return {
    model,
    billing,
    chat_calls: folded.chatCalls,
    transcriptions: folded.transcriptions,
    cached_tokens: folded.cachedTokens,
    input_tokens: billing === "audio_minutes" ? null : tokensKnown ? folded.inputTokens : null,
    output_tokens: billing === "audio_minutes" ? null : tokensKnown ? folded.outputTokens : null,
    audio_seconds: billing === "audio_minutes" && audioKnown ? Math.round(folded.audioSeconds * 1000) / 1000 : null,
    estimated_usd: estimated,
  };
}

function summarize(rows: UsageRow[]): { models: UsageModel[]; totals: UsageModel } {
  const lines = [...fold(rows).entries()]
    .map(([model, folded]) => modelLine(model, folded))
    .sort((a, b) => a.model.localeCompare(b.model));
  const chatCalls = lines.reduce((sum, line) => sum + line.chat_calls, 0);
  const transcriptions = lines.reduce((sum, line) => sum + line.transcriptions, 0);
  const tokenLines = lines.filter((line) => line.billing !== "audio_minutes");
  const tokensComplete = tokenLines.every((line) => line.input_tokens != null && line.output_tokens != null);
  const costComplete = lines.every((line) => line.estimated_usd != null);
  const empty = lines.length === 0;
  return {
    models: lines,
    totals: {
      model: "total",
      billing: null,
      chat_calls: chatCalls,
      transcriptions,
      cached_tokens: tokenLines.some(l=>l.cached_tokens!=null) ? tokenLines.reduce((sum,l)=>sum+(l.cached_tokens??0),0) : null,
      input_tokens: empty || !tokensComplete ? (empty ? 0 : null) : tokenLines.reduce((sum, line) => sum + (line.input_tokens ?? 0), 0),
      output_tokens: empty || !tokensComplete ? (empty ? 0 : null) : tokenLines.reduce((sum, line) => sum + (line.output_tokens ?? 0), 0),
      audio_seconds: null,
      estimated_usd: empty ? 0 : costComplete ? roundUsd(lines.reduce((sum, line) => sum + (line.estimated_usd ?? 0), 0)) : null,
    },
  };
}

function publishedRate(rate: ModelRate): Record<string, string | number> {
  if (rate.billing === "audio_minutes") {
    return { model: rate.model, billing: rate.billing, usd_per_minute: rate.usdPerMinute, source: rate.source };
  }
  return {
    model: rate.model,
    billing: rate.billing,
    input_per_million_usd: rate.inputPerMillionUsd,
    output_per_million_usd: rate.outputPerMillionUsd,
    source: rate.source,
  };
}

/** This Hong Kong month, and all time. Costs are list-price estimates, or null when unknown. */
export async function usageReport(): Promise<{
  excluded: string;
  notes: string[];
  rates: Record<string, string | number>[];
  month: { label: string; timezone: string; models: UsageModel[]; totals: UsageModel };
  all_time: { models: UsageModel[]; totals: UsageModel };
}> {
  const { rows: clock } = await pool.query(
    `SELECT (date_trunc('month', now() AT TIME ZONE 'Asia/Hong_Kong') AT TIME ZONE 'Asia/Hong_Kong') AS month_start,
            to_char(now() AT TIME ZONE 'Asia/Hong_Kong', 'YYYY-MM') AS label`,
  );
  const monthStart = clock[0]?.month_start ?? null;
  const label = typeof clock[0]?.label === "string" ? clock[0].label : "";
  const [month, allTime] = await Promise.all([
    pool.query<UsageRow>(USAGE_SQL, [monthStart]),
    pool.query<UsageRow>(USAGE_SQL, [null]),
  ]);
  return {
    excluded: EXCLUDED,
    notes: NOTES,
    rates: MODEL_RATES.map(publishedRate),
    month: { label, timezone: "Asia/Hong_Kong", ...summarize(month.rows) },
    all_time: summarize(allTime.rows),
  };
}
