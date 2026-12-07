// The boss's Google account: OAuth connection from /admin and read-only Drive
// tools the agent can call. PDF, Word and Excel files are read by letting Drive
// convert a temporary copy to Google Docs/Sheets, so no parsers are bundled here.
import { pool } from "./db.ts";

const SCOPES = [
  "https://www.googleapis.com/auth/drive.readonly",
  // Only covers files this app creates: the temporary converted copies it deletes again.
  "https://www.googleapis.com/auth/drive.file",
  "https://www.googleapis.com/auth/spreadsheets.readonly",
];
const DRIVE = "https://www.googleapis.com/drive/v3";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const TIMEOUT_MS = 30_000;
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

interface Account {
  client_id: string;
  client_secret: string;
  refresh_token: string | null;
  email: string | null;
  connected_at: Date | null;
}

async function account(): Promise<Account | undefined> {
  const { rows } = await pool.query(
    "SELECT client_id, client_secret, refresh_token, email, connected_at FROM google_account WHERE id = 1",
  );
  return rows[0];
}

function hint(secret: string): string {
  return secret.length <= 4 ? "••••" : `••••${secret.slice(-4)}`;
}

/** What /admin may show. Never includes the client secret or tokens. */
export async function googleView(): Promise<{
  clientId: string;
  secretHint: string;
  connected: boolean;
  email: string | null;
  connectedAt: Date | null;
}> {
  const row = await account();
  return {
    clientId: row?.client_id ?? "",
    secretHint: row?.client_secret ? hint(row.client_secret) : "",
    connected: Boolean(row?.refresh_token),
    email: row?.email ?? null,
    connectedAt: row?.connected_at ?? null,
  };
}

/** A new client invalidates the old refresh token, so saving one disconnects. */
export async function saveGoogleClient(clientId: string, clientSecret: string): Promise<void> {
  const existing = await account();
  const secret = clientSecret || existing?.client_secret || "";
  if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId)) {
    throw new Error("Client ID should end with .apps.googleusercontent.com");
  }
  if (!secret) throw new Error("Client secret is required");
  const sameClient = existing?.client_id === clientId && existing?.client_secret === secret;
  await pool.query(
    `INSERT INTO google_account (id, client_id, client_secret, updated_at)
     VALUES (1, $1, $2, now())
     ON CONFLICT (id) DO UPDATE SET client_id = EXCLUDED.client_id, client_secret = EXCLUDED.client_secret,
       refresh_token = CASE WHEN $3 THEN google_account.refresh_token END,
       email = CASE WHEN $3 THEN google_account.email END,
       connected_at = CASE WHEN $3 THEN google_account.connected_at END,
       updated_at = now()`,
    [clientId, secret, sameClient],
  );
  if (!sameClient) cachedToken = null;
}

export async function googleAuthUrl(redirectUri: string, state: string): Promise<string> {
  const row = await account();
  if (!row) throw new Error("Save the Google OAuth client ID and secret first");
  const params = new URLSearchParams({
    client_id: row.client_id,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

export async function finishGoogleAuth(code: string, redirectUri: string): Promise<string> {
  const row = await account();
  if (!row) throw new Error("Google OAuth client is not configured");
  const token = await tokenRequest({
    code,
    client_id: row.client_id,
    client_secret: row.client_secret,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });
  if (!token.refresh_token) {
    throw new Error("Google did not return a refresh token. Remove this app's access at myaccount.google.com/permissions and connect again.");
  }
  cachedToken = { value: token.access_token, expiresAt: Date.now() + (token.expires_in - 60) * 1000 };
  const about = (await google(`${DRIVE}/about?fields=user(emailAddress)`)) as { user?: { emailAddress?: string } };
  const email = about.user?.emailAddress ?? null;
  await pool.query(
    "UPDATE google_account SET refresh_token = $1, email = $2, connected_at = now(), updated_at = now() WHERE id = 1",
    [token.refresh_token, email],
  );
  return email ?? "";
}

export async function disconnectGoogle(): Promise<void> {
  const row = await account();
  cachedToken = null;
  if (row?.refresh_token) {
    await fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: row.refresh_token }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch((err) => console.error("Google token revoke failed:", err));
  }
  await pool.query(
    "UPDATE google_account SET refresh_token = NULL, email = NULL, connected_at = NULL, updated_at = now() WHERE id = 1",
  );
}

export async function googleConnected(): Promise<boolean> {
  return Boolean((await account())?.refresh_token);
}

let cachedToken: { value: string; expiresAt: number } | null = null;

async function tokenRequest(body: Record<string, string>): Promise<{
  access_token: string;
  expires_in: number;
  refresh_token?: string;
}> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Google token request failed: ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function accessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.value;
  const row = await account();
  if (!row?.refresh_token) throw new Error("Google is not connected. Connect it in /admin.");
  const token = await tokenRequest({
    client_id: row.client_id,
    client_secret: row.client_secret,
    refresh_token: row.refresh_token,
    grant_type: "refresh_token",
  });
  cachedToken = { value: token.access_token, expiresAt: Date.now() + (token.expires_in - 60) * 1000 };
  return token.access_token;
}

async function googleRaw(url: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(url, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${await accessToken()}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Google API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res;
}

async function google(url: string, init: RequestInit = {}): Promise<unknown> {
  const res = await googleRaw(url, init);
  return res.status === 204 ? null : res.json();
}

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

function describe(files: DriveFile[]): string {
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

/** Tool definitions in OpenAI chat/completions format. */
export const DRIVE_TOOLS = [
  {
    type: "function",
    function: {
      name: "drive_search",
      description: "Search the boss's Google Drive by keyword (matches file names and file contents). Returns names, types and ids.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "Keyword, e.g. a client name or 報價單" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "drive_recent_files",
      description: "List the most recently modified files in the boss's Google Drive. Use for general questions like 'what is in my Drive' or 'my latest files'.",
      parameters: {
        type: "object",
        properties: { limit: { type: "integer", description: "How many files, 1-30. Default 15." } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "drive_list_folder",
      description: "List every file in one Google Drive folder, given the folder name or id. Use \"root\" for the top level of My Drive.",
      parameters: {
        type: "object",
        properties: { folder: { type: "string", description: "Folder name or folder id" } },
        required: ["folder"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "drive_read_file",
      description: "Read the text of one Drive file by id: Google Docs, Sheets, Slides, PDF, Word (.docx) or Excel (.xlsx). Get the id from drive_search or drive_list_folder first.",
      parameters: {
        type: "object",
        properties: { file_id: { type: "string" } },
        required: ["file_id"],
      },
    },
  },
];

export async function runDriveTool(name: string, args: Record<string, unknown>): Promise<string> {
  const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");
  switch (name) {
    case "drive_search": return searchDrive(text("query"));
    case "drive_recent_files": {
      const n = Number(args.limit);
      return describe(await recentDriveFiles(Number.isInteger(n) && n >= 1 && n <= 30 ? n : 15));
    }
    case "drive_list_folder": return listDriveFolder(text("folder"));
    case "drive_read_file": return readDriveFile(text("file_id"));
    default: return `Unknown tool ${name}`;
  }
}
