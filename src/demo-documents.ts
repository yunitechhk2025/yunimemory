import { spawn } from "node:child_process";
import { basename, extname } from "node:path";
import { inspectOffice, officeMime } from "./demo-formats.ts";
import { DemoError } from "./demo-workflows.ts";
import { screenMedia } from "./local-media.ts";
import { redactSensitive } from "./sensitive.ts";

// Keep raw case uploads within the production proxy's request-body limit.
export const SOURCE_LIMIT = 6 * 1024 * 1024;
type ImageMime = "image/jpeg" | "image/png" | "image/webp";
export interface SourceInspection {
  status: "ready" | "needs_review" | "awaiting_transcription" | "unavailable";
  text?: string;
  sheets?: { name: string; cells: { ref: string; value: string; formula?: string; sharedFormulaRef?: string }[] }[];
  slides?: string[];
  detail?: string;
}

export function imageMime(bytes: Buffer): ImageMime | null {
  if (bytes.subarray(0, 3).toString("hex") === "ffd8ff") return "image/jpeg";
  if (bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "image/png";
  if (bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

export function decodeText(bytes: Buffer): string {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\0")) throw new Error();
    return text;
  } catch {
    throw new DemoError("Expected a UTF-8 text file.", 422);
  }
}

export async function inspectSource(filename: string, bytes: Buffer, transcript?: string | null): Promise<{ mime: string; inspection: SourceInspection }> {
  if (!bytes.length || bytes.length > SOURCE_LIMIT) throw new DemoError("A source file must be between 1 byte and 6 MiB.", 413);
  const format = extname(filename).toLowerCase().slice(1);
  if (format === "xlsx" || format === "docx" || format === "pptx") {
    try {
      const office = inspectOffice(format, bytes);
      const sheets = office.sheets?.map(sheet => ({
        name: redactSensitive(sheet.name),
        cells: sheet.cells.map(cell => ({ ...cell, value: redactSensitive(cell.value),
          ...(cell.formula ? { formula: redactSensitive(cell.formula) } : {}) })),
      }));
      const readable = format === "xlsx" ? sheets?.some(sheet => sheet.cells.length)
        : format === "pptx" ? office.slides?.some(slide => Boolean(slide.trim())) : Boolean(office.text.trim());
      return { mime: officeMime[format], inspection: { status: readable ? "ready" : "needs_review",
        detail: !readable ? "No readable Office text was found." : office.text.length > 60_000 ? "The text preview is shortened." : undefined,
        text: redactSensitive(office.text).slice(0, 60_000),
        sheets, slides: office.slides?.map(slide => redactSensitive(slide).slice(0, 12_000)) } };
    } catch {
      throw new DemoError("The Office file is invalid, unsupported, or exceeds inspection limits.", 422);
    }
  }
  if (format === "pdf" && bytes.subarray(0, 5).toString() === "%PDF-") {
    const text = await screenMedia("document", "application/pdf", bytes);
    return { mime: "application/pdf", inspection: text.startsWith("[PDF text]")
      ? { status: "ready", text: redactSensitive(text) }
      : { status: "unavailable", detail: "No screened PDF text. The PDF may be scanned, sensitive, or the local reader unavailable." } };
  }
  const image = imageMime(bytes);
  if (image && ["jpg", "jpeg", "png", "webp"].includes(format)) {
    const expected = format === "jpg" || format === "jpeg" ? "image/jpeg" : `image/${format}`;
    if (image !== expected) throw new DemoError("Image bytes and extension disagree.", 422);
    return { mime: image, inspection: { status: "needs_review", detail: "Image retained. Add a source-specific observation or request an image draft." } };
  }
  const audio = format === "amr" && /^#!AMR(?:-WB)?\n/.test(bytes.subarray(0, 9).toString("ascii")) ? "audio/amr"
    : ["ogg", "opus"].includes(format) && bytes.subarray(0, 4).toString("ascii") === "OggS" ? "audio/ogg"
    : format === "wav" && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WAVE" ? "audio/wav"
    : format === "mp3" && (bytes.subarray(0, 3).toString("ascii") === "ID3" || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) ? "audio/mpeg" : null;
  if (audio) return { mime: audio, inspection: transcript
    ? { status: "ready", text: redactSensitive(transcript) }
    : { status: "awaiting_transcription", detail: "Use the configured speech route or provide a reviewed transcript." } };
  if (["txt", "csv", "md"].includes(format)) return { mime: format === "csv" ? "text/csv" : "text/plain",
    inspection: { status: "ready", text: redactSensitive(decodeText(bytes)).slice(0, 60_000) } };
  throw new DemoError("Unsupported file type or content.", 415);
}

export interface DemoFile {
  filename: string;
  mime: string;
  bytes: Buffer;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function reportHtml(
  title: string, body: string, images: { filename: string; mime: string; bytes: Buffer; caption: string; sourceId: string; sha256: string }[] = [],
): Buffer {
  const photos = images.map(image => `<figure><img src="data:${image.mime};base64,${image.bytes.toString("base64")}" alt="${escapeHtml(image.caption)}"><figcaption>${escapeHtml(image.caption)} · ${escapeHtml(basename(image.filename))}<br>Source ${escapeHtml(image.sourceId)} · SHA-256 ${escapeHtml(image.sha256)}</figcaption></figure>`);
  return Buffer.from(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><title>${escapeHtml(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:2rem auto;padding:0 1rem;max-width:840px;color:#182028}main{white-space:pre-wrap;overflow-wrap:anywhere}figure{margin:1.5rem 0;break-inside:avoid}img{display:block;max-width:100%;max-height:27rem;object-fit:contain}figcaption{font-size:.85em;overflow-wrap:anywhere}@media print{body{max-width:none;margin:0}}</style></head><body><h1>${escapeHtml(title)}</h1><main>${escapeHtml(body)}</main>${photos.join("")}</body></html>`);
}

export async function pdfFromHtml(html: Buffer): Promise<Buffer> {
  const renderer = process.env.YUNI_DEMO_PDF_RENDERER;
  if (!renderer) throw new DemoError("PDF renderer is not configured. Download the print-ready HTML.", 409);
  return await new Promise<Buffer>((resolve, reject) => {
    const proc = spawn(renderer, [], { stdio: ["pipe", "pipe", "ignore"], timeout: 30_000,
      killSignal: "SIGKILL", env: { PATH: process.env.PATH, LANG: process.env.LANG } });
    const chunks: Buffer[] = [];
    let size = 0;
    proc.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) proc.kill("SIGKILL");
      else chunks.push(chunk);
    });
    const failed = () => reject(new DemoError("The configured PDF renderer failed.", 502));
    proc.on("error", failed);
    proc.stdin.on("error", failed);
    proc.on("close", (code) => {
      const pdf = Buffer.concat(chunks);
      if (code !== 0 || pdf.subarray(0, 5).toString() !== "%PDF-" || !pdf.subarray(-1024).includes("%%EOF")) failed();
      else resolve(pdf);
    });
    proc.stdin.end(html);
  });
}
