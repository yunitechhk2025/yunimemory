import { randomBytes } from "node:crypto";
import { DRIVE, google, googleErrorMessage, googleRaw } from "./client.ts";

const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const MAX_TEXT = 40_000;
const MAX_SHEET_ROWS = 500;

const GOOGLE_DOC = "application/vnd.google-apps.document";
const GOOGLE_SHEET = "application/vnd.google-apps.spreadsheet";
const GOOGLE_SLIDES = "application/vnd.google-apps.presentation";
const FOLDER = "application/vnd.google-apps.folder";
const CONVERT_TO_DOC = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/rtf",
]);
const CONVERT_TO_SHEET = new Set([
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/csv",
]);

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  webViewLink?: string;
}

const FILE_FIELDS = "id,name,mimeType,modifiedTime,webViewLink";
const ALL_DRIVES = "supportsAllDrives=true&includeItemsFromAllDrives=true";

function quote(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

async function listFiles(q: string, pageSize: number, orderBy?: string): Promise<DriveFile[]> {
  const params = new URLSearchParams({ q, pageSize: String(pageSize), fields: `files(${FILE_FIELDS})` });
  if (orderBy) params.set("orderBy", orderBy);
  const result = (await google(`${DRIVE}/files?${params}&${ALL_DRIVES}`)) as { files?: DriveFile[] };
  return result.files ?? [];
}

function kind(mimeType: string): string {
  if (mimeType === GOOGLE_DOC) return "Google Doc";
  if (mimeType === GOOGLE_SHEET) return "Google Sheet";
  if (mimeType === GOOGLE_SLIDES) return "Google Slides";
  if (mimeType === FOLDER) return "folder";
  if (mimeType === "application/pdf") return "PDF";
  if (mimeType.includes("wordprocessingml") || mimeType === "application/msword") return "Word";
  if (mimeType.includes("spreadsheetml") || mimeType === "application/vnd.ms-excel") return "Excel";
  return mimeType;
}

export function describe(files: DriveFile[]): string {
  if (files.length === 0) return "No files found.";
  return files
    .map((f) => `- ${f.name} [${kind(f.mimeType)}] id=${f.id}${f.modifiedTime ? ` modified=${f.modifiedTime.slice(0, 10)}` : ""}`)
    .join("\n");
}

export async function recentDriveFiles(limit = 5): Promise<DriveFile[]> {
  return listFiles("trashed = false", limit, "modifiedTime desc");
}

export async function searchDrive(query: string): Promise<string> {
  const term = query.trim();
  if (!term) return "Empty search.";
  const q = `trashed = false and (name contains ${quote(term)} or fullText contains ${quote(term)})`;
  return describe(await listFiles(q, 15));
}

export async function listDriveFolder(folder: string): Promise<string> {
  const target = folder.trim();
  if (!target) return "Folder name or id is required.";
  let folderId = "";
  let folderName = target;
  if (/^(root|my drive|我的雲端硬碟|我的云端硬盘)$/i.test(target)) {
    folderId = "root";
    folderName = "My Drive";
  } else if (/^[\w-]{20,}$/.test(target)) {
    try {
      const meta = (await google(`${DRIVE}/files/${target}?fields=id,name,mimeType&supportsAllDrives=true`)) as DriveFile;
      if (meta.mimeType === FOLDER) {
        folderId = meta.id;
        folderName = meta.name;
      }
    } catch {
      // Not an id this account can see; fall back to a name search.
    }
  }
  if (!folderId) {
    const matches = await listFiles(`trashed = false and mimeType = '${FOLDER}' and name contains ${quote(target)}`, 5);
    if (matches.length === 0) return `No folder named "${target}".`;
    if (matches.length > 1 && !matches.some((m) => m.name === target)) {
      return `Several folders match "${target}". Ask which one, or use an id:\n${describe(matches)}`;
    }
    const exact = matches.find((m) => m.name === target) ?? matches[0];
    folderId = exact.id;
    folderName = exact.name;
  }
  const files: DriveFile[] = [];
  let pageToken = "";
  do {
    const params = new URLSearchParams({
      q: `${quote(folderId)} in parents and trashed = false`,
      pageSize: "100",
      fields: `nextPageToken,files(${FILE_FIELDS})`,
      orderBy: "folder,name",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const page = (await google(`${DRIVE}/files?${params}&${ALL_DRIVES}`)) as { files?: DriveFile[]; nextPageToken?: string };
    files.push(...(page.files ?? []));
    pageToken = page.nextPageToken ?? "";
  } while (pageToken && files.length < 300);
  return `Folder "${folderName}" (${files.length} items${pageToken ? ", first 300 shown" : ""}):\n${describe(files)}`;
}

export async function readDriveFile(fileId: string): Promise<string> {
  const id = fileId.trim();
  if (!/^[\w-]{10,}$/.test(id)) return "Invalid file id. Search for the file first and use its id.";
  const meta = (await google(`${DRIVE}/files/${id}?fields=${FILE_FIELDS}&supportsAllDrives=true`)) as DriveFile;
  const header = `File: ${meta.name} [${kind(meta.mimeType)}]\n\n`;
  let text: string;
  if (meta.mimeType === GOOGLE_DOC || meta.mimeType === GOOGLE_SLIDES) {
    text = await exportText(id);
  } else if (meta.mimeType === GOOGLE_SHEET) {
    text = await readSheet(id);
  } else if (CONVERT_TO_DOC.has(meta.mimeType)) {
    text = await withConvertedCopy(meta, GOOGLE_DOC, exportText);
  } else if (CONVERT_TO_SHEET.has(meta.mimeType)) {
    text = await withConvertedCopy(meta, GOOGLE_SHEET, readSheet);
  } else if (meta.mimeType.startsWith("text/")) {
    text = await (await googleRaw(`${DRIVE}/files/${id}?alt=media&supportsAllDrives=true`)).text();
  } else if (meta.mimeType === FOLDER) {
    return listDriveFolder(id);
  } else {
    return `${header}This file type cannot be read. Supported: Google Docs, Sheets, Slides, PDF, Word (.docx) and Excel (.xlsx).`;
  }
  text = text.trim();
  if (!text) return `${header}(The file has no readable text. Scanned PDFs without text may come back empty.)`;
  return header + (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n\n[Truncated: showing the first ${MAX_TEXT} characters]` : text);
}

async function exportText(id: string): Promise<string> {
  return (await googleRaw(`${DRIVE}/files/${id}/export?mimeType=text/plain`)).text();
}

async function readSheet(id: string): Promise<string> {
  const meta = (await google(`${SHEETS}/${id}?fields=sheets.properties.title`)) as {
    sheets?: { properties?: { title?: string } }[];
  };
  const titles = (meta.sheets ?? []).map((s) => s.properties?.title ?? "").filter(Boolean);
  if (titles.length === 0) return "";
  const params = new URLSearchParams();
  for (const title of titles) params.append("ranges", `'${title.replace(/'/g, "''")}'`);
  const data = (await google(`${SHEETS}/${id}/values:batchGet?${params}`)) as {
    valueRanges?: { values?: unknown[][] }[];
  };
  return titles.map((title, i) => {
    const rows = data.valueRanges?.[i]?.values ?? [];
    const shown = rows.slice(0, MAX_SHEET_ROWS).map((row) => row.map((cell) => String(cell ?? "")).join("\t"));
    const more = rows.length > MAX_SHEET_ROWS ? `\n[${rows.length - MAX_SHEET_ROWS} more rows not shown]` : "";
    return `## Sheet: ${title}\n${shown.join("\n")}${more}`;
  }).join("\n\n");
}

async function withConvertedCopy(meta: DriveFile, target: string, read: (id: string) => Promise<string>): Promise<string> {
  const copy = (await google(`${DRIVE}/files/${meta.id}/copy?supportsAllDrives=true&fields=id`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: `[yunimemory temp] ${meta.name}`, mimeType: target, parents: ["root"] }),
  })) as { id: string };
  try {
    return await read(copy.id);
  } finally {
    await googleRaw(`${DRIVE}/files/${copy.id}?supportsAllDrives=true`, { method: "DELETE" })
      .catch((err) => console.error(`Could not delete temporary Drive copy ${copy.id}:`, err));
  }
}

/**
 * Creates a Google Doc by uploading HTML (then plain text) and converting it
 * with the existing drive.file scope. No Docs API scope and no email.
 */
export async function createGoogleDoc(
  title: string,
  html: string,
  plain: string,
): Promise<{ name: string; link: string }> {
  try {
    try {
      return await postGoogleDoc(title, "text/html; charset=UTF-8", html);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("Google Doc HTML upload failed:", message.slice(0, 200));
      return await postGoogleDoc(title, "text/plain; charset=UTF-8", plain);
    }
  } catch (err) {
    throw new Error(googleErrorMessage(err));
  }
}

async function postGoogleDoc(
  title: string,
  contentType: string,
  body: string,
): Promise<{ name: string; link: string }> {
  const boundary = `yunimemory${randomBytes(12).toString("hex")}`;
  const meta = JSON.stringify({ name: title, mimeType: GOOGLE_DOC });
  const payload = [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    meta,
    `--${boundary}`,
    `Content-Type: ${contentType}`,
    "",
    body,
    `--${boundary}--`,
    "",
  ].join("\r\n");
  const created = (await google(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,webViewLink",
    {
      method: "POST",
      headers: { "content-type": `multipart/related; boundary=${boundary}` },
      body: payload,
    },
  )) as { id?: string; name?: string; webViewLink?: string };
  if (!created.id) throw new Error("Drive did not return a document id");
  const name = created.name || title;
  const link = created.webViewLink || `https://docs.google.com/document/d/${created.id}/edit`;
  let exported = "";
  try {
    exported = (await exportText(created.id)).trim();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("Could not re-read new Google Doc:", message.slice(0, 200));
    return { name, link };
  }
  if (!exported) {
    await googleRaw(`${DRIVE}/files/${created.id}?supportsAllDrives=true`, { method: "DELETE" })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error("Could not delete empty Google Doc:", message.slice(0, 200));
      });
    throw new Error("Drive created a document with no text");
  }
  return { name, link };
}
