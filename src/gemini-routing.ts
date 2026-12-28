import {flashLiteOnly} from "./config.ts";
import {pool} from "./db.ts";

const key = "gemini_compat";
export type GeminiTransport = "native" | "compat";

export async function geminiRouting(): Promise<{transport:GeminiTransport; locked:boolean}> {
  if (process.env.GEMINI_TRANSPORT === "compat") return {transport:"compat", locked:true};
  if (flashLiteOnly) return {transport:"native",locked:true};
  const {rows} = await pool.query("SELECT value FROM app_settings WHERE key=$1", [key]);
  return {transport:rows[0]?.value === 1 ? "compat" : "native", locked:false};
}

export async function saveGeminiTransport(transport:GeminiTransport) {
  if (flashLiteOnly || process.env.GEMINI_TRANSPORT === "compat") return false;
  await pool.query(`INSERT INTO app_settings (key,value) VALUES ($1,$2)
    ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [key, Number(transport === "compat")]);
  return true;
}
