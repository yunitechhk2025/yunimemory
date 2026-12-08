// Read-only WhatsApp companions. Several phones can be linked at once.
// Each one has its own Baileys socket, QR, and auth directory on the
// linked_auth volume. The original single-phone files stay in the auth
// root and load as the "legacy" phone, so a phone that is already open
// does not scan again. A new phone is phones/<id>/ and never shares those
// files.
//
// Every socket is sealed: it cannot send, reply, react, or mark chats read.
// Nothing here calls the Cloud API agent (+852 5361 5061) or replies.
// When a phone's creds are deleted, one email goes to the fixed logout inbox.
// Boss numbers can read the stored history. Customers are never offered that.
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  extractMessageContent,
  getContentType,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  proto,
  useMultiFileAuthState,
  WAMessageStubType,
} from "@whiskeysockets/baileys";
import type { Contact, WAMessage, WAMessageContent, WASocket } from "@whiskeysockets/baileys";
import { toDataURL } from "qrcode";
import { config } from "./config.ts";
import { pool } from "./db.ts";
import { sendLinkedPhoneLogoutMail } from "./google.ts";
import { transcribeAudio, transcriptionEnabled } from "./transcribe.ts";

type Phase = "connecting" | "qr" | "open" | "close";

/** Practical cap so a bug cannot open unlimited WhatsApp sockets. */
export const MAX_LINKED_PHONES = 5;

/** Auth files that predate multi-phone live in the auth root under this id. */
const LEGACY_SESSION_ID = "legacy";

const SESSION_ID = /^[a-z0-9][a-z0-9-]{0,40}$/;

interface Session {
  id: string;
  generation: number;
  closeHandled: boolean;
  removed: boolean;
  live?: WASocket;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  retryDelay: number;
  phase: Phase;
  qrDataUrl: string | null;
  phone: string | null;
  meJid: string | null;
  lastError: string | null;
  /** Live messages. Drained on their own so a history backlog cannot hold them. */
  liveQueue: WAMessage[];
  /** History sync and offline catch-up. Inserted as it arrives, without blocking a live message. */
  backlogQueue: WAMessage[];
  ingestingLive: boolean;
  ingestingBacklog: boolean;
  flushTimer?: ReturnType<typeof setInterval>;
}

const sessions = new Map<string, Session>();

const SKIP_TYPES = new Set([
  "protocolMessage",
  "senderKeyDistributionMessage",
  "reactionMessage",
  "encReactionMessage",
  "pollUpdateMessage",
  "keepInChatMessage",
  "secretEncryptedMessage",
]);

// Public methods that would send a message, receipt, reaction, or presence.
// The library's own connection code closes over its originals; these
// replacements make the socket we hold incapable of those calls.
const BLOCKED_METHODS = [
  "sendMessage",
  "readMessages",
  "sendPresenceUpdate",
  "presenceSubscribe",
  "chatModify",
  "relayMessage",
  "groupCreate",
  "groupLeave",
  "groupUpdateSubject",
  "groupUpdateDescription",
  "groupSettingUpdate",
  "groupParticipantsUpdate",
  "groupToggleEphemeral",
  "groupRevokeInvite",
  "groupAcceptInvite",
  "updateProfilePicture",
  "removeProfilePicture",
  "updateProfileStatus",
  "updateProfileName",
  "updateBlockStatus",
  "newsletterCreate",
  "newsletterUpdate",
  "newsletterFollow",
  "newsletterUnfollow",
  "newsletterReactMessage",
  "newsletterDelete",
  "rejectCall",
] as const;

interface QuietLogger {
  level: string;
  child(obj: Record<string, unknown>): QuietLogger;
  trace(obj: unknown, msg?: string): void;
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

function sessionLogger(id: string): QuietLogger {
  const logger: QuietLogger = {
    level: "silent",
    child() {
      return logger;
    },
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error(obj, msg) {
      console.error(`linked device ${id}: ${safeError(msg ?? obj)}`);
    },
  };
  return logger;
}

/** Temp-file downloads started in the receive handler, keyed by session and message id. */
const pendingDownloads = new Map<string, Promise<string>>();
const MEDIA_PARALLEL = 4;
let mediaActive = 0;
const mediaWaiters: Array<() => void> = [];
const transcriptQueue: Array<() => Promise<void>> = [];
let transcribing = false;

let bootPromise: Promise<void> | undefined;

function createSession(id: string): Session {
  return {
    id,
    generation: 0,
    closeHandled: false,
    removed: false,
    retryDelay: 2000,
    phase: "connecting",
    qrDataUrl: null,
    phone: null,
    meJid: null,
    lastError: null,
    liveQueue: [],
    backlogQueue: [],
    ingestingLive: false,
    ingestingBacklog: false,
  };
}

function safeError(err: unknown): string {
  const text = err instanceof Error ? err.message : typeof err === "string" ? err : "Linked device error";
  return text.replace(/https?:\/\/\S+/gi, "[url]").replace(/\s+/g, " ").slice(0, 200);
}

function logLinked(id: string, err: unknown): void {
  console.error(`linked device ${id}: ${safeError(err)}`);
}

function disconnectCode(err: unknown): number | undefined {
  if (!err || typeof err !== "object" || !("output" in err)) return undefined;
  const code = (err as { output?: { statusCode?: number } }).output?.statusCode;
  return typeof code === "number" ? code : undefined;
}

function phoneFromJid(jid: string | undefined | null): string | null {
  if (!jid?.endsWith("@s.whatsapp.net")) return null;
  const user = jid.split("@")[0]?.split(":")[0] ?? "";
  return /^[0-9]{6,20}$/.test(user) ? user : null;
}

function phoneOf(me: { id?: string | null; phoneNumber?: string | null } | undefined | null): string | null {
  if (!me) return null;
  return phoneFromJid(me.id) ?? phoneFromJid(me.phoneNumber);
}

function linkedPhoneLabel(phone: string | null | undefined, sessionId: string): string {
  if (phone && /^[0-9]{6,20}$/.test(phone)) return `+${phone}`;
  return sessionId === LEGACY_SESSION_ID ? "Linked phone" : "New phone";
}

function ignoredJid(jid: string | null | undefined): boolean {
  if (!jid) return true;
  return Boolean(isJidBroadcast(jid) || isJidNewsletter(jid));
}

function unixSeconds(value: { toNumber?: () => number } | number | null | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value && typeof value === "object" && typeof value.toNumber === "function") {
    const n = value.toNumber();
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function sentAt(msg: WAMessage): Date {
  const seconds = unixSeconds(msg.messageTimestamp as { toNumber?: () => number } | number | null | undefined);
  return seconds > 0 ? new Date(seconds * 1000) : new Date();
}

function clean(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.replace(/\u0000/g, "").trim();
  return trimmed || null;
}

function textOf(content: WAMessageContent | null | undefined): string | null {
  if (!content) return null;
  return clean(
    content.conversation ||
      content.extendedTextMessage?.text ||
      content.imageMessage?.caption ||
      content.videoMessage?.caption ||
      content.documentMessage?.caption ||
      content.audioMessage?.caption ||
      content.buttonsResponseMessage?.selectedDisplayText ||
      content.listResponseMessage?.title ||
      content.templateButtonReplyMessage?.selectedDisplayText,
  );
}

const CALL_RAW_TYPE = new Map<number, string>([
  [WAMessageStubType.CALL_MISSED_VOICE, "call_missed_voice"],
  [WAMessageStubType.CALL_MISSED_VIDEO, "call_missed_video"],
  [WAMessageStubType.CALL_MISSED_GROUP_VOICE, "call_missed_group_voice"],
  [WAMessageStubType.CALL_MISSED_GROUP_VIDEO, "call_missed_group_video"],
]);

function rawTypeOf(contentType: string | undefined, stub: number | null | undefined): string {
  if (contentType) return contentType.replace(/Message$/, "") || contentType;
  if (stub) return CALL_RAW_TYPE.get(stub) ?? "stub";
  return "unknown";
}

interface SavedMedia {
  kind: "voice" | "pdf";
  mime: string;
  ext: string;
}

function baseMime(mime: string | null | undefined): string {
  return (mime ?? "").split(";")[0].trim().toLowerCase();
}

function audioExt(mime: string | null | undefined): string {
  switch (baseMime(mime)) {
    case "audio/ogg":
    case "audio/opus":
      return "ogg";
    case "audio/mpeg":
    case "audio/mp3":
      return "mp3";
    case "audio/mp4":
    case "audio/m4a":
    case "audio/x-m4a":
    case "audio/aac":
      return "m4a";
    case "audio/amr":
      return "amr";
    case "audio/webm":
      return "webm";
    case "audio/wav":
    case "audio/x-wav":
    case "audio/wave":
      return "wav";
    default:
      return "ogg";
  }
}

function mediaToSave(content: WAMessageContent | null | undefined): SavedMedia | null {
  const audio = content?.audioMessage;
  if (audio) {
    // Every audio message, including history. WhatsApp voice notes are ogg/opus.
    const mime = audio.mimetype || "audio/ogg";
    return { kind: "voice", mime, ext: audioExt(mime) };
  }
  const doc = content?.documentMessage;
  if (doc) {
    const mime = baseMime(doc.mimetype);
    const name = (doc.fileName ?? "").toLowerCase();
    if (mime === "application/pdf" || name.endsWith(".pdf")) {
      return { kind: "pdf", mime: doc.mimetype || "application/pdf", ext: "pdf" };
    }
  }
  return null;
}

function safeFilePart(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 120);
  return cleaned || "file";
}

function assertSessionId(id: string): void {
  if (!SESSION_ID.test(id)) throw new Error("Invalid linked phone");
}

/** Legacy auth is the directory itself. Every other phone is phones/<id>/. */
function sessionAuthDir(id: string): string {
  assertSessionId(id);
  if (id === LEGACY_SESSION_ID) return config.linkedAuthDir;
  const root = path.resolve(config.linkedAuthDir, "phones");
  const dir = path.resolve(root, id);
  if (dir !== path.join(root, id)) throw new Error("Invalid linked phone");
  return dir;
}

function sealReadOnly(sock: WASocket): void {
  const refuse = (): Promise<never> => Promise.reject(new Error("Linked device is read-only"));
  const target = sock as unknown as Record<string, unknown>;
  for (const name of BLOCKED_METHODS) {
    if (name in target) target[name] = refuse;
  }
}

function enqueueLive(session: Session, messages: WAMessage[]): void {
  for (const msg of messages) session.liveQueue.push(msg);
  void drainQueue(session, "live");
}

function enqueueBacklog(session: Session, messages: WAMessage[]): void {
  for (const msg of messages) session.backlogQueue.push(msg);
  void drainQueue(session, "backlog");
}

/**
 * Live text is queued on its own. Audio is downloaded here, on the socket that
 * just delivered the message, because the media URL or directPath expires.
 * History uses the same download. Neither path sends a chat message.
 */
function receiveMessages(session: Session, sock: WASocket, messages: WAMessage[], live: boolean): void {
  startMediaDownloads(session, sock, messages);
  if (live) enqueueLive(session, messages);
  else enqueueBacklog(session, messages);
}

/** Insert each message as soon as it is queued. Live and history run side by side. */
async function drainQueue(session: Session, kind: "live" | "backlog"): Promise<void> {
  const live = kind === "live";
  if (live ? session.ingestingLive : session.ingestingBacklog) return;
  if (live) session.ingestingLive = true;
  else session.ingestingBacklog = true;
  const queue = live ? session.liveQueue : session.backlogQueue;
  try {
    while (queue.length) {
      const msg = queue.shift();
      if (!msg || session.removed) break;
      try {
        await storeMessage(session, msg);
      } catch (err) {
        logLinked(session.id, err);
      }
    }
  } finally {
    if (live) session.ingestingLive = false;
    else session.ingestingBacklog = false;
    if (queue.length && !session.removed) void drainQueue(session, kind);
  }
}

/**
 * Baileys buffers messages.upsert and messaging-history.set while it downloads
 * history and syncs app state, and a full archive keeps that buffer shut.
 * Recent history still arrives. Flushing releases a live message that is
 * already decrypted instead of waiting for the sync to finish.
 */
function watchLiveEvents(session: Session, sock: WASocket, gen: number): void {
  if (session.flushTimer) clearInterval(session.flushTimer);
  const timer = setInterval(() => {
    if (gen !== session.generation || session.removed || session.live !== sock) {
      clearInterval(timer);
      if (session.flushTimer === timer) session.flushTimer = undefined;
      return;
    }
    try {
      if (sock.ev.isBuffering()) sock.ev.flush();
    } catch (err) {
      logLinked(session.id, err);
    }
  }, 200);
  session.flushTimer = timer;
}

function withMediaSlot<T>(job: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = (): void => {
      mediaActive++;
      job().then(resolve, reject).finally(() => {
        mediaActive--;
        const next = mediaWaiters.shift();
        if (next) next();
      });
    };
    if (mediaActive < MEDIA_PARALLEL) start();
    else mediaWaiters.push(start);
  });
}

function downloadKey(sessionId: string, waId: string): string {
  return `${sessionId}:${waId}`;
}

function discardDownload(job: Promise<string> | undefined): void {
  if (!job) return;
  void job.then((tmp) => rm(tmp, { force: true })).catch(() => {});
}

function takeDownload(sessionId: string, waId: string): Promise<string> | undefined {
  const key = downloadKey(sessionId, waId);
  const job = pendingDownloads.get(key);
  if (job) pendingDownloads.delete(key);
  return job;
}

function dropSessionDownloads(sessionId: string): void {
  const prefix = `${sessionId}:`;
  for (const [key, job] of pendingDownloads) {
    if (!key.startsWith(prefix)) continue;
    pendingDownloads.delete(key);
    discardDownload(job);
  }
}

function startMediaDownloads(session: Session, sock: WASocket, messages: WAMessage[]): void {
  let ready: Promise<void> | undefined;
  for (const msg of messages) {
    const waId = msg.key.id;
    const chatJid = msg.key.remoteJid;
    if (!waId || !chatJid || ignoredJid(chatJid)) continue;
    const saved = mediaToSave(extractMessageContent(msg.message) ?? undefined);
    if (!saved) continue;
    const key = downloadKey(session.id, waId);
    if (pendingDownloads.has(key)) continue;
    ready ??= sock.refreshMediaConn().then(() => undefined, () => undefined);
    const abs = path.join(config.mediaDir, mediaRel(session, chatJid, waId, saved.ext));
    const job = ready.then(() => withMediaSlot(() => downloadToTemp(sock, session.id, msg, abs)));
    job.catch(() => {});
    pendingDownloads.set(key, job);
  }
}

function enqueueTranscript(job: () => Promise<void>): void {
  transcriptQueue.push(job);
  void pumpTranscripts();
}

async function pumpTranscripts(): Promise<void> {
  if (transcribing) return;
  transcribing = true;
  try {
    while (transcriptQueue.length) {
      const job = transcriptQueue.shift();
      if (!job) break;
      try {
        await job();
      } catch (err) {
        console.error(`linked device: ${safeError(err)}`);
      }
    }
  } finally {
    transcribing = false;
    if (transcriptQueue.length) void pumpTranscripts();
  }
}

async function ensureSessionRow(id: string, phone: string | null): Promise<void> {
  await pool.query(
    `INSERT INTO linked_sessions (id, phone)
     VALUES ($1, $2)
     ON CONFLICT (id) DO UPDATE
       SET phone = COALESCE(EXCLUDED.phone, linked_sessions.phone)`,
    [id, phone],
  );
}

async function upsertChat(session: Session, jid: string, title: string | null, overwriteTitle: boolean): Promise<void> {
  if (session.removed || ignoredJid(jid)) return;
  const isGroup = Boolean(isJidGroup(jid));
  const label = title?.trim() || null;
  if (overwriteTitle && label) {
    await pool.query(
      `INSERT INTO linked_chats (session_id, jid, title, is_group)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (session_id, jid) DO UPDATE
         SET title = EXCLUDED.title, is_group = EXCLUDED.is_group, updated_at = now()`,
      [session.id, jid, label, isGroup],
    );
    return;
  }
  await pool.query(
    `INSERT INTO linked_chats (session_id, jid, title, is_group)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (session_id, jid) DO UPDATE
       SET is_group = EXCLUDED.is_group,
           title = COALESCE(linked_chats.title, EXCLUDED.title),
           updated_at = now()`,
    [session.id, jid, label, isGroup],
  );
}

function chatLabel(chat: { name?: string | null; displayName?: string | null }): string | null {
  return clean(chat.name) || clean(chat.displayName);
}

function contactLabel(contact: Partial<Contact>): string | null {
  return clean(contact.name) || clean(contact.verifiedName) || clean(contact.notify);
}

function rememberChat(session: Session, chat: { id?: string | null; name?: string | null; displayName?: string | null }): void {
  if (!chat.id || session.removed) return;
  const label = chatLabel(chat);
  void upsertChat(session, chat.id, label, Boolean(label)).catch((err) => logLinked(session.id, err));
}

function rememberContact(session: Session, contact: Partial<Contact>): void {
  if (!contact.id || session.removed) return;
  const label = contactLabel(contact);
  void upsertChat(session, contact.id, label, Boolean(label)).catch((err) => logLinked(session.id, err));
}

async function storeMessage(session: Session, msg: WAMessage): Promise<void> {
  const waId = msg.key.id;
  const chatJid = msg.key.remoteJid;
  const download = waId ? takeDownload(session.id, waId) : undefined;
  if (!waId || !chatJid || ignoredJid(chatJid) || session.removed) {
    discardDownload(download);
    return;
  }

  const content = extractMessageContent(msg.message) ?? undefined;
  const contentType = getContentType(content);
  if (contentType && SKIP_TYPES.has(contentType)) {
    discardDownload(download);
    return;
  }
  if (!contentType && !msg.messageStubType && !textOf(content)) {
    discardDownload(download);
    return;
  }

  const isGroup = Boolean(isJidGroup(chatJid));
  const fromMe = Boolean(msg.key.fromMe);
  const senderJid = fromMe ? session.meJid : isGroup ? msg.key.participant || msg.participant || null : chatJid;
  const senderName = clean(msg.pushName);
  const title = !fromMe && !isGroup ? senderName : null;
  await upsertChat(session, chatJid, title, false);

  const saved = mediaToSave(content);
  const inserted = await pool.query(
    `INSERT INTO linked_messages
       (session_id, wa_message_id, chat_jid, sender_jid, sender_name, sent_at, text_body, raw_type, from_me)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (session_id, wa_message_id) DO NOTHING
     RETURNING id`,
    [session.id, waId, chatJid, senderJid, senderName, sentAt(msg), textOf(content), rawTypeOf(contentType, msg.messageStubType), fromMe],
  );
  let rowId = inserted.rows[0]?.id as number | undefined;
  if (!rowId && saved) {
    const existing = await pool.query(
      `SELECT id FROM linked_messages
       WHERE session_id = $1 AND wa_message_id = $2 AND media_path IS NULL`,
      [session.id, waId],
    );
    rowId = existing.rows[0]?.id as number | undefined;
  }
  if (rowId && saved) {
    const id = rowId;
    const media = saved;
    const rel = mediaRel(session, chatJid, waId, media.ext);
    const abs = path.join(config.mediaDir, rel);
    let job = download;
    if (!job) {
      const sock = session.live;
      if (!sock || session.removed) job = Promise.reject(new Error("linked device is not connected"));
      else {
        job = sock.refreshMediaConn().then(() => undefined, () => undefined).then(() => withMediaSlot(() => downloadToTemp(sock, session.id, msg, abs)));
        job.catch(() => {});
      }
    }
    void finishMedia(id, rel, abs, media, job).catch((err) => logLinked(session.id, err));
    return;
  }
  discardDownload(download);
}

function mediaRel(session: Session, chatJid: string, waId: string, ext: string): string {
  // The original phone's files stay where they already are.
  if (session.id === LEGACY_SESSION_ID) {
    return path.posix.join("linked", safeFilePart(chatJid), `${safeFilePart(waId)}.${ext}`);
  }
  return path.posix.join("linked", safeFilePart(session.id), safeFilePart(chatJid), `${safeFilePart(waId)}.${ext}`);
}

function mediaContext(sock: WASocket, sessionId: string): {
  logger: QuietLogger;
  reuploadRequest: (item: WAMessage) => Promise<WAMessage>;
} {
  return {
    logger: sessionLogger(sessionId),
    // Asks the phone for a fresh media URL. This is not a chat message.
    reuploadRequest: (item) => sock.updateMediaMessage(item),
  };
}

async function pullMedia(sock: WASocket, sessionId: string, msg: WAMessage, tmp: string): Promise<void> {
  const stream = await sock.downloadMediaMessage(msg, "stream", {}, mediaContext(sock, sessionId));
  await pipeline(stream, createWriteStream(tmp));
  const info = await stat(tmp);
  if (!info.size) throw new Error("empty media");
}

/** Download while this socket still has the media URL. An expired URL is refreshed once. */
async function downloadToTemp(sock: WASocket, sessionId: string, msg: WAMessage, abs: string): Promise<string> {
  await mkdir(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${randomBytes(4).toString("hex")}.partial`;
  try {
    await pullMedia(sock, sessionId, msg, tmp);
    return tmp;
  } catch {
    await rm(tmp, { force: true });
    try {
      await sock.refreshMediaConn(true).catch(() => undefined);
      const refreshed = await sock.updateMediaMessage(msg);
      await pullMedia(sock, sessionId, refreshed, tmp);
      return tmp;
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }
}

async function markMediaError(id: number, err: unknown): Promise<void> {
  const message = safeError(err);
  await pool.query(
    `UPDATE linked_messages SET transcript_error = $2
     WHERE id = $1 AND transcript IS NULL AND media_path IS NULL`,
    [id, message],
  );
  console.error(`linked media ${id} download failed: ${message}`);
}

async function finishMedia(id: number, rel: string, abs: string, media: SavedMedia, download: Promise<string>): Promise<void> {
  let tmp: string;
  try {
    tmp = await download;
  } catch (err) {
    await markMediaError(id, err);
    return;
  }
  try {
    await rename(tmp, abs);
  } catch (err) {
    await rm(tmp, { force: true });
    const existing = await pool.query(`SELECT media_path FROM linked_messages WHERE id = $1`, [id]);
    if (existing.rows[0]?.media_path === rel) return;
    await markMediaError(id, err);
    return;
  }
  const { rowCount } = await pool.query(
    `UPDATE linked_messages SET media_path = $2, transcript_error = NULL
     WHERE id = $1 AND media_path IS NULL`,
    [id, rel],
  );
  if (!rowCount) {
    const existing = await pool.query(`SELECT media_path FROM linked_messages WHERE id = $1`, [id]);
    if (existing.rows[0]?.media_path !== rel) await rm(abs, { force: true });
    return;
  }
  if (media.kind === "voice") enqueueTranscript(() => transcribeVoice(id, abs, media.mime));
}

async function transcribeVoice(id: number, abs: string, mime: string): Promise<void> {
  if (!(await transcriptionEnabled())) return;
  try {
    const data = await readFile(abs);
    const result = await transcribeAudio({ data, mime, filename: path.basename(abs) });
    if (!result.text.trim()) {
      await pool.query(`UPDATE linked_messages SET transcript_error = $2 WHERE id = $1 AND transcript IS NULL`, [
        id,
        "empty transcript",
      ]);
      return;
    }
    await pool.query(
      `UPDATE linked_messages
       SET transcript = $2, transcript_model = $3, transcript_error = NULL,
           transcript_input_tokens = $4, transcript_output_tokens = $5,
           transcript_audio_seconds = $6, transcript_usage_captured = true
       WHERE id = $1 AND transcript IS NULL`,
      [id, result.text, result.model, result.usage.inputTokens, result.usage.outputTokens, result.usage.audioSeconds],
    );
  } catch (err) {
    const message = safeError(err).slice(0, 300);
    await pool.query(`UPDATE linked_messages SET transcript_error = $2 WHERE id = $1 AND transcript IS NULL`, [
      id,
      message,
    ]);
    console.error(`linked voice ${id} transcription failed: ${message}`);
  }
}

function scheduleReconnect(session: Session, gen: number, delayMs: number): void {
  if (gen !== session.generation || session.removed) return;
  if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
  session.reconnectTimer = setTimeout(() => {
    session.reconnectTimer = undefined;
    if (gen !== session.generation || session.removed) return;
    openSocket(session);
  }, delayMs);
}

function handleClose(session: Session, gen: number, code: number | undefined): void {
  if (gen !== session.generation || session.removed) return;
  session.closeHandled = true;
  if (code === DisconnectReason.loggedOut || code === DisconnectReason.badSession) {
    // Creds for this phone are deleted and a new QR is required. Reconnect
    // flaps never reach this branch, so they do not send mail.
    const phone = session.phone;
    session.generation++;
    const wipeGen = session.generation;
    if (session.reconnectTimer) {
      clearTimeout(session.reconnectTimer);
      session.reconnectTimer = undefined;
    }
    session.phone = null;
    session.meJid = null;
    session.qrDataUrl = null;
    session.lastError = null;
    session.phase = "connecting";
    void logoutAndReopen(session, wipeGen, phone).catch((err) => logLinked(session.id, err));
    return;
  }
  if (
    code === DisconnectReason.forbidden ||
    code === DisconnectReason.connectionReplaced ||
    code === DisconnectReason.multideviceMismatch
  ) {
    session.phase = "close";
    session.qrDataUrl = null;
    session.lastError =
      code === DisconnectReason.forbidden
        ? "WhatsApp rejected this linked device."
        : code === DisconnectReason.connectionReplaced
          ? "This link was replaced by another device."
          : "This linked device no longer matches the phone.";
    return;
  }
  session.phase = "connecting";
  session.qrDataUrl = null;
  const delay = code === DisconnectReason.restartRequired ? 500 : session.retryDelay;
  if (code !== DisconnectReason.restartRequired) session.retryDelay = Math.min(session.retryDelay * 2, 60_000);
  if (code !== DisconnectReason.restartRequired) session.lastError = code ? `disconnected (${code})` : "disconnected";
  scheduleReconnect(session, gen, delay);
}

function wire(sock: WASocket, session: Session, gen: number, saveCreds: () => Promise<void>): void {
  const current = () => gen === session.generation && !session.removed;
  sock.ev.on("creds.update", () => {
    if (!current()) return;
    void saveCreds().catch((err) => logLinked(session.id, err));
  });
  sock.ev.on("connection.update", (update) => {
    if (!current()) return;
    void onConnection(session, sock, gen, update);
  });
  sock.ev.on("messaging-history.set", ({ chats, contacts, messages }) => {
    if (!current()) return;
    for (const chat of chats) rememberChat(session, chat);
    for (const contact of contacts) rememberContact(session, contact);
    receiveMessages(session, sock, messages, false);
  });
  sock.ev.on("messages.upsert", ({ messages, type }) => {
    if (!current()) return;
    // notify is a message just sent or received. append is offline catch-up
    // and must not stand in front of that. Both download audio in this handler.
    if (type === "notify") receiveMessages(session, sock, messages, true);
    else receiveMessages(session, sock, messages, false);
  });
  sock.ev.on("chats.upsert", (chats) => {
    if (!current()) return;
    for (const chat of chats) rememberChat(session, chat);
  });
  sock.ev.on("chats.update", (chats) => {
    if (!current()) return;
    for (const chat of chats) rememberChat(session, chat);
  });
  sock.ev.on("contacts.upsert", (contacts) => {
    if (!current()) return;
    for (const contact of contacts) rememberContact(session, contact);
  });
  sock.ev.on("contacts.update", (contacts) => {
    if (!current()) return;
    for (const contact of contacts) rememberContact(session, contact);
  });
  sock.ev.on("groups.upsert", (groups) => {
    if (!current()) return;
    for (const group of groups) {
      void upsertChat(session, group.id, group.subject, Boolean(group.subject)).catch((err) => logLinked(session.id, err));
    }
  });
  sock.ev.on("groups.update", (groups) => {
    if (!current()) return;
    for (const group of groups) {
      if (!group.id || !group.subject) continue;
      void upsertChat(session, group.id, group.subject, true).catch((err) => logLinked(session.id, err));
    }
  });
}

async function onConnection(
  session: Session,
  sock: WASocket,
  gen: number,
  update: { connection?: string; qr?: string; lastDisconnect?: { error?: Error } },
): Promise<void> {
  if (gen !== session.generation || session.removed) return;
  if (update.qr) {
    try {
      const showQr = session.phase !== "qr";
      session.qrDataUrl = await toDataURL(update.qr, { margin: 1, width: 280, errorCorrectionLevel: "M" });
      session.phase = "qr";
      session.phone = null;
      session.meJid = null;
      session.lastError = null;
      if (showQr) console.log(`linked device ${session.id}: QR ready`);
    } catch (err) {
      session.lastError = safeError(err);
    }
  }
  if (update.connection === "open") {
    session.retryDelay = 2000;
    session.phase = "open";
    session.qrDataUrl = null;
    session.lastError = null;
    console.log(`linked device ${session.id}: session open`);
    const phone = phoneOf(sock.user);
    if (phone) session.phone = phone;
    if (sock.user?.id) session.meJid = sock.user.id;
    if (session.phone) {
      void ensureSessionRow(session.id, session.phone).catch((err) => logLinked(session.id, err));
    }
    return;
  }
  if (update.connection === "close") {
    if (session.live === sock) session.live = undefined;
    handleClose(session, gen, disconnectCode(update.lastDisconnect?.error));
  }
}

async function retire(sock: WASocket | undefined): Promise<void> {
  if (!sock) return;
  try {
    await sock.end(undefined);
  } catch {
    // Already closed.
  }
}

function openSocket(session: Session): void {
  const gen = ++session.generation;
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = undefined;
  }
  void openSocketGen(session, gen);
}

async function openSocketGen(session: Session, gen: number): Promise<void> {
  const previous = session.live;
  session.live = undefined;
  await retire(previous);
  if (gen !== session.generation || session.removed) return;
  session.qrDataUrl = null;
  session.phase = "connecting";
  session.closeHandled = false;
  try {
    const dir = sessionAuthDir(session.id);
    await mkdir(dir, { recursive: true });
    await ensureSessionRow(session.id, session.phone);
    if (gen !== session.generation || session.removed) return;
    const { state, saveCreds } = await useMultiFileAuthState(dir);
    if (gen !== session.generation || session.removed) return;
    const phone = phoneOf(state.creds.me);
    if (phone) session.phone = phone;
    if (state.creds.me?.id) session.meJid = state.creds.me.id;
    if (session.phone) await ensureSessionRow(session.id, session.phone);
    if (gen !== session.generation || session.removed) return;
    const sock = makeWASocket({
      auth: state,
      logger: sessionLogger(session.id),
      // The library otherwise marks the companion online and sends active
      // delivery receipts. Read receipts are readMessages, which is sealed off.
      markOnlineOnConnect: false,
      // Recent history is what a linked device is pushed. A full archive is
      // downloaded inside the library's event buffer, which holds live messages
      // until that download finishes. Do not request it, and do not process it.
      syncFullHistory: false,
      shouldSyncHistoryMessage: (msg) => msg.syncType !== proto.HistorySync.HistorySyncType.FULL,
      generateHighQualityLinkPreview: false,
      // Never retransmit stored messages in response to a retry receipt.
      getMessage: async () => undefined,
      shouldIgnoreJid: (jid) => ignoredJid(jid),
      browser: Browsers.macOS("Chrome"),
      countryCode: "HK",
      autoConnect: false,
      reconnect: false,
    });
    sealReadOnly(sock);
    if (gen !== session.generation || session.removed) {
      await retire(sock);
      return;
    }
    session.live = sock;
    wire(sock, session, gen, saveCreds);
    watchLiveEvents(session, sock, gen);
    await sock.connect();
  } catch (err) {
    // A close event already decided whether to reconnect. connect() rejects
    // for that same close, including the restart WhatsApp asks for after a scan.
    if (gen !== session.generation || session.removed || session.closeHandled) return;
    session.phase = "close";
    session.lastError = safeError(err);
    logLinked(session.id, session.lastError);
    scheduleReconnect(session, gen, session.retryDelay);
    session.retryDelay = Math.min(session.retryDelay * 2, 60_000);
  }
}

async function hasLegacyAuth(): Promise<boolean> {
  try {
    await stat(path.join(config.linkedAuthDir, "creds.json"));
    return true;
  } catch {
    return false;
  }
}

/** Legacy first, then each phones/<id> directory. Does not create a session. */
async function listStoredSessionIds(): Promise<string[]> {
  const ids: string[] = [];
  if (await hasLegacyAuth()) ids.push(LEGACY_SESSION_ID);
  let entries;
  try {
    entries = await readdir(path.join(config.linkedAuthDir, "phones"), { withFileTypes: true });
  } catch {
    return ids;
  }
  const extra = entries
    .filter((entry) => entry.isDirectory() && SESSION_ID.test(entry.name) && entry.name !== LEGACY_SESSION_ID)
    .map((entry) => entry.name)
    .sort();
  ids.push(...extra);
  return ids;
}

async function bootLinkedDevices(): Promise<void> {
  await mkdir(config.linkedAuthDir, { recursive: true });
  // Classify leftover logout mail before any socket can disconnect again.
  const pendingMail = await takeLogoutAlertsToSend();
  const ids = await listStoredSessionIds();
  const start = ids.slice(0, MAX_LINKED_PHONES);
  if (ids.length > MAX_LINKED_PHONES) {
    console.error(`linked device: ${ids.length} phones on disk; starting ${MAX_LINKED_PHONES}`);
  }
  for (const id of start) {
    if (sessions.has(id)) continue;
    const session = createSession(id);
    sessions.set(id, session);
    openSocket(session);
  }
  for (const alertId of pendingMail) void deliverLogoutAlert(alertId);
}

async function ready(): Promise<void> {
  if (bootPromise) await bootPromise;
}

/** Start every phone already stored. Failures stay in those sessions and do not stop the Cloud API agent. */
export function startLinkedDevice(): void {
  bootPromise = bootLinkedDevices().catch((err) => {
    console.error(`linked device: ${safeError(err)}`);
  });
}

/** Delete one phone's auth files. The legacy phone's directory also holds phones/, so only files at the root go. */
async function wipeAuth(id: string): Promise<void> {
  if (id === LEGACY_SESSION_ID) {
    await wipeLegacyFiles();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await wipeLegacyFiles();
    return;
  }
  const dir = sessionAuthDir(id);
  await rm(dir, { recursive: true, force: true });
  await new Promise((resolve) => setTimeout(resolve, 200));
  await rm(dir, { recursive: true, force: true });
}

async function wipeLegacyFiles(): Promise<void> {
  let entries;
  try {
    entries = await readdir(config.linkedAuthDir, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map((entry) => rm(path.join(config.linkedAuthDir, entry.name), { force: true })),
  );
}

const LOGOUT_QR_WAIT_MS = 20_000;
const logoutMailInflight = new Set<string>();

function alertRowId(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9][0-9]*$/.test(value)) return value;
  return null;
}

/** PNG bytes for the email. The data URL is the QR itself and is never logged. */
function pngFromDataUrl(dataUrl: string): Buffer | null {
  if (dataUrl.length > 700_000) return null;
  const match = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match) return null;
  const png = Buffer.from(match[1], "base64");
  if (png.length < 32 || png.length > 500_000) return null;
  return png;
}

/**
 * Whether creds.json still belongs to a logged-in phone.
 * true: registered. false: missing, unregistered, or unreadable. null: transient read error.
 * The file holds keys; nothing from it is logged.
 */
async function registeredCreds(sessionId: string): Promise<boolean | null> {
  if (!SESSION_ID.test(sessionId)) return null;
  let raw: string;
  try {
    raw = await readFile(path.join(sessionAuthDir(sessionId), "creds.json"), "utf8");
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? (err as { code?: unknown }).code : undefined;
    return code === "ENOENT" ? false : null;
  }
  try {
    const creds = JSON.parse(raw) as { registered?: unknown };
    return creds.registered === true;
  } catch {
    return false;
  }
}

/** One pending row per phone. A conflict means this logout is already queued. */
async function beginLogoutAlert(sessionId: string, phone: string | null): Promise<string | null> {
  try {
    let resolved = phone && /^[0-9]{6,20}$/.test(phone) ? phone : null;
    if (!resolved) {
      const { rows } = await pool.query(`SELECT phone FROM linked_sessions WHERE id = $1`, [sessionId]);
      const stored = rows[0]?.phone;
      if (typeof stored === "string" && /^[0-9]{6,20}$/.test(stored)) resolved = stored;
    }
    const { rows } = await pool.query(
      `INSERT INTO linked_logout_alerts (session_id, phone, label)
       VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [sessionId, resolved, linkedPhoneLabel(resolved, sessionId)],
    );
    return alertRowId(rows[0]?.id);
  } catch (err) {
    logLinked(sessionId, err);
    return null;
  }
}

function waitForLogoutQr(sessionId: string): Promise<Buffer | null> {
  if (!sessions.has(sessionId)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const deadline = Date.now() + LOGOUT_QR_WAIT_MS;
    const tick = () => {
      const session = sessions.get(sessionId);
      if (!session || session.removed) {
        resolve(null);
        return;
      }
      if (session.phase === "qr" && session.qrDataUrl) {
        const png = pngFromDataUrl(session.qrDataUrl);
        if (png) {
          resolve(png);
          return;
        }
      }
      if (session.phase === "open" || Date.now() >= deadline) {
        resolve(null);
        return;
      }
      setTimeout(tick, 250);
    };
    tick();
  });
}

async function deliverLogoutAlert(id: string): Promise<void> {
  if (logoutMailInflight.has(id)) return;
  logoutMailInflight.add(id);
  let sessionId = "";
  try {
    const { rows } = await pool.query(
      `SELECT session_id, label, status FROM linked_logout_alerts WHERE id = $1`,
      [id],
    );
    const row = rows[0];
    if (!row || row.status !== "pending" || typeof row.session_id !== "string" || !SESSION_ID.test(row.session_id)) return;
    sessionId = row.session_id;
    const label = typeof row.label === "string" ? row.label : linkedPhoneLabel(null, sessionId);
    const qrPng = await waitForLogoutQr(sessionId);
    await sendLinkedPhoneLogoutMail(label, qrPng);
    const updated = await pool.query(
      `UPDATE linked_logout_alerts
       SET status = 'sent', sent_at = now()
       WHERE id = $1 AND status = 'pending'`,
      [id],
    );
    if (updated.rowCount) console.log(`linked device ${sessionId}: logout mail sent`);
  } catch (err) {
    const message = safeError(err).replace(/[A-Za-z0-9+/=_-]{40,}/g, "[redacted]");
    const prefix = sessionId ? `linked device ${sessionId}` : "linked device";
    console.error(`${prefix}: logout mail failed: ${message}`);
  } finally {
    logoutMailInflight.delete(id);
  }
}

/**
 * Pending logout mail from a previous process. A row whose creds are still
 * registered was saved and then the process died before the wipe, so that
 * phone is still logged in and must not be mailed. Runs before sockets open.
 */
async function takeLogoutAlertsToSend(): Promise<string[]> {
  const send: string[] = [];
  let rows: { id?: unknown; session_id?: unknown }[];
  try {
    const result = await pool.query(
      `SELECT id, session_id FROM linked_logout_alerts WHERE status = 'pending' ORDER BY id`,
    );
    rows = result.rows;
  } catch (err) {
    console.error(`linked device: ${safeError(err)}`);
    return send;
  }
  for (const row of rows) {
    const id = alertRowId(row.id);
    const sessionId = typeof row.session_id === "string" ? row.session_id : "";
    if (!id || !sessionId) continue;
    const registered = await registeredCreds(sessionId);
    if (registered === true) {
      await pool.query(`DELETE FROM linked_logout_alerts WHERE id = $1 AND status = 'pending'`, [id]).catch((err) => {
        logLinked(sessionId, err);
      });
      continue;
    }
    if (registered === null) continue;
    send.push(id);
  }
  return send;
}

async function logoutAndReopen(session: Session, wipeGen: number, phone: string | null): Promise<void> {
  const alertId = await beginLogoutAlert(session.id, phone);
  try {
    await wipeAuth(session.id);
    if (wipeGen === session.generation && !session.removed) openSocket(session);
  } catch (err) {
    logLinked(session.id, err);
  }
  if (alertId) void deliverLogoutAlert(alertId);
}

function newSessionId(): string {
  let id = randomBytes(8).toString("hex");
  while (id === LEGACY_SESSION_ID || sessions.has(id)) id = randomBytes(8).toString("hex");
  return id;
}

const PHONE_LIMIT = "At most 5 phones can be linked. Disconnect one before adding another.";

function occupiedCount(stored: string[]): number {
  return new Set([...sessions.keys(), ...stored]).size;
}

/** Create a session id, its own auth directory, and a QR. Does not touch other phones. */
export async function addLinkedPhone(): Promise<{ id: string }> {
  await ready();
  const stored = await listStoredSessionIds();
  if (occupiedCount(stored) >= MAX_LINKED_PHONES) throw new Error(PHONE_LIMIT);
  const id = newSessionId();
  const session = createSession(id);
  sessions.set(id, session);
  if (sessions.size > MAX_LINKED_PHONES) {
    sessions.delete(id);
    throw new Error(PHONE_LIMIT);
  }
  try {
    await mkdir(sessionAuthDir(id), { recursive: true });
    await ensureSessionRow(id, null);
  } catch (err) {
    session.removed = true;
    sessions.delete(id);
    await rm(sessionAuthDir(id), { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  openSocket(session);
  return { id };
}

/**
 * Log out one phone and delete its auth. Other phones stay connected.
 * Stored chats remain, labeled with this phone. Does not open a replacement QR.
 * Sends the same logout email as a WhatsApp logged-out close, for this phone only.
 */
export async function disconnectLinkedDevice(sessionId: string): Promise<boolean> {
  await ready();
  if (!SESSION_ID.test(sessionId)) return false;
  const session = sessions.get(sessionId);
  if (!session) return false;
  const phone = session.phone;
  session.removed = true;
  session.generation++;
  session.liveQueue.length = 0;
  session.backlogQueue.length = 0;
  dropSessionDownloads(session.id);
  if (session.flushTimer) {
    clearInterval(session.flushTimer);
    session.flushTimer = undefined;
  }
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = undefined;
  }
  const current = session.live;
  session.live = undefined;
  session.qrDataUrl = null;
  session.lastError = null;
  session.phase = "close";
  sessions.delete(sessionId);
  const alertId = await beginLogoutAlert(sessionId, phone);
  if (current) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      current.logout().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 8000);
      }),
    ]);
    if (timer) clearTimeout(timer);
    await retire(current);
  }
  try {
    await wipeAuth(sessionId);
  } finally {
    if (alertId) void deliverLogoutAlert(alertId);
  }
  return true;
}

const JID_TITLE = /@(?:lid|s\.whatsapp\.net|g\.us|c\.us|newsletter|broadcast)$/i;

function looksLikeJid(value: string): boolean {
  return JID_TITLE.test(value.trim());
}

function named(value: string | null | undefined): string | null {
  const trimmed = clean(value);
  if (!trimmed || looksLikeJid(trimmed)) return null;
  return trimmed;
}

/** Title for the admin. A raw jid is only used when no chat title or push name exists. */
function displayTitle(title: string | null, pushName: string | null, isGroup: boolean, jid: string): { title: string; safeTitle: string } {
  const chosen = named(title) || (!isGroup ? named(pushName) : null);
  if (chosen) return { title: chosen, safeTitle: chosen };
  return { title: jid, safeTitle: isGroup ? "Unnamed group" : "Unknown contact" };
}

function senderLabel(fromMe: boolean, senderName: string | null, chatTitle: string, isGroup: boolean): string {
  if (fromMe) return "You";
  const name = named(senderName);
  if (name) return name;
  if (!isGroup && !looksLikeJid(chatTitle)) return chatTitle;
  return "Unknown";
}

function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1)}…`;
}

function mediaNote(rawType: string, hasMedia: boolean): string | null {
  switch (rawType) {
    case "image":
      return "Image";
    case "video":
      return "Video";
    case "audio":
    case "ptt":
      return "Voice note";
    case "document":
      return hasMedia ? "PDF" : "Document";
    case "sticker":
      return "Sticker";
    case "location":
    case "liveLocation":
      return "Location";
    case "contact":
    case "contacts":
      return "Contact";
    case "call_missed_voice":
    case "call_missed_group_voice":
      return "Missed voice call";
    case "call_missed_video":
    case "call_missed_group_video":
      return "Missed video call";
    default:
      return null;
  }
}

function bareStub(rawType: string): boolean {
  return rawType === "stub" || rawType === "unknown" || rawType === "protocol";
}

function searchPattern(query: string | null | undefined, max: number): string | null {
  const trimmed = query?.trim().slice(0, max) ?? "";
  if (!trimmed) return null;
  return `%${trimmed.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

function num(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(n) ? n : 0;
}

export interface LinkedChatSummary {
  id: number;
  /** Admin label. May be a jid when nothing else was stored. */
  title: string;
  /** Model label. Never a raw jid. */
  safeTitle: string;
  isGroup: boolean;
  lastAt: Date;
  hkTime: string;
  preview: string;
  fromMe: boolean;
  sender: string;
  sessionId: string;
  /** Which linked phone this thread belongs to. */
  phoneLabel: string;
}

export interface LinkedChatMessageView {
  sender: string;
  sentAt: Date;
  hkTime: string;
  text: string | null;
  transcript: string | null;
  note: string | null;
  fromMe: boolean;
  transcriptError: string | null;
}

export interface LinkedChatRead {
  id: number;
  title: string;
  safeTitle: string;
  isGroup: boolean;
  phoneLabel: string;
  messages: LinkedChatMessageView[];
  olderOmitted: boolean;
}

interface ChatListRow {
  id: unknown;
  jid: string;
  title: string | null;
  is_group: boolean;
  session_id: string;
  session_phone: string | null;
  push_name: string | null;
  sent_at: Date;
  hk_time: string;
  text_body: string | null;
  transcript: string | null;
  raw_type: string;
  from_me: boolean;
  sender_name: string | null;
  has_media: boolean;
}

function previewOf(rawType: string, hasMedia: boolean, textBody: string | null, transcript: string | null): string {
  const text = oneLine(transcript || textBody || "", 90);
  const note = mediaNote(rawType, hasMedia) || (!text && bareStub(rawType) ? "System message" : null);
  if (note && text) return oneLine(`${note} ${text}`, 90);
  return text || note || "";
}

const CHAT_LIST_SQL = `
SELECT c.id, c.jid, c.title, c.is_group, c.session_id, s.phone AS session_phone,
       push.name AS push_name,
       last.sent_at, last.hk_time, last.text_body, last.transcript, last.raw_type,
       last.from_me, last.sender_name, last.has_media
FROM linked_chats c
LEFT JOIN linked_sessions s ON s.id = c.session_id
LEFT JOIN LATERAL (
  SELECT m.sender_name AS name
  FROM linked_messages m
  WHERE m.chat_jid = c.jid
    AND m.session_id = c.session_id
    AND c.is_group = false
    AND m.from_me = false
    AND NULLIF(btrim(m.sender_name), '') IS NOT NULL
  ORDER BY m.sent_at DESC, m.id DESC
  LIMIT 1
) push ON true
JOIN LATERAL (
  SELECT m.sent_at,
         to_char(m.sent_at AT TIME ZONE 'Asia/Hong_Kong', 'YYYY-MM-DD HH24:MI') AS hk_time,
         m.text_body, m.transcript, m.raw_type, m.from_me, m.sender_name,
         (m.media_path IS NOT NULL) AS has_media
  FROM linked_messages m
  WHERE m.chat_jid = c.jid
    AND m.session_id = c.session_id
  ORDER BY m.sent_at DESC, m.id DESC
  LIMIT 1
) last ON true
WHERE ($1::text IS NULL
       OR COALESCE(c.title, '') ILIKE $1 ESCAPE '\\'
       OR COALESCE(push.name, '') ILIKE $1 ESCAPE '\\'
       OR EXISTS (
         SELECT 1 FROM linked_messages smsg
         WHERE smsg.chat_jid = c.jid
           AND smsg.session_id = c.session_id
           AND (COALESCE(smsg.text_body, '') ILIKE $1 ESCAPE '\\'
                OR COALESCE(smsg.transcript, '') ILIKE $1 ESCAPE '\\'
                OR COALESCE(smsg.sender_name, '') ILIKE $1 ESCAPE '\\')
       ))
  AND ($3::text IS NULL OR c.session_id = $3)
ORDER BY last.sent_at DESC, c.id DESC
LIMIT $2`;

function mapChat(row: ChatListRow): LinkedChatSummary {
  const isGroup = Boolean(row.is_group);
  const names = displayTitle(row.title, row.push_name, isGroup, row.jid);
  const fromMe = Boolean(row.from_me);
  return {
    id: num(row.id),
    title: names.title,
    safeTitle: names.safeTitle,
    isGroup,
    lastAt: row.sent_at,
    hkTime: row.hk_time,
    preview: previewOf(row.raw_type, Boolean(row.has_media), row.text_body, row.transcript),
    fromMe,
    sender: senderLabel(fromMe, row.sender_name, names.title, isGroup),
    sessionId: row.session_id,
    phoneLabel: linkedPhoneLabel(row.session_phone, row.session_id),
  };
}

/** Recent linked chats from every phone, or one phone when `sessionId` is set. `more` means another page exists past `limit`. */
export async function listLinkedChats(
  query: string | null,
  limit: number,
  sessionId?: string | null,
): Promise<{ chats: LinkedChatSummary[]; more: boolean }> {
  const cap = Math.min(Math.max(limit, 1), 200);
  const pattern = searchPattern(query, cap > 30 ? 200 : 80);
  const phone = sessionId && SESSION_ID.test(sessionId) ? sessionId : null;
  const { rows } = await pool.query<ChatListRow>(CHAT_LIST_SQL, [pattern, cap + 1, phone]);
  const more = rows.length > cap;
  return { chats: (more ? rows.slice(0, cap) : rows).map(mapChat), more };
}

interface MessageRow {
  sender_name: string | null;
  sent_at: Date;
  hk_time: string;
  text_body: string | null;
  transcript: string | null;
  raw_type: string;
  from_me: boolean;
  has_media: boolean;
  transcript_error: string | null;
}

const CHAT_MESSAGES_SQL = `
SELECT m.sender_name, m.sent_at,
       to_char(m.sent_at AT TIME ZONE 'Asia/Hong_Kong', 'YYYY-MM-DD HH24:MI') AS hk_time,
       m.text_body, m.transcript, m.raw_type, m.from_me,
       (m.media_path IS NOT NULL) AS has_media, m.transcript_error
FROM linked_messages m
WHERE m.chat_jid = $1
  AND m.session_id = $4
  AND (
    $3::boolean OR NOT (
      m.raw_type IN ('stub', 'unknown', 'protocol')
      AND btrim(COALESCE(m.text_body, '')) = ''
      AND btrim(COALESCE(m.transcript, '')) = ''
      AND m.media_path IS NULL
    )
  )
ORDER BY m.sent_at DESC, m.id DESC
LIMIT $2`;

/**
 * One chat, newest message last. Empty protocol stubs are omitted unless
 * `includeSystem` is set (the admin shows them as a short note).
 * A missed call stays as one line. Pass `cap + 1` internally to detect older rows.
 */
export async function readLinkedChat(id: number, cap: number, includeSystem: boolean): Promise<LinkedChatRead | null> {
  if (!Number.isInteger(id) || id <= 0) return null;
  const chat = await pool.query<{
    id: unknown;
    jid: string;
    title: string | null;
    is_group: boolean;
    session_id: string;
    session_phone: string | null;
    push_name: string | null;
  }>(
    `SELECT c.id, c.jid, c.title, c.is_group, c.session_id, s.phone AS session_phone,
            (
              SELECT m.sender_name
              FROM linked_messages m
              WHERE m.chat_jid = c.jid
                AND m.session_id = c.session_id
                AND c.is_group = false
                AND m.from_me = false
                AND NULLIF(btrim(m.sender_name), '') IS NOT NULL
              ORDER BY m.sent_at DESC, m.id DESC
              LIMIT 1
            ) AS push_name
     FROM linked_chats c
     LEFT JOIN linked_sessions s ON s.id = c.session_id
     WHERE c.id = $1`,
    [id],
  );
  const row = chat.rows[0];
  if (!row) return null;
  const isGroup = Boolean(row.is_group);
  const names = displayTitle(row.title, row.push_name, isGroup, row.jid);
  const limit = Math.min(Math.max(cap, 1), 500);
  const messages = await pool.query<MessageRow>(CHAT_MESSAGES_SQL, [row.jid, limit + 1, includeSystem, row.session_id]);
  const olderOmitted = messages.rows.length > limit;
  const kept = (olderOmitted ? messages.rows.slice(0, limit) : messages.rows).reverse();
  return {
    id: num(row.id),
    title: names.title,
    safeTitle: names.safeTitle,
    isGroup,
    phoneLabel: linkedPhoneLabel(row.session_phone, row.session_id),
    olderOmitted,
    messages: kept.flatMap((message) => {
      const text = clean(message.text_body);
      const transcript = clean(message.transcript);
      const spoken = transcript && transcript !== text ? transcript : null;
      const hasMedia = Boolean(message.has_media);
      let note = mediaNote(message.raw_type, hasMedia);
      if (!note && !text && !spoken && bareStub(message.raw_type)) note = "System message";
      if (!note && !text && !spoken && !message.transcript_error) return [];
      return [{
        sender: senderLabel(Boolean(message.from_me), message.sender_name, names.title, isGroup),
        sentAt: message.sent_at,
        hkTime: message.hk_time,
        text,
        transcript: spoken,
        note,
        fromMe: Boolean(message.from_me),
        transcriptError: message.transcript_error,
      }];
    }),
  };
}

export async function linkedDeviceView(query?: string | null, sessionFilter?: string | null): Promise<{
  maxPhones: number;
  phones: {
    id: string;
    label: string;
    phone: string | null;
    phase: Phase;
    qrDataUrl: string | null;
    lastError: string | null;
  }[];
  filters: { id: string; label: string }[];
  chats: number;
  messages: number;
  chatList: {
    id: number;
    title: string;
    is_group: boolean;
    last_at: Date;
    preview: string;
    from_me: boolean;
    sender: string;
    session_id: string;
    phone_label: string;
  }[];
}> {
  const sessionId = sessionFilter && SESSION_ID.test(sessionFilter) ? sessionFilter : null;
  const counts = await pool.query(
    `SELECT
       (SELECT count(*) FROM linked_chats)::int AS chats,
       (SELECT count(*) FROM linked_messages)::int AS messages`,
  );
  const { chats } = await listLinkedChats(query ?? null, 200, sessionId);
  const liveIds = [...sessions.keys()];
  const storedPhones = await pool.query<{ id: string; phone: string | null }>(
    `SELECT s.id, s.phone
     FROM linked_sessions s
     WHERE EXISTS (SELECT 1 FROM linked_chats c WHERE c.session_id = s.id)
        OR s.id = ANY($1::text[])
     ORDER BY (s.id = 'legacy') DESC, s.created_at, s.id`,
    [liveIds],
  );
  const filters: { id: string; label: string }[] = storedPhones.rows.map((row) => ({
    id: row.id,
    label: linkedPhoneLabel(sessions.get(row.id)?.phone ?? row.phone, row.id),
  }));
  const seen = new Set(filters.map((item) => item.id));
  for (const session of sessions.values()) {
    if (seen.has(session.id)) continue;
    filters.push({ id: session.id, label: linkedPhoneLabel(session.phone, session.id) });
  }
  return {
    maxPhones: MAX_LINKED_PHONES,
    phones: [...sessions.values()].map((session) => ({
      id: session.id,
      label: linkedPhoneLabel(session.phone, session.id),
      phone: session.phone,
      phase: session.phase,
      qrDataUrl: session.phase === "qr" ? session.qrDataUrl : null,
      lastError: session.lastError,
    })),
    filters,
    chats: counts.rows[0]?.chats ?? 0,
    messages: counts.rows[0]?.messages ?? 0,
    chatList: chats.map((chat) => ({
      id: chat.id,
      title: chat.title,
      is_group: chat.isGroup,
      last_at: chat.lastAt,
      preview: chat.preview,
      from_me: chat.fromMe,
      sender: chat.sender,
      session_id: chat.sessionId,
      phone_label: chat.phoneLabel,
    })),
  };
}
