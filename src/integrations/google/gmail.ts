import { randomBytes } from "node:crypto";
import { google } from "./client.ts";

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const HK = "Asia/Hong_Kong";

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

export async function searchGmail(query: string): Promise<string> {
  const q = query.trim();
  if (!q) return "Empty search.";
  const list = (await google(`${GMAIL}/messages?${new URLSearchParams({ q, maxResults: "8" })}`)) as { messages?: { id: string }[] };
  const ids = list.messages ?? [];
  if (ids.length === 0) return `No mail matching "${q}".`;
  const messages = await Promise.all(ids.map((m) => gmailMessage(m.id, false)));
  return messages.map(messageSummary).join("\n\n");
}

export async function readGmail(id: string): Promise<string> {
  const message = await gmailMessage(gmailId(id, "message id"), true);
  const text = plainText(message.payload).trim().slice(0, 20_000);
  return `${messageSummary(message)}\n\n${text || "(no readable text)"}`;
}

export async function draftSummaries(): Promise<{ id: string; subject: string }[]> {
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

export async function createDraft(args: Record<string, unknown>): Promise<string> {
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
  if (!created?.id) throw new Error("Missing created draft ID");
  return `Draft saved (no recipient, not sent). The boss fills in the recipient in Gmail and clicks Send. draft_id=${created.id} subject=${subject || "(no subject)"}`;
}

export async function updateDraft(args: Record<string, unknown>): Promise<string> {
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
  const updated = await google(`${GMAIL}/drafts/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id,
      message: { raw: rawMessage({ subject, body, threadHeaders }), threadId: message.threadId },
    }),
  }) as { id?: string };
  if (updated?.id !== id) throw new Error("Unexpected updated draft ID");
  return `Draft updated (still not sent). draft_id=${id} subject=${subject || "(no subject)"}`;
}

export async function deleteDraft(args: Record<string, unknown>): Promise<string> {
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

export async function readDraft(args: Record<string, unknown>): Promise<string> {
  const id = gmailId(args.draft_id, "draft id");
  const draft = (await google(`${GMAIL}/drafts/${id}?format=full`)) as { message: GmailMessage };
  const textBody = plainText(draft.message.payload).trim().slice(0, 20_000);
  return `${messageSummary(draft.message)}\ndraft_id=${id}\n\n${textBody || "(empty draft)"}`;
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
