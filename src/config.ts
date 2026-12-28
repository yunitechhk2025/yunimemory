import {flashLite,googleBase} from "./flash-lite.ts";
import { numberASession } from "./number-a.ts";
import { readFileSync } from "node:fs";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable ${name} (see .env.example)`);
  }
  return value;
}

export type ChannelName = "human" | "agent";

export interface ChannelConfig {
  name: ChannelName;
  verifyToken: string;
  appSecret: string;
  accessToken: string;
  phoneNumberId: string;
}

/** A channel is enabled only when both its verify token and app secret are set. */
function channel(name: ChannelName, prefix: string): ChannelConfig | undefined {
  const verifyToken = process.env[`${prefix}_VERIFY_TOKEN`];
  const appSecret = process.env[`${prefix}_APP_SECRET`];
  if (!verifyToken || !appSecret) return undefined;
  return {
    name,
    verifyToken,
    appSecret,
    accessToken: process.env[`${prefix}_ACCESS_TOKEN`] || "",
    phoneNumberId: process.env[`${prefix}_PHONE_NUMBER_ID`] || "",
  };
}

function systemPrompt(): string {
  const file = process.env.AGENT_SYSTEM_PROMPT_FILE || "./prompts/agent-system.md";
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "You are a helpful customer service assistant. Answer briefly.";
  }
}

function contextWindowTokens(): number {
  const value = Number(process.env.AGENT_CONTEXT_WINDOW_TOKENS || 32_768);
  if (!Number.isSafeInteger(value) || value < 8192 || value > 2_000_000) {
    throw new Error("AGENT_CONTEXT_WINDOW_TOKENS must be an integer between 8192 and 2000000");
  }
  return value;
}

export const flashLiteOnly = process.env.YUNI_FLASH_LITE_ONLY === "true";
const sharedKey=flashLiteOnly ? required("YUNI_GEMINI_KEY").trim() : "";
if(flashLiteOnly && !sharedKey) throw Error("Empty YUNI_GEMINI_KEY");
const graphBase = (process.env.GRAPH_BASE_URL || "https://graph.facebook.com").replace(/\/$/, "");
const graphVersion = process.env.GRAPH_API_VERSION;

const linked = process.env.WA_HUMAN_SOURCE !== "cloud";
const human = linked ? undefined : channel("human", "WA_HUMAN");

export const config = {
  linked,
  archiveId: linked ? numberASession : human?.phoneNumberId,
  port: Number(process.env.PORT || 3000),
  databaseUrl: required("DATABASE_URL"),
  channels: {
    human,
    agent: channel("agent", "WA_AGENT"),
  } as Record<ChannelName, ChannelConfig | undefined>,
  graphUrl: graphVersion ? `${graphBase}/${graphVersion}` : graphBase,
  geminiVideoApiKey: flashLiteOnly ? (process.env.GEMINI_VIDEO_API_KEY?.trim() ? sharedKey : "") : process.env.GEMINI_VIDEO_API_KEY?.trim() || "",
  geminiVideoReuseKey: process.env.GEMINI_VIDEO_REUSE_KEY === "true",
  mediaDir: process.env.MEDIA_DIR || "./data/media",
  /** Root of read-only linked-phone auth on the linked_auth volume. The original phone stays as files in this directory. Each extra phone is phones/<id>/. */
  linkedAuthDir: process.env.LINKED_AUTH_DIR || "./data/linked-auth",
  /** Empty disables the /admin viewer entirely. */
  adminPassword: process.env.ADMIN_PASSWORD || "",
  transcribe: {
    baseUrl: (process.env.TRANSCRIBE_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, ""),
    apiKey: process.env.TRANSCRIBE_API_KEY || "",
    model: process.env.TRANSCRIBE_MODEL || "whisper-1",
    maxAttempts: 3,
  },
  agent: {
    baseUrl: flashLiteOnly ? googleBase : (process.env.LLM_BASE_URL || "").replace(/\/$/, ""),
    apiKey: flashLiteOnly ? sharedKey : process.env.LLM_API_KEY || "",
    model: flashLiteOnly ? flashLite : process.env.LLM_MODEL?.trim() || "",
    systemPrompt: systemPrompt(),
    contextWindowTokens: contextWindowTokens(),
    /** Messages from the same customer's human-number chat given as background; 0 disables. */
    humanHistoryLimit: Number(process.env.AGENT_HUMAN_HISTORY_LIMIT || 30),
    fallbackReply: process.env.AGENT_FALLBACK_REPLY || "抱歉，我暂时无法回答，请稍后再试。",
  },
};

/** One Meta webhook can deliver changes for either configured business number. */
export function businessChannel(phoneNumberId: string | undefined): ChannelName | null {
  if (!phoneNumberId) return null;
  if (phoneNumberId === config.channels.human?.phoneNumberId) return "human";
  if (phoneNumberId === config.channels.agent?.phoneNumberId) return "agent";
  return null;
}

export function isBusinessPhoneNumberId(phoneNumberId: string | undefined): boolean {
  return businessChannel(phoneNumberId) !== null;
}

export function webhookScope(signer:unknown){
  const channel=signer==="agent" || signer==="human"?config.channels[signer]:undefined;
  return (id:string|undefined)=>{
    const destination=businessChannel(id);
    return Boolean(channel?.appSecret && destination && channel.appSecret===config.channels[destination]?.appSecret);
  };
}
