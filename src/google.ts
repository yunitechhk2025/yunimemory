// The boss's Google account: OAuth connection from /admin, plus the Drive,
// Calendar and Gmail tools the agent can call. Those Gmail tools are drafts
// only and store no contact addresses. The one send is
// sendLinkedPhoneLogoutMail, always to yunitechhk@gmail.com, and it is not a
// tool. New Google Docs are uploaded through Drive and converted in place.
// PDF, Word and Excel files are read by letting Drive convert a temporary
// copy, then deleting it.
import { randomBytes } from "node:crypto";
import { pool } from "./db.ts";
import { hkDayRange } from "./hk-time.ts";

const SCOPES = [
  "https://www.googleapis.com/auth/drive.readonly",
  // Only covers files this app creates: the temporary converted copies it deletes again.
  "https://www.googleapis.com/auth/drive.file",
  "https://www.googleapis.com/auth/spreadsheets.readonly",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/gmail.readonly",
  // Google bundles "send" into the drafts scope. Agent tools still never send.
  // sendLinkedPhoneLogoutMail is the only send, and the recipient is fixed.
  "https://www.googleapis.com/auth/gmail.compose",
];
const DRIVE = "https://www.googleapis.com/drive/v3";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const CALENDAR = "https://www.googleapis.com/calendar/v3/calendars/primary";
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const HK = "Asia/Hong_Kong";
const TIMEOUT_MS = 30_000;
const CALENDAR_DESCRIPTION_LIMIT = 2_500;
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

function googleErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/insufficient authentication scopes|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(message)) {
    return "This Google permission is not granted yet. In /admin click Connect Google again and allow Calendar and Gmail.";
  }
  if (/has not been used in project|it is disabled|accessNotConfigured/i.test(message)) {
    return "That Google API is not enabled. In Google Cloud enable the Google Calendar API and the Gmail API, then try again.";
  }
  return message;
}

function hkTime(iso: string | undefined, date: string | undefined): string {
  if (date) return `${date} all day`;
  if (!iso) return "";
  return new Intl.DateTimeFormat("en-HK", {
    timeZone: HK, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(iso));
}

interface CalWhen { dateTime?: string; date?: string; timeZone?: string }
interface CalEvent {
  id: string;
  summary?: string;
  location?: string;
  description?: string;
  status?: string;
  htmlLink?: string;
  start?: CalWhen;
  end?: CalWhen;
  attendees?: { email?: string }[];
}

function eventBound(value: string): CalWhen {
  const v = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return { date: v };
  const parsed = new Date(v);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`"${value}" is not a time. Use 2026-12-08T15:00:00+08:00, or 2026-12-08 for an all-day event.`);
  }
  return { dateTime: parsed.toISOString(), timeZone: HK };
}

function describeEvent(event: CalEvent, includeId = true): string {
  const when = `${hkTime(event.start?.dateTime, event.start?.date)} – ${hkTime(event.end?.dateTime, event.end?.date)}`;
  const where = event.location ? ` @ ${event.location}` : "";
  const guests = event.attendees?.length ? ` · ${event.attendees.length} guests` : "";
  const id = includeId ? ` id=${event.id}` : "";
  return `${when} ${event.summary || "(no title)"}${where}${guests}${id}`;
}

/** Upcoming week, used by the admin connection test. */
export async function upcomingEvents(query = ""): Promise<string> {
  return listEvents({ query, include_event_ids: true }, true);
}

async function listEvents(args: Record<string, unknown>, adminTest = false): Promise<string> {
  const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string).trim() : "");
  const query = text("query");
  const start = text("time_min");
  const end = text("time_max");
  const now = new Date();
  const inOneWeek = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  const min = start ? eventBound(start) : { dateTime: now.toISOString() };
  const max = end ? eventBound(end) : { dateTime: inOneWeek.toISOString() };
  const includeIds = args.include_event_ids === true;
  const includeDetails = args.include_details === true;
  const fields = ["summary", "location", "start(date,dateTime)", "end(date,dateTime)"];
  if (includeIds) fields.push("id");
  if (includeDetails || adminTest) fields.push("attendees(responseStatus)");
  if (includeDetails) fields.push("description");
  const params = new URLSearchParams({
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: "15",
    timeMin: min.dateTime ?? `${min.date}T00:00:00+08:00`,
    timeMax: max.dateTime ?? `${max.date}T00:00:00+08:00`,
    fields: `nextPageToken,items(${fields.join(",")})`,
  });
  if (query) params.set("q", query);
  const result = (await google(`${CALENDAR}/events?${params}`)) as { items?: CalEvent[]; nextPageToken?: string };
  const lines = (result.items ?? []).map((event) => {
    const summary = describeEvent(event, includeIds);
    if (!includeDetails) return summary;
    const description = event.description?.replace(/\s+/g, " ").trim();
    if (!description) return summary;
    const truncated = description.length > CALENDAR_DESCRIPTION_LIMIT ? "… (description shortened)" : "";
    return `${summary}\nDescription: ${description.slice(0, CALENDAR_DESCRIPTION_LIMIT)}${truncated}`;
  });
  if (result.nextPageToken && !adminTest) lines.push("More events matched. Use a narrower date range or keyword to retrieve them.");
  if (lines.length) return lines.join("\n");
  if (start || end) return "No events in that range.";
  return query ? `No events matching "${query}" in the next 7 days.` : "No events in the next 7 days.";
}

function eventId(value: unknown): string {
  const id = typeof value === "string" ? value.trim() : "";
  if (!/^[\w-]{5,1024}$/.test(id)) throw new Error("Invalid event id. List the calendar first and use the id shown.");
  return id;
}

async function createEvent(args: Record<string, unknown>): Promise<string> {
  const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string).trim() : "");
  const summary = text("summary");
  if (!summary || !text("start") || !text("end")) return "Need a title, a start and an end.";
  const start = eventBound(text("start"));
  const end = eventBound(text("end"));
  if (start.date && end.date && end.date <= start.date) {
    const next = new Date(`${start.date}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    end.date = next.toISOString().slice(0, 10);
  }
  const body: Record<string, unknown> = { summary, start, end };
  if (text("location")) body.location = text("location");
  if (text("description")) body.description = text("description").slice(0, 8000);
  const created = (await google(`${CALENDAR}/events?sendUpdates=none`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })) as CalEvent;
  return `Created: ${describeEvent(created)}\n${created.htmlLink ?? ""}`.trim();
}

async function updateEvent(args: Record<string, unknown>): Promise<string> {
  const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string).trim() : "");
  const id = eventId(args.event_id);
  const existing = (await google(`${CALENDAR}/events/${id}`)) as CalEvent;
  const patch: Record<string, unknown> = {};
  if (text("summary")) patch.summary = text("summary");
  if (text("start")) patch.start = eventBound(text("start"));
  if (text("end")) patch.end = eventBound(text("end"));
  if (text("location")) patch.location = text("location");
  if (text("description")) patch.description = text("description").slice(0, 8000);
  if (Object.keys(patch).length === 0) return "Nothing to change. Give a new time, place or title.";
  const notify = existing.attendees?.length ? "all" : "none";
  const updated = (await google(`${CALENDAR}/events/${id}?sendUpdates=${notify}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  })) as CalEvent;
  return `Updated: ${describeEvent(updated)}`;
}

async function cancelEvent(args: Record<string, unknown>): Promise<string> {
  const id = eventId(args.event_id);
  const existing = (await google(`${CALENDAR}/events/${id}`)) as CalEvent;
  const notify = existing.attendees?.length ? "all" : "none";
  await google(`${CALENDAR}/events/${id}?sendUpdates=${notify}`, { method: "DELETE" });
  const told = notify === "all" ? " Guests were notified." : "";
  return `Cancelled: ${describeEvent(existing)}.${told}`;
}

interface GmailHeader { name: string; value: string }
interface GmailPart {
  mimeType?: string;
  headers?: GmailHeader[];
  body?: { data?: string };
  parts?: GmailPart[];
}
interface GmailMessage {
  id: string;
  threadId: string;
  snippet?: string;
  payload?: GmailPart;
}

function gmailHeader(part: GmailPart | undefined, name: string): string {
  return part?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
}

function decodeB64(data: string): string {
  return Buffer.from(data, "base64url").toString("utf8");
}

function plainText(part: GmailPart | undefined): string {
  if (!part) return "";
  if (part.mimeType === "text/plain" && part.body?.data) return decodeB64(part.body.data);
  const nested = (part.parts ?? []).map(plainText).filter(Boolean).join("\n");
  if (nested) return nested;
  if (part.mimeType === "text/html" && part.body?.data) {
    return decodeB64(part.body.data)
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/[ \t]{2,}/g, " ")
      .trim();
  }
  return "";
}

function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function encodedHeader(value: string): string {
  const clean = oneLine(value);
  return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

function gmailId(value: unknown, label: string): string {
  const id = typeof value === "string" ? value.trim() : "";
  if (!/^[A-Za-z0-9_-]{8,}$/.test(id)) throw new Error(`Invalid ${label}. Search or list first and use the id shown.`);
  return id;
}

async function gmailMessage(id: string, full: boolean): Promise<GmailMessage> {
  const headers = ["Subject", "From", "Date", "Message-ID", "References"].map((h) => `metadataHeaders=${encodeURIComponent(h)}`).join("&");
  const query = full ? "format=full" : `format=metadata&${headers}`;
  return (await google(`${GMAIL}/messages/${id}?${query}`)) as GmailMessage;
}

function messageSummary(message: GmailMessage): string {
  const subject = oneLine(gmailHeader(message.payload, "Subject")) || "(no subject)";
  const from = oneLine(gmailHeader(message.payload, "From"));
  const date = oneLine(gmailHeader(message.payload, "Date"));
  return `${subject}\nFrom: ${from}\nDate: ${date}\nmessage_id=${message.id}`;
}

async function searchGmail(query: string): Promise<string> {
  const q = query.trim();
  if (!q) return "Empty search.";
  const list = (await google(`${GMAIL}/messages?${new URLSearchParams({ q, maxResults: "8" })}`)) as { messages?: { id: string }[] };
  const ids = list.messages ?? [];
  if (ids.length === 0) return `No mail matching "${q}".`;
  const messages = await Promise.all(ids.map((m) => gmailMessage(m.id, false)));
  return messages.map(messageSummary).join("\n\n");
}

async function readGmail(id: string): Promise<string> {
  const message = await gmailMessage(gmailId(id, "message id"), true);
  const text = plainText(message.payload).trim().slice(0, 20_000);
  return `${messageSummary(message)}\n\n${text || "(no readable text)"}`;
}

async function draftSummaries(): Promise<{ id: string; subject: string }[]> {
  const list = (await google(`${GMAIL}/drafts?maxResults=15`)) as { drafts?: { id: string; message: { id: string } }[] };
  const drafts = list.drafts ?? [];
  return Promise.all(drafts.map(async (draft) => {
    const message = await gmailMessage(draft.message.id, false);
    return { id: draft.id, subject: oneLine(gmailHeader(message.payload, "Subject")) || "(no subject)" };
  }));
}

function rawMessage(input: { subject: string; body: string; threadHeaders?: [string, string][] }): string {
  const body64 = Buffer.from(input.body.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  const headers = [
    ["Subject", encodedHeader(input.subject || "(no subject)")],
    ["MIME-Version", "1.0"],
    ["Content-Type", "text/plain; charset=utf-8"],
    ["Content-Transfer-Encoding", "base64"],
    ...(input.threadHeaders ?? []),
  ];
  const mime = `${headers.map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n${body64}`;
  return Buffer.from(mime, "utf8").toString("base64url");
}

async function createDraft(args: Record<string, unknown>): Promise<string> {
  const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string).trim() : "");
  const body = text("body").slice(0, 20_000);
  if (!text("subject") && !body) return "A draft needs a subject or some text.";
  let subject = oneLine(text("subject"));
  let threadId = "";
  const threadHeaders: [string, string][] = [];
  if (text("reply_to_message_id")) {
    const original = await gmailMessage(gmailId(text("reply_to_message_id"), "message id"), false);
    threadId = original.threadId;
    const messageId = oneLine(gmailHeader(original.payload, "Message-ID"));
    const references = oneLine([gmailHeader(original.payload, "References"), messageId].filter(Boolean).join(" "));
    if (messageId) threadHeaders.push(["In-Reply-To", messageId], ["References", references]);
    if (!subject) subject = oneLine(gmailHeader(original.payload, "Subject"));
    if (subject && !/^re:/i.test(subject)) subject = `Re: ${subject}`;
  }
  const created = (await google(`${GMAIL}/drafts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: { raw: rawMessage({ subject, body, threadHeaders }), ...(threadId ? { threadId } : {}) } }),
  })) as { id: string };
  return `Draft saved (no recipient, not sent). The boss fills in the recipient in Gmail and clicks Send. draft_id=${created.id} subject=${subject || "(no subject)"}`;
}

async function updateDraft(args: Record<string, unknown>): Promise<string> {
  const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string).trim() : "");
  const id = gmailId(args.draft_id, "draft id");
  if (!text("subject") && !text("body")) return "Nothing to change. Give a new subject or new text.";
  const existing = (await google(`${GMAIL}/drafts/${id}?format=full`)) as { message: GmailMessage };
  const message = existing.message;
  const subject = oneLine(text("subject")) || oneLine(gmailHeader(message.payload, "Subject"));
  const body = text("body") ? text("body").slice(0, 20_000) : plainText(message.payload);
  const threadHeaders: [string, string][] = [];
  const inReply = oneLine(gmailHeader(message.payload, "In-Reply-To"));
  const references = oneLine(gmailHeader(message.payload, "References"));
  if (inReply) threadHeaders.push(["In-Reply-To", inReply]);
  if (references) threadHeaders.push(["References", references]);
  await google(`${GMAIL}/drafts/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id,
      message: { raw: rawMessage({ subject, body, threadHeaders }), threadId: message.threadId },
    }),
  });
  return `Draft updated (still not sent). draft_id=${id} subject=${subject || "(no subject)"}`;
}

async function deleteDraft(args: Record<string, unknown>): Promise<string> {
  const id = gmailId(args.draft_id, "draft id");
  await google(`${GMAIL}/drafts/${id}`, { method: "DELETE" });
  return `Draft ${id} deleted.`;
}

const LOGOUT_ALERT_TO = "yunitechhk@gmail.com";

function mailLabel(label: string): string {
  const clean = label.replace(/[\r\n]+/g, " ").trim().slice(0, 80);
  return clean || "Linked phone";
}

function logoutAlertBody(label: string, attached: boolean): string {
  const who = mailLabel(label);
  if (attached) {
    return `${who} logged out.\n\nScan the attached QR from WhatsApp Business → Settings → Linked devices.`;
  }
  return `${who} logged out.\n\nThe QR is on /admin → Linked device. Scan it from WhatsApp Business → Settings → Linked devices.`;
}

function b64Lines(data: Buffer): string {
  return data.toString("base64").replace(/.{76}/g, "$&\r\n");
}

/** RFC 822 for the logout alert. To is the fixed inbox; the label is only in the body. */
function logoutAlertMime(label: string, png: Buffer | null): string {
  const subject = encodedHeader("WhatsApp linked phone logged out");
  const text = b64Lines(Buffer.from(logoutAlertBody(label, Boolean(png)).replace(/\n/g, "\r\n"), "utf8"));
  const headers = [`To: ${LOGOUT_ALERT_TO}`, `Subject: ${subject}`, "MIME-Version: 1.0"];
  if (!png) {
    return Buffer.from(
      [
        ...headers,
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
        "",
        text,
      ].join("\r\n"),
      "utf8",
    ).toString("base64url");
  }
  const boundary = `yunimemory${randomBytes(12).toString("hex")}`;
  return Buffer.from(
    [
      ...headers,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      text,
      `--${boundary}`,
      "Content-Type: image/png",
      "Content-Transfer-Encoding: base64",
      'Content-Disposition: attachment; filename="whatsapp-qr.png"',
      "",
      b64Lines(png),
      `--${boundary}--`,
      "",
    ].join("\r\n"),
    "utf8",
  ).toString("base64url");
}

/**
 * One email when a linked WhatsApp phone logs out. The recipient is always
 * yunitechhk@gmail.com. Not an agent tool and not an admin button.
 * qrPng is that phone's new QR, or null when it was not ready.
 */
export async function sendLinkedPhoneLogoutMail(phoneLabel: string, qrPng: Buffer | null): Promise<void> {
  const png = qrPng && qrPng.length > 0 && qrPng.length <= 500_000 ? qrPng : null;
  const raw = logoutAlertMime(phoneLabel, png);
  try {
    await google(`${GMAIL}/messages/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ raw }),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Logout mail failed";
    throw new Error(message.replace(/[A-Za-z0-9+/=_-]{40,}/g, "[redacted]").slice(0, 300));
  }
}

async function guarded(work: () => Promise<string>): Promise<string> {
  try {
    return await work();
  } catch (err) {
    throw new Error(googleErrorMessage(err));
  }
}

/** Drive, Calendar and Gmail drafts, so /admin can show which permissions are missing. */
export async function googleAccessCheck(): Promise<{ name: string; ok: boolean; detail: string }[]> {
  const check = async (name: string, work: () => Promise<string>) => {
    try {
      return { name, ok: true, detail: await work() };
    } catch (err) {
      return { name, ok: false, detail: googleErrorMessage(err).slice(0, 300) };
    }
  };
  return Promise.all([
    check("Drive", async () => {
      const files = await recentDriveFiles(3);
      return files.length ? files.map((f) => f.name).join(", ") : "Drive is empty";
    }),
    check("Calendar", () => upcomingEvents()),
    check("Gmail", async () => {
      const drafts = await draftSummaries();
      return drafts.length ? `${drafts.length} drafts` : "No drafts";
    }),
  ]);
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

export interface DatedEvent {
  summary: string;
  location: string;
  allDay: boolean;
  startMs: number | null;
  endMs: number | null;
  when: string;
}

/** Events on one Hong Kong calendar date. Attendees are not requested, so no addresses are read. */
export async function eventsOnHongKongDate(isoDate: string): Promise<DatedEvent[]> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return [];
  const { timeMin, timeMax } = hkDayRange(isoDate);
  const params = new URLSearchParams({
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: "40",
    timeMin,
    timeMax,
    timeZone: HK,
    fields: "items(id,summary,location,status,start,end)",
  });
  const result = (await google(`${CALENDAR}/events?${params}`)) as { items?: CalEvent[] };
  return (result.items ?? []).filter((event) => event.status !== "cancelled").map(datedEvent);
}

function hkClock(ms: number): string {
  return new Intl.DateTimeFormat("en-HK", {
    timeZone: HK, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(ms));
}

function datedEvent(event: CalEvent): DatedEvent {
  const summary = (event.summary || "(無標題)").replace(/\s+/g, " ").trim();
  const location = (event.location || "").replace(/[\r\n]+/g, " ").trim();
  if (event.start?.date && !event.start.dateTime) {
    return { summary, location, allDay: true, startMs: null, endMs: null, when: "全日" };
  }
  const startMs = event.start?.dateTime ? new Date(event.start.dateTime).getTime() : NaN;
  const endMs = event.end?.dateTime ? new Date(event.end.dateTime).getTime() : NaN;
  const timed = !Number.isNaN(startMs) && !Number.isNaN(endMs);
  return {
    summary,
    location,
    allDay: false,
    startMs: Number.isNaN(startMs) ? null : startMs,
    endMs: Number.isNaN(endMs) ? null : endMs,
    when: timed ? `${hkClock(startMs)}–${hkClock(endMs)}` : "時間未明",
  };
}

export interface BriefMailLine {
  subject: string;
  sender: string;
  date: string;
}

/** Unread mail from the last two days. Subject, display name and date only — the address is dropped. */
export async function unreadMailForBrief(): Promise<{ items: BriefMailLine[]; more: boolean }> {
  const params = new URLSearchParams({ q: "is:unread newer_than:2d", maxResults: "8" });
  const list = (await google(`${GMAIL}/messages?${params}`)) as {
    messages?: { id: string }[];
    resultSizeEstimate?: number;
  };
  const ids = list.messages ?? [];
  const messages = await Promise.all(ids.map((item) => gmailMessage(item.id, false)));
  return {
    items: messages.map((message) => ({
      subject: mailField(gmailHeader(message.payload, "Subject"), "(無主題)"),
      sender: mailField(gmailHeader(message.payload, "From"), "未具名"),
      date: mailDate(gmailHeader(message.payload, "Date")),
    })),
    more: (list.resultSizeEstimate ?? ids.length) > ids.length,
  };
}

function mailField(value: string, fallback: string): string {
  const clean = value
    .replace(/<[^>]*>/g, " ")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, " ")
    .replace(/@/g, " ")
    .replace(/["']/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return clean || fallback;
}

function mailDate(raw: string): string {
  const parsed = new Date(raw);
  if (!raw.trim() || Number.isNaN(parsed.getTime())) return mailField(raw, "日期未明");
  return new Intl.DateTimeFormat("zh-HK", {
    timeZone: HK, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(parsed);
}

/** Tool definitions in OpenAI chat/completions format. */
export const GOOGLE_TOOLS = [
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
  {
    type: "function",
    function: {
      name: "calendar_list_events",
      description: "List Google Calendar titles, times (Hong Kong) and locations. Defaults to the next 7 days.",
      parameters: {
        type: "object",
        properties: {
          time_min: { type: "string", description: "Range start, ISO 8601 with +08:00, or YYYY-MM-DD. Optional." },
          time_max: { type: "string", description: "Range end, same format. Optional." },
          query: { type: "string", description: "Optional keyword, e.g. a client or meeting name." },
          include_event_ids: { type: "boolean", description: "Set true when finding an event to update or cancel." },
          include_details: { type: "boolean", description: "Set true when asked for descriptions or guest counts. Use a narrow date range or keyword." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "calendar_create_event",
      description: "Add an event to the boss's primary calendar. Does not invite anyone and sends no email. Times are Hong Kong time.",
      parameters: {
        type: "object",
        properties: {
          summary: { type: "string", description: "Event title" },
          start: { type: "string", description: "ISO 8601 with +08:00, e.g. 2026-12-08T15:00:00+08:00. YYYY-MM-DD makes it all-day." },
          end: { type: "string", description: "Same format. For a one-day all-day event, end is the next date." },
          location: { type: "string" },
          description: { type: "string" },
        },
        required: ["summary", "start", "end"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "calendar_update_event",
      description: "Change the title, time or place of one event. Get event_id from calendar_list_events with include_event_ids=true. If the event has guests, they are notified of the change.",
      parameters: {
        type: "object",
        properties: {
          event_id: { type: "string" },
          summary: { type: "string" },
          start: { type: "string" },
          end: { type: "string" },
          location: { type: "string" },
          description: { type: "string" },
        },
        required: ["event_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "calendar_cancel_event",
      description: "Cancel one calendar event by id from calendar_list_events with include_event_ids=true. If it has guests, they are notified. If several events could match, ask the boss before cancelling.",
      parameters: {
        type: "object",
        properties: { event_id: { type: "string" } },
        required: ["event_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gmail_search",
      description: "Search the boss's Gmail. Uses Gmail search syntax, e.g. \"報價 newer_than:14d\". Returns subject, sender, date and message_id. Does not save any address.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gmail_read",
      description: "Read one email in full by message_id from gmail_search.",
      parameters: {
        type: "object",
        properties: { message_id: { type: "string" } },
        required: ["message_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gmail_list_drafts",
      description: "List the boss's Gmail drafts with their draft ids. Nothing is sent.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "gmail_read_draft",
      description: "Read one Gmail draft by draft_id.",
      parameters: {
        type: "object",
        properties: { draft_id: { type: "string" } },
        required: ["draft_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gmail_create_draft",
      description: "Save a Gmail draft with no recipient and do not send it. The boss adds the recipient in Gmail and clicks Send. Pass reply_to_message_id so the draft stays on that email thread.",
      parameters: {
        type: "object",
        properties: {
          subject: { type: "string" },
          body: { type: "string" },
          reply_to_message_id: { type: "string", description: "Optional. message_id of the email being replied to." },
        },
        required: ["body"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gmail_update_draft",
      description: "Replace the subject or text of an existing draft. Still not sent, and the recipient stays empty.",
      parameters: {
        type: "object",
        properties: {
          draft_id: { type: "string" },
          subject: { type: "string" },
          body: { type: "string" },
        },
        required: ["draft_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gmail_delete_draft",
      description: "Delete one Gmail draft by draft_id. Does not delete the original email.",
      parameters: {
        type: "object",
        properties: { draft_id: { type: "string" } },
        required: ["draft_id"],
      },
    },
  },
];

export async function runGoogleTool(name: string, args: Record<string, unknown>): Promise<string> {
  const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");
  return guarded(async () => {
    switch (name) {
      case "drive_search": return searchDrive(text("query"));
      case "drive_recent_files": {
        const n = Number(args.limit);
        return describe(await recentDriveFiles(Number.isInteger(n) && n >= 1 && n <= 30 ? n : 15));
      }
      case "drive_list_folder": return listDriveFolder(text("folder"));
      case "drive_read_file": return readDriveFile(text("file_id"));
      case "calendar_list_events": return listEvents(args);
      case "calendar_create_event": return createEvent(args);
      case "calendar_update_event": return updateEvent(args);
      case "calendar_cancel_event": return cancelEvent(args);
      case "gmail_search": return searchGmail(text("query"));
      case "gmail_read": return readGmail(text("message_id"));
      case "gmail_list_drafts": {
        const drafts = await draftSummaries();
        if (drafts.length === 0) return "No drafts.";
        return drafts.map((d) => `${d.subject} draft_id=${d.id}`).join("\n");
      }
      case "gmail_read_draft": {
        const id = gmailId(args.draft_id, "draft id");
        const draft = (await google(`${GMAIL}/drafts/${id}?format=full`)) as { message: GmailMessage };
        const textBody = plainText(draft.message.payload).trim().slice(0, 20_000);
        return `${messageSummary(draft.message)}\ndraft_id=${id}\n\n${textBody || "(empty draft)"}`;
      }
      case "gmail_create_draft": return createDraft(args);
      case "gmail_update_draft": return updateDraft(args);
      case "gmail_delete_draft": return deleteDraft(args);
      default: return `Unknown tool ${name}`;
    }
  });
}
