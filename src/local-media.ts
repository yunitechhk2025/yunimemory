import { spawn } from "node:child_process";
import { looksLikeSensitiveDocument, redactSensitive, SENSITIVE_ATTACHMENT, UNSCREENED_ATTACHMENT } from "./sensitive.ts";

export const MAX_LOCAL_MEDIA_BYTES = 8 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 32 * 1024;
const imageTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
export const localSpeechCommand = process.env.LOCAL_AUDIO_TRANSCRIBER?.trim();

export function canScreenMedia(kind: string): boolean {
  return kind === "image" || kind === "document" || (kind === "audio" && Boolean(localSpeechCommand));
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

function confidentOcrText(tsv: string): string | null {
  const words: string[] = [];
  let previousLine = "";
  for (const row of tsv.split("\n")) {
    const columns = row.split("\t");
    if (columns[0] !== "5" || !columns[11]?.trim()) continue;
    const confidence = Number(columns[10]);
    if (!Number.isFinite(confidence) || confidence < 60) return null;
    const line = columns.slice(1, 5).join(":");
    if (previousLine && line !== previousLine) words.push("\n");
    words.push(columns[11].trim());
    previousLine = line;
  }
  return words.length ? words.join(" ").replace(/ *\n */gu, "\n") : null;
}

export async function screenMedia(kind: string, mime: string | null, data: Buffer): Promise<string> {
  if (!data.length || data.length > MAX_LOCAL_MEDIA_BYTES) return UNSCREENED_ATTACHMENT;
  if (kind === "image" && imageTypes.has(mime?.split(";")[0].trim().toLowerCase() ?? "")) {
    const tsv = await runLocal("tesseract", ["stdin", "stdout", "-l", "eng+chi_tra+chi_sim", "tsv"], data);
    const text = tsv ? confidentOcrText(tsv) : null;
    if (!text || !/[\p{L}\p{N}]/u.test(text)) return UNSCREENED_ATTACHMENT;
    if (looksLikeSensitiveDocument(text)) return SENSITIVE_ATTACHMENT;
    return "[Image text]\n" + text;
  }
  if (kind === "document" && data.subarray(0, 5).toString() === "%PDF-") {
    const text = await runLocal("pdftotext", ["-enc", "UTF-8", "-l", "20", "-", "-"], data);
    if (!text || !/[\p{L}\p{N}]/u.test(text)) return UNSCREENED_ATTACHMENT;
    if (looksLikeSensitiveDocument(text)) return SENSITIVE_ATTACHMENT;
    return "[PDF text]\n" + text;
  }
  if (kind === "audio" && localSpeechCommand) {
    const text = await runLocal(localSpeechCommand, [], data);
    return text ? "[Voice transcript]\n" + redactSensitive(text) : UNSCREENED_ATTACHMENT;
  }
  return UNSCREENED_ATTACHMENT;
}
