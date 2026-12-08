// Read-only WhatsApp companion ("Number A"). A linked device on the owner's
// phone. It stores history and new messages. It never sends, replies, reacts,
// or marks anything read. The Cloud API agent number is a different session
// and never reads these rows.
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  extractMessageContent,
  getContentType,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import type { Contact, WAMessage, WAMessageContent, WASocket } from "@whiskeysockets/baileys";
import { toDataURL } from "qrcode";
import { config } from "./config.ts";
import { pool } from "./db.ts";
import { transcribeAudio, transcriptionEnabled } from "./transcribe.ts";

type Phase = "connecting" | "qr" | "open" | "close";

interface Runtime {
  phase: Phase;
  qrDataUrl: string | null;
  phone: string | null;
  meJid: string | null;
  lastError: string | null;
}

const runtime: Runtime = {
  phase: "connecting",
  qrDataUrl: null,
  phone: null,
  meJid: null,
  lastError: null,
};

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
    console.error(`linked device: ${safeError(msg ?? obj)}`);
  },
};

let generation = 0;
let closeHandled = false;
let live: WASocket | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let retryDelay = 2000;

const ingestQueue: WAMessage[] = [];
let ingesting = false;
const mediaQueue: Array<() => Promise<void>> = [];
let mediaActive = 0;
const transcriptQueue: Array<() => Promise<void>> = [];
let transcribing = false;

function safeError(err: unknown): string {
  const text = err instanceof Error ? err.message : typeof err === "string" ? err : "Linked device error";
  return text.replace(/\s+/g, " ").slice(0, 200);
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
      content.buttonsResponseMessage?.selectedDisplayText ||
      content.listResponseMessage?.title ||
      content.templateButtonReplyMessage?.selectedDisplayText,
  );
}

function rawTypeOf(contentType: string | undefined, stub: number | null | undefined): string {
  if (contentType) return contentType.replace(/Message$/, "") || contentType;
  if (stub) return "stub";
  return "unknown";
}

interface SavedMedia {
  kind: "voice" | "pdf";
  mime: string;
  ext: "ogg" | "pdf";
}

function baseMime(mime: string | null | undefined): string {
  return (mime ?? "").split(";")[0].trim().toLowerCase();
}

function mediaToSave(content: WAMessageContent | null | undefined): SavedMedia | null {
  const audio = content?.audioMessage;
  if (audio) {
    const mime = baseMime(audio.mimetype) || "audio/ogg";
    const voice = Boolean(audio.ptt) || mime === "audio/ogg" || mime === "audio/opus";
    if (voice) return { kind: "voice", mime: audio.mimetype || "audio/ogg", ext: "ogg" };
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

function sealReadOnly(sock: WASocket): void {
  const refuse = (): Promise<never> => Promise.reject(new Error("Linked device is read-only"));
  const target = sock as unknown as Record<string, unknown>;
  for (const name of BLOCKED_METHODS) {
    if (name in target) target[name] = refuse;
  }
}

function enqueueMessages(messages: WAMessage[]): void {
  for (const msg of messages) ingestQueue.push(msg);
  void drainIngest();
}

async function drainIngest(): Promise<void> {
  if (ingesting) return;
  ingesting = true;
  try {
    while (ingestQueue.length) {
      const msg = ingestQueue.shift();
      if (!msg) break;
      try {
        await storeMessage(msg);
      } catch (err) {
        console.error(`linked device: ${safeError(err)}`);
      }
    }
  } finally {
    ingesting = false;
    if (ingestQueue.length) void drainIngest();
  }
}

function enqueueMedia(job: () => Promise<void>): void {
  mediaQueue.push(job);
  pumpMedia();
}

function pumpMedia(): void {
  while (mediaActive < 2 && mediaQueue.length) {
    const job = mediaQueue.shift();
    if (!job) break;
    mediaActive++;
    void job()
      .catch((err) => console.error(`linked device: ${safeError(err)}`))
      .finally(() => {
        mediaActive--;
        pumpMedia();
      });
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

async function upsertChat(jid: string, title: string | null, overwriteTitle: boolean): Promise<void> {
  if (ignoredJid(jid)) return;
  const isGroup = Boolean(isJidGroup(jid));
  const clean = title?.trim() || null;
  if (overwriteTitle && clean) {
    await pool.query(
      `INSERT INTO linked_chats (jid, title, is_group)
       VALUES ($1, $2, $3)
       ON CONFLICT (jid) DO UPDATE
         SET title = EXCLUDED.title, is_group = EXCLUDED.is_group, updated_at = now()`,
      [jid, clean, isGroup],
    );
    return;
  }
  await pool.query(
    `INSERT INTO linked_chats (jid, title, is_group)
     VALUES ($1, $2, $3)
     ON CONFLICT (jid) DO UPDATE
       SET is_group = EXCLUDED.is_group,
           title = COALESCE(linked_chats.title, EXCLUDED.title),
           updated_at = now()`,
    [jid, clean, isGroup],
  );
}

function chatLabel(chat: { name?: string | null; displayName?: string | null }): string | null {
  return clean(chat.name) || clean(chat.displayName);
}

function contactLabel(contact: Partial<Contact>): string | null {
  return clean(contact.name) || clean(contact.verifiedName) || clean(contact.notify);
}

function rememberChat(chat: { id?: string | null; name?: string | null; displayName?: string | null }): void {
  if (!chat.id) return;
  const label = chatLabel(chat);
  void upsertChat(chat.id, label, Boolean(label)).catch((err) => console.error(`linked device: ${safeError(err)}`));
}

function rememberContact(contact: Partial<Contact>): void {
  if (!contact.id) return;
  const label = contactLabel(contact);
  void upsertChat(contact.id, label, Boolean(label)).catch((err) => console.error(`linked device: ${safeError(err)}`));
}

async function storeMessage(msg: WAMessage): Promise<void> {
  const waId = msg.key.id;
  const chatJid = msg.key.remoteJid;
  if (!waId || !chatJid || ignoredJid(chatJid)) return;

  const content = extractMessageContent(msg.message) ?? undefined;
  const contentType = getContentType(content);
  if (contentType && SKIP_TYPES.has(contentType)) return;
  if (!contentType && !msg.messageStubType && !textOf(content)) return;

  const isGroup = Boolean(isJidGroup(chatJid));
  const fromMe = Boolean(msg.key.fromMe);
  const senderJid = fromMe ? runtime.meJid : isGroup ? msg.key.participant || msg.participant || null : chatJid;
  const senderName = clean(msg.pushName);
  const title = !fromMe && !isGroup ? senderName : null;
  await upsertChat(chatJid, title, false);

  const saved = mediaToSave(content);
  const inserted = await pool.query(
    `INSERT INTO linked_messages
       (wa_message_id, chat_jid, sender_jid, sender_name, sent_at, text_body, raw_type, from_me)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (wa_message_id) DO NOTHING
     RETURNING id`,
    [waId, chatJid, senderJid, senderName, sentAt(msg), textOf(content), rawTypeOf(contentType, msg.messageStubType), fromMe],
  );
  let rowId = inserted.rows[0]?.id as number | undefined;
  if (!rowId && saved) {
    const existing = await pool.query(
      `SELECT id FROM linked_messages WHERE wa_message_id = $1 AND media_path IS NULL`,
      [waId],
    );
    rowId = existing.rows[0]?.id as number | undefined;
  }
  if (rowId && saved) {
    const id = rowId;
    const media = saved;
    enqueueMedia(() => saveMedia(msg, id, chatJid, waId, media));
  }
}

async function saveMedia(msg: WAMessage, id: number, chatJid: string, waId: string, media: SavedMedia): Promise<void> {
  const rel = path.posix.join("linked", safeFilePart(chatJid), `${safeFilePart(waId)}.${media.ext}`);
  const abs = path.join(config.mediaDir, rel);
  await mkdir(path.dirname(abs), { recursive: true });
  const current = live;
  if (!current) throw new Error("linked device is not connected");
  let stream: AsyncIterable<Uint8Array>;
  try {
    stream = await downloadMediaMessage(msg, "stream", {}, {
      logger,
      reuploadRequest: (item) => current.updateMediaMessage(item),
    });
    await pipeline(stream, createWriteStream(abs));
  } catch (err) {
    await rm(abs, { force: true });
    throw err;
  }
  const { rowCount } = await pool.query(
    `UPDATE linked_messages SET media_path = $2 WHERE id = $1 AND media_path IS NULL`,
    [id, rel],
  );
  if (!rowCount) {
    await rm(abs, { force: true });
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
       SET transcript = $2, transcript_model = $3, transcript_error = NULL
       WHERE id = $1 AND transcript IS NULL`,
      [id, result.text, result.model],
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

function scheduleReconnect(gen: number, delayMs: number): void {
  if (gen !== generation) return;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    if (gen !== generation) return;
    openSocket();
  }, delayMs);
}

function handleClose(gen: number, code: number | undefined): void {
  if (gen !== generation) return;
  closeHandled = true;
  if (code === DisconnectReason.loggedOut || code === DisconnectReason.badSession) {
    // Bump first so the closed socket stops writing auth files, then delete them.
    generation++;
    const wipeGen = generation;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    runtime.phone = null;
    runtime.meJid = null;
    runtime.qrDataUrl = null;
    runtime.lastError = null;
    runtime.phase = "connecting";
    void wipeAuth().then(() => {
      if (wipeGen !== generation) return;
      openSocket();
    });
    return;
  }
  if (
    code === DisconnectReason.forbidden ||
    code === DisconnectReason.connectionReplaced ||
    code === DisconnectReason.multideviceMismatch
  ) {
    runtime.phase = "close";
    runtime.qrDataUrl = null;
    runtime.lastError =
      code === DisconnectReason.forbidden
        ? "WhatsApp rejected this linked device."
        : code === DisconnectReason.connectionReplaced
          ? "This link was replaced by another device."
          : "This linked device no longer matches the phone.";
    return;
  }
  runtime.phase = "connecting";
  runtime.qrDataUrl = null;
  const delay = code === DisconnectReason.restartRequired ? 500 : retryDelay;
  if (code !== DisconnectReason.restartRequired) retryDelay = Math.min(retryDelay * 2, 60_000);
  if (code !== DisconnectReason.restartRequired) runtime.lastError = code ? `disconnected (${code})` : "disconnected";
  scheduleReconnect(gen, delay);
}

function wire(sock: WASocket, gen: number, saveCreds: () => Promise<void>): void {
  sock.ev.on("creds.update", () => {
    if (gen !== generation) return;
    void saveCreds().catch((err) => console.error(`linked device: ${safeError(err)}`));
  });
  sock.ev.on("connection.update", (update) => {
    if (gen !== generation) return;
    void onConnection(sock, gen, update);
  });
  sock.ev.on("messaging-history.set", ({ chats, contacts, messages }) => {
    if (gen !== generation) return;
    for (const chat of chats) rememberChat(chat);
    for (const contact of contacts) rememberContact(contact);
    enqueueMessages(messages);
  });
  sock.ev.on("messages.upsert", ({ messages }) => {
    if (gen !== generation) return;
    enqueueMessages(messages);
  });
  sock.ev.on("chats.upsert", (chats) => {
    if (gen !== generation) return;
    for (const chat of chats) rememberChat(chat);
  });
  sock.ev.on("chats.update", (chats) => {
    if (gen !== generation) return;
    for (const chat of chats) rememberChat(chat);
  });
  sock.ev.on("contacts.upsert", (contacts) => {
    if (gen !== generation) return;
    for (const contact of contacts) rememberContact(contact);
  });
  sock.ev.on("contacts.update", (contacts) => {
    if (gen !== generation) return;
    for (const contact of contacts) rememberContact(contact);
  });
  sock.ev.on("groups.upsert", (groups) => {
    if (gen !== generation) return;
    for (const group of groups) {
      void upsertChat(group.id, group.subject, Boolean(group.subject)).catch((err) => {
        console.error(`linked device: ${safeError(err)}`);
      });
    }
  });
  sock.ev.on("groups.update", (groups) => {
    if (gen !== generation) return;
    for (const group of groups) {
      if (!group.id || !group.subject) continue;
      void upsertChat(group.id, group.subject, true).catch((err) => console.error(`linked device: ${safeError(err)}`));
    }
  });
}

async function onConnection(sock: WASocket, gen: number, update: { connection?: string; qr?: string; lastDisconnect?: { error?: Error } }): Promise<void> {
  if (gen !== generation) return;
  if (update.qr) {
    try {
      const showQr = runtime.phase !== "qr";
      runtime.qrDataUrl = await toDataURL(update.qr, { margin: 1, width: 280, errorCorrectionLevel: "M" });
      runtime.phase = "qr";
      runtime.phone = null;
      runtime.meJid = null;
      runtime.lastError = null;
      if (showQr) console.log("linked device: QR ready");
    } catch (err) {
      runtime.lastError = safeError(err);
    }
  }
  if (update.connection === "open") {
    retryDelay = 2000;
    runtime.phase = "open";
    runtime.qrDataUrl = null;
    runtime.lastError = null;
    console.log("linked device: session open");
    const phone = phoneOf(sock.user);
    if (phone) runtime.phone = phone;
    if (sock.user?.id) runtime.meJid = sock.user.id;
    return;
  }
  if (update.connection === "close") {
    if (live === sock) live = undefined;
    handleClose(gen, disconnectCode(update.lastDisconnect?.error));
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

function openSocket(): void {
  const gen = ++generation;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  void openSocketGen(gen);
}

async function openSocketGen(gen: number): Promise<void> {
  const previous = live;
  live = undefined;
  await retire(previous);
  if (gen !== generation) return;
  runtime.qrDataUrl = null;
  runtime.phase = "connecting";
  closeHandled = false;
  try {
    await mkdir(config.linkedAuthDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(config.linkedAuthDir);
    if (gen !== generation) return;
    const phone = phoneOf(state.creds.me);
    if (phone) runtime.phone = phone;
    if (state.creds.me?.id) runtime.meJid = state.creds.me.id;
    const sock = makeWASocket({
      auth: state,
      logger,
      // The library otherwise marks the companion online and sends active
      // delivery receipts. Read receipts are readMessages, which is sealed off.
      markOnlineOnConnect: false,
      // Recent history is what a linked device is pushed. Do not request the full archive.
      syncFullHistory: false,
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
    if (gen !== generation) {
      await retire(sock);
      return;
    }
    live = sock;
    wire(sock, gen, saveCreds);
    await sock.connect();
  } catch (err) {
    // A close event already decided whether to reconnect. connect() rejects
    // for that same close, including the restart WhatsApp asks for after a scan.
    if (gen !== generation || closeHandled) return;
    runtime.phase = "close";
    runtime.lastError = safeError(err);
    console.error(`linked device: ${runtime.lastError}`);
    scheduleReconnect(gen, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 60_000);
  }
}

/** Start the companion. Failures stay in this session and do not stop the Cloud API agent. */
export function startLinkedDevice(): void {
  openSocket();
}

async function wipeAuth(): Promise<void> {
  await rm(config.linkedAuthDir, { recursive: true, force: true });
  await new Promise((resolve) => setTimeout(resolve, 200));
  await rm(config.linkedAuthDir, { recursive: true, force: true });
}

/** Log out this companion only, then offer a fresh QR. Does not touch the Cloud API numbers. */
export async function disconnectLinkedDevice(): Promise<void> {
  generation++;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  const current = live;
  live = undefined;
  runtime.qrDataUrl = null;
  runtime.phone = null;
  runtime.meJid = null;
  runtime.lastError = null;
  runtime.phase = "connecting";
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
  await wipeAuth();
  retryDelay = 2000;
  openSocket();
}

export async function linkedDeviceView(): Promise<{
  phase: Phase;
  qrDataUrl: string | null;
  phone: string | null;
  lastError: string | null;
  chats: number;
  messages: number;
  recent: {
    chat_jid: string;
    chat_title: string | null;
    is_group: boolean | null;
    sender_jid: string | null;
    sender_name: string | null;
    sent_at: Date;
    text_body: string | null;
    transcript: string | null;
    raw_type: string;
    from_me: boolean;
    has_media: boolean;
  }[];
}> {
  const counts = await pool.query(
    `SELECT
       (SELECT count(*) FROM linked_chats)::int AS chats,
       (SELECT count(*) FROM linked_messages)::int AS messages`,
  );
  const recent = await pool.query(
    `SELECT m.chat_jid, c.title AS chat_title, c.is_group, m.sender_jid, m.sender_name, m.sent_at,
            left(m.text_body, 400) AS text_body, left(m.transcript, 400) AS transcript,
            m.raw_type, m.from_me, (m.media_path IS NOT NULL) AS has_media
     FROM linked_messages m
     LEFT JOIN linked_chats c ON c.jid = m.chat_jid
     ORDER BY m.sent_at DESC, m.id DESC
     LIMIT 40`,
  );
  return {
    phase: runtime.phase,
    qrDataUrl: runtime.phase === "qr" ? runtime.qrDataUrl : null,
    phone: runtime.phone,
    lastError: runtime.lastError,
    chats: counts.rows[0]?.chats ?? 0,
    messages: counts.rows[0]?.messages ?? 0,
    recent: recent.rows,
  };
}
