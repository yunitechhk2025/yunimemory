import { readWikiVideo, saveNumberAMedia } from "./number-a-media.ts";
import { isNumberADevice, numberADigits, numberASession } from "./number-a.ts";
import { notifyChats } from "./admin/chat-updates.ts";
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
import { mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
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
import type { Contact, SignalKeyStore, WAMessage, WAMessageContent, WASocket } from "@whiskeysockets/baileys";
import { toDataURL } from "qrcode";
import { config } from "./config.ts";
import { pool } from "./db.ts";
import { sendLinkedPhoneLogoutMail } from "./google.ts";
import { canScreenMedia, MAX_LOCAL_MEDIA_BYTES, screenMedia, unavailableMediaMessage } from "./local-media.ts";
import { transcribeAudio, transcriptionEnabled } from "./transcribe.ts";
import { redactSensitive, UNSCREENED_ATTACHMENT } from "./sensitive.ts";

type Phase = "connecting" | "qr" | "open" | "close";

/** Practical cap so a bug cannot open unlimited WhatsApp sockets. */
export const MAX_LINKED_PHONES = 5;

/** One on-demand history page per chat. This is not a loop back to the start of the thread. */
const HISTORY_PER_CHAT = 300;
/** Most recent known chats. Each gets one request, then the sync stops. */
const HISTORY_CHAT_CAP = 300;
/** Quiet period after the phone stops delivering history, before the result is counted. */
const SYNC_QUIET_MS = 6000;
const SYNC_MAX_WAIT_MS = 40000;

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
  /** Manual history sync is in progress. Does not log the phone out. */
  syncing: boolean;
  /** Chat upserts started during a manual sync, so the result waits for titles. */
  syncInflight: number;
  /** Debounced pass that folds @lid chats into the phone-number chat. */
  foldTimer?: ReturnType<typeof setTimeout>;
  /** This phone's auth key store, used to ask again for the whole contact list. */
  authKeys?: SignalKeyStore;
  /** Whole contact list already requested since this process started. */
  contactsRequested: boolean;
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
      if (id !== numberASession) console.error(`linked device ${id}: ${safeError(msg ?? obj)}`);
    },
  };
  return logger;
}

/** In-memory media checks started in the receive handler, keyed by session and message id. */
const pendingDownloads = new Map<string, Promise<string>>();
const MEDIA_PARALLEL = 4;
let mediaActive = 0;
const mediaWaiters: Array<() => void> = [];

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
    syncing: false,
    syncInflight: 0,
    contactsRequested: false,
  };
}

function safeError(err: unknown): string {
  const text = err instanceof Error ? err.message : typeof err === "string" ? err : "Linked device error";
  return redactSensitive(text).replace(/https?:\/\/\S+/gi, "[url]").replace(/\s+/g, " ").slice(0, 200);
}

function logLinked(id: string, err: unknown): void {
  console.error(`linked device ${id}: ${safeError(err)}`);
}

export function disconnectCode(err: unknown): number | undefined {
  if (!err || typeof err !== "object" || !("output" in err)) return undefined;
  const code = (err as { output?: { statusCode?: number } }).output?.statusCode;
  return typeof code === "number" ? code : undefined;
}

function phoneFromJid(jid: string | undefined | null): string | null {
  if (!jid) return null;
  const lower = jid.toLowerCase();
  if (!lower.endsWith("@s.whatsapp.net") && !lower.endsWith("@c.us")) return null;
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
  return trimmed ? redactSensitive(trimmed) : null;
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

function linkedMedia(content: WAMessageContent | undefined): { kind: string; mime: string | null } | null {
  if (content?.imageMessage) return { kind: "image", mime: content.imageMessage.mimetype ?? null };
  if (content?.audioMessage) return { kind: "audio", mime: content.audioMessage.mimetype ?? null };
  if (content?.documentMessage) return { kind: "document", mime: content.documentMessage.mimetype ?? null };
  if (content?.videoMessage || content?.stickerMessage) return { kind: "unsupported", mime: null };
  return null;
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

export function sealReadOnly(sock: WASocket): void {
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
 * Live text is queued on its own. Supported media is screened here, on the socket that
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

function takeDownload(sessionId: string, waId: string): Promise<string> | undefined {
  const key = downloadKey(sessionId, waId);
  const job = pendingDownloads.get(key);
  if (job) pendingDownloads.delete(key);
  return job;
}

function dropSessionDownloads(sessionId: string): void {
  const prefix = `${sessionId}:`;
  for (const key of pendingDownloads.keys()) {
    if (!key.startsWith(prefix)) continue;
    pendingDownloads.delete(key);
  }
}

function startMediaDownloads(session: Session, sock: WASocket, messages: WAMessage[]): void {
  let ready: Promise<void> | undefined;
  for (const msg of messages) {
    const waId = msg.key.id;
    const chatJid = msg.key.remoteJid;
    if (!waId || !chatJid || ignoredJid(chatJid)) continue;
    const media = linkedMedia(extractMessageContent(msg.message) ?? undefined);
    if (!media || !(canScreenMedia(media.kind) || media.kind === "audio")) continue;
    const key = downloadKey(session.id, waId);
    if (pendingDownloads.has(key)) continue;
    ready ??= sock.refreshMediaConn().then(() => undefined, () => undefined);
    const job = ready.then(() => withMediaSlot(() => readLinkedMedia(sock, session.id, msg, media)));
    pendingDownloads.set(key, job);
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

/** Hold syncInflight across a manual history sync so the result waits for titles. */
async function duringSync<T>(session: Session, fn: () => Promise<T>): Promise<T> {
  const track = session.syncing;
  if (track) session.syncInflight++;
  try {
    return await fn();
  } finally {
    if (track) session.syncInflight--;
  }
}

interface ChatIdentity {
  /** Name saved in WhatsApp (Baileys contact.name / contactAction fullName). */
  savedName?: string | null;
  verifiedName?: string | null;
  /** Profile name: contact.notify or a message push name. */
  notifyName?: string | null;
  phoneDigits?: string | null;
  /** A history label whose source we cannot tell apart from the push name. */
  extraNames?: Array<string | null | undefined>;
  /** Group subject. Replaces the group title. */
  subject?: string | null;
}

function identityNames(identity: ChatIdentity): string[] {
  const values = [
    identity.savedName,
    identity.verifiedName,
    identity.notifyName,
    identity.subject,
    ...(identity.extraNames ?? []),
  ];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const name = named(value);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= 12) break;
  }
  return out;
}

function digitsOrNull(value: string | null | undefined): string | null {
  return value && /^[0-9]{6,20}$/.test(value) ? value : null;
}

/**
 * Store every name we actually received. A later push name must not erase a
 * saved name, and a shorter name must not replace a longer one that contains it.
 * WhatsApp does not send the phone address book as its own field: `name` is the
 * name saved in WhatsApp when a contact sync includes it.
 */
async function rememberIdentity(session: Session, jid: string, identity: ChatIdentity): Promise<void> {
  if (session.removed || ignoredJid(jid)) return;
  await duringSync(session, async () => {
    const isGroup = Boolean(isJidGroup(jid));
    const names = identityNames(identity);
    const saved = isGroup ? null : named(identity.savedName);
    const verified = isGroup ? null : named(identity.verifiedName);
    const notify = isGroup ? null : named(identity.notifyName);
    const phone = isGroup ? null : digitsOrNull(identity.phoneDigits);
    const subject = isGroup ? named(identity.subject) : null;
    const title = subject ?? names[0] ?? (phone ? `+${phone}` : null);
    await pool.query(
      `INSERT INTO linked_chats
         (session_id, jid, title, is_group, saved_name, verified_name, notify_name, phone_digits, names)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[])
       ON CONFLICT (session_id, jid) DO UPDATE SET
         is_group = EXCLUDED.is_group,
         saved_name = CASE
           WHEN EXCLUDED.is_group THEN linked_chats.saved_name
           WHEN EXCLUDED.saved_name IS NULL THEN linked_chats.saved_name
           WHEN linked_chats.saved_name IS NULL THEN EXCLUDED.saved_name
           WHEN strpos(lower(linked_chats.saved_name), lower(EXCLUDED.saved_name)) > 0
                AND char_length(linked_chats.saved_name) >= char_length(EXCLUDED.saved_name)
             THEN linked_chats.saved_name
           ELSE EXCLUDED.saved_name
         END,
         verified_name = CASE
           WHEN EXCLUDED.is_group THEN linked_chats.verified_name
           ELSE COALESCE(EXCLUDED.verified_name, linked_chats.verified_name)
         END,
         notify_name = CASE
           WHEN EXCLUDED.is_group THEN linked_chats.notify_name
           ELSE COALESCE(EXCLUDED.notify_name, linked_chats.notify_name)
         END,
         phone_digits = CASE
           WHEN EXCLUDED.is_group THEN linked_chats.phone_digits
           ELSE COALESCE(EXCLUDED.phone_digits, linked_chats.phone_digits)
         END,
         names = COALESCE((
           SELECT array_agg(n ORDER BY n)
           FROM (
             SELECT DISTINCT btrim(x) AS n
             FROM unnest(COALESCE(linked_chats.names, '{}') || COALESCE(EXCLUDED.names, '{}')) AS x
             WHERE btrim(x) <> ''
             LIMIT 24
           ) capped
         ), '{}'),
         title = CASE
           WHEN EXCLUDED.is_group THEN COALESCE(EXCLUDED.title, linked_chats.title)
           ELSE COALESCE(
             CASE
               WHEN EXCLUDED.saved_name IS NULL THEN linked_chats.saved_name
               WHEN linked_chats.saved_name IS NULL THEN EXCLUDED.saved_name
               WHEN strpos(lower(linked_chats.saved_name), lower(EXCLUDED.saved_name)) > 0
                    AND char_length(linked_chats.saved_name) >= char_length(EXCLUDED.saved_name)
                 THEN linked_chats.saved_name
               ELSE EXCLUDED.saved_name
             END,
             COALESCE(EXCLUDED.verified_name, linked_chats.verified_name),
             CASE
               WHEN linked_chats.title IS NOT NULL
                AND EXCLUDED.notify_name IS NOT NULL
                AND linked_chats.title !~* '@(lid|s\\.whatsapp\\.net|g\\.us|c\\.us|newsletter|broadcast)$'
                AND strpos(lower(linked_chats.title), lower(EXCLUDED.notify_name)) > 0
                AND char_length(linked_chats.title) > char_length(EXCLUDED.notify_name)
               THEN linked_chats.title
             END,
             COALESCE(EXCLUDED.notify_name, linked_chats.notify_name),
             linked_chats.title,
             EXCLUDED.title
           )
         END,
         updated_at = now()`,
      [session.id, jid, title, isGroup, saved, verified, notify, phone, names],
    );
  });
}

/** sessionId + alias jid → phone jid already folded in this process. */
const aliasToCanonical = new Map<string, string>();

function aliasKey(sessionId: string, aliasJid: string): string {
  return `${sessionId}\0${aliasJid}`;
}

function isLidJid(jid: string): boolean {
  return jid.toLowerCase().endsWith("@lid");
}

/** Bare phone jid. A device suffix (`:0`) is the same person. */
function barePnJid(jid: string | null | undefined): string | null {
  const digits = phoneFromJid(jid);
  return digits ? `${digits}@s.whatsapp.net` : null;
}

/**
 * WhatsApp stores one person as a phone jid and a hidden @lid.
 * Keep the phone jid. The other address is the alias.
 */
function canonicalPair(a: string, b: string): { canonical: string; alias: string } | null {
  const pa = barePnJid(a);
  const pb = barePnJid(b);
  if (pa && isLidJid(b)) return { canonical: pa, alias: b };
  if (pb && isLidJid(a)) return { canonical: pb, alias: a };
  if (pa && pb && pa === pb && a !== b) return { canonical: pa, alias: a === pa ? b : a };
  if (pa && a !== pa) return { canonical: pa, alias: a };
  if (pb && b !== pb) return { canonical: pb, alias: b };
  return null;
}

/**
 * Move one address onto the phone-number chat and delete the extra row.
 * Messages stay. A later event for the alias is stored on the phone chat.
 */
async function foldChat(sessionId: string, aliasJid: string, canonicalJid: string): Promise<boolean> {
  if (!sessionId || !aliasJid || !canonicalJid || aliasJid === canonicalJid) return false;
  const key = aliasKey(sessionId, aliasJid);
  if (aliasToCanonical.get(key) === canonicalJid) return false;
  const digits = phoneFromJid(canonicalJid);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO linked_jid_aliases (session_id, alias_jid, canonical_jid)
       VALUES ($1, $2, $3)
       ON CONFLICT (session_id, alias_jid) DO UPDATE
         SET canonical_jid = EXCLUDED.canonical_jid`,
      [sessionId, aliasJid, canonicalJid],
    );
    await client.query(
      `INSERT INTO linked_chats
         (session_id, jid, title, is_group, saved_name, verified_name, notify_name, phone_digits, names)
       SELECT session_id, $3, title, false, saved_name, verified_name, notify_name,
              COALESCE(phone_digits, $4), names
       FROM linked_chats
       WHERE session_id = $1 AND jid = $2
       ON CONFLICT (session_id, jid) DO UPDATE SET
         saved_name = COALESCE(linked_chats.saved_name, EXCLUDED.saved_name),
         verified_name = COALESCE(linked_chats.verified_name, EXCLUDED.verified_name),
         notify_name = COALESCE(linked_chats.notify_name, EXCLUDED.notify_name),
         phone_digits = COALESCE(linked_chats.phone_digits, EXCLUDED.phone_digits),
         names = COALESCE((
           SELECT array_agg(n ORDER BY n)
           FROM (
             SELECT DISTINCT btrim(x) AS n
             FROM unnest(COALESCE(linked_chats.names, '{}') || COALESCE(EXCLUDED.names, '{}')) AS x
             WHERE btrim(x) <> ''
             LIMIT 24
           ) capped
         ), '{}'),
         title = COALESCE(
           NULLIF(linked_chats.saved_name, ''),
           NULLIF(EXCLUDED.saved_name, ''),
           CASE
             WHEN linked_chats.title !~* '@(lid|s\\.whatsapp\\.net|g\\.us|c\\.us|newsletter|broadcast)$'
             THEN linked_chats.title
           END,
           CASE
             WHEN EXCLUDED.title !~* '@(lid|s\\.whatsapp\\.net|g\\.us|c\\.us|newsletter|broadcast)$'
             THEN EXCLUDED.title
           END,
           linked_chats.title,
           EXCLUDED.title
         ),
         updated_at = now()`,
      [sessionId, aliasJid, canonicalJid, digits],
    );
    await client.query(
      `INSERT INTO linked_chats (session_id, jid, title, is_group, phone_digits)
       VALUES ($1, $2, NULL, false, $3)
       ON CONFLICT (session_id, jid) DO UPDATE
         SET phone_digits = COALESCE(linked_chats.phone_digits, EXCLUDED.phone_digits)`,
      [sessionId, canonicalJid, digits],
    );
    await client.query(
      `UPDATE linked_messages SET chat_jid = $3 WHERE session_id = $1 AND chat_jid = $2`,
      [sessionId, aliasJid, canonicalJid],
    );
    await client.query(
      `UPDATE linked_messages SET sender_jid = $3 WHERE session_id = $1 AND sender_jid = $2`,
      [sessionId, aliasJid, canonicalJid],
    );
    await client.query(`DELETE FROM linked_chats WHERE session_id = $1 AND jid = $2`, [sessionId, aliasJid]);
    await client.query("COMMIT");
    aliasToCanonical.set(key, canonicalJid);
    return true;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function lookupAlias(sessionId: string, jid: string): Promise<string | null> {
  const known = aliasToCanonical.get(aliasKey(sessionId, jid));
  if (known) return known;
  const { rows } = await pool.query<{ canonical_jid: string }>(
    `SELECT canonical_jid FROM linked_jid_aliases WHERE session_id = $1 AND alias_jid = $2`,
    [sessionId, jid],
  );
  const canonical = rows[0]?.canonical_jid ?? null;
  if (canonical) aliasToCanonical.set(aliasKey(sessionId, jid), canonical);
  return canonical;
}

/** Store a 1:1 message on the phone jid when WhatsApp also sent the @lid. */
async function resolveChatJid(session: Session, remote: string, alt?: string | null): Promise<string> {
  if (isJidGroup(remote)) return remote;
  const pair = alt && !ignoredJid(alt) ? canonicalPair(remote, alt) : null;
  if (pair) {
    await foldChat(session.id, pair.alias, pair.canonical);
    return pair.canonical;
  }
  const bare = barePnJid(remote);
  if (bare && bare !== remote) {
    await foldChat(session.id, remote, bare);
    return bare;
  }
  if (isLidJid(remote)) {
    const known = await lookupAlias(session.id, remote);
    if (known) return known;
    const sock = session.live;
    let pn: string | null = null;
    try {
      pn = sock ? await sock.signalRepository.lidMapping.getPNForLID(remote) : null;
    } catch {
      pn = null;
    }
    const mapped = barePnJid(pn);
    if (mapped) {
      await foldChat(session.id, remote, mapped);
      return mapped;
    }
  }
  return bare ?? remote;
}

/**
 * Same display name, one @lid and one phone jid, last message in the same
 * minute: one person split across WhatsApp's two addresses.
 */
async function foldStoredDuplicates(): Promise<void> {
  const { rows } = await pool.query<{ session_id: string; alias_jid: string; canonical_jid: string }>(
    `SELECT session_id, jid AS alias_jid,
            regexp_replace(jid, ':[0-9]+@s\\.whatsapp\\.net$', '@s.whatsapp.net') AS canonical_jid
     FROM linked_chats
     WHERE jid ~ ':[0-9]+@s\\.whatsapp\\.net$'
     UNION
     SELECT a.session_id, a.alias_jid, a.canonical_jid
     FROM linked_jid_aliases a
     JOIN linked_chats c ON c.session_id = a.session_id AND c.jid = a.alias_jid
     UNION
     SELECT lid.session_id, lid.jid, pn.jid
     FROM linked_chats lid
     JOIN linked_chats pn
       ON pn.session_id = lid.session_id
      AND pn.is_group = false
      AND lid.is_group = false
      AND lid.jid ~* '@lid$'
      AND pn.jid ~* '@s\\.whatsapp\\.net$'
      AND btrim(COALESCE(lid.title, '')) <> ''
      AND lower(btrim(lid.title)) = lower(btrim(pn.title))
      AND (
        SELECT count(*)
        FROM linked_chats other
        WHERE other.session_id = lid.session_id
          AND other.is_group = false
          AND other.jid ~* '@s\\.whatsapp\\.net$'
          AND lower(btrim(COALESCE(other.title, ''))) = lower(btrim(lid.title))
      ) = 1
      AND (
        SELECT to_char(m.sent_at AT TIME ZONE 'Asia/Hong_Kong', 'YYYY-MM-DD HH24:MI')
        FROM linked_messages m
        WHERE m.session_id = lid.session_id AND m.chat_jid = lid.jid
        ORDER BY m.sent_at DESC, m.id DESC
        LIMIT 1
      ) = (
        SELECT to_char(m.sent_at AT TIME ZONE 'Asia/Hong_Kong', 'YYYY-MM-DD HH24:MI')
        FROM linked_messages m
        WHERE m.session_id = pn.session_id AND m.chat_jid = pn.jid
        ORDER BY m.sent_at DESC, m.id DESC
        LIMIT 1
      )`,
  );
  let merged = 0;
  for (const row of rows) {
    if (row.session_id === numberASession) continue;
    if (await foldChat(row.session_id, row.alias_jid, row.canonical_jid)) merged++;
  }
  if (merged) console.log(`linked device: merged ${merged} duplicate chats`);
}

/**
 * The same phone scanned again gets a new session id. The old link is gone,
 * but its chats stay, so every contact would show twice. Move the old link's
 * chats and messages onto the open session for that number.
 */
async function absorbOldLinks(session: Session): Promise<void> {
  const phone = session.phone;
  if (!phone || session.removed) return;
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM linked_sessions WHERE phone = $1 AND id <> $2`,
    [phone, session.id],
  );
  for (const { id: oldId } of rows) {
    const other = sessions.get(oldId);
    if (other && !other.removed && other.phase !== "close") continue;
    const moved = await absorbSession(oldId, session.id);
    if (moved) console.log(`linked device ${session.id}: merged ${moved} chats from an older link of the same phone`);
  }
}

async function absorbSession(fromId: string, intoId: string): Promise<number> {
  if (fromId === numberASession || intoId === numberASession) return 0;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const chats = await client.query(
      `INSERT INTO linked_chats
         (session_id, jid, title, is_group, saved_name, verified_name, notify_name, phone_digits, names)
       SELECT $2, jid, title, is_group, saved_name, verified_name, notify_name, phone_digits, names
       FROM linked_chats
       WHERE session_id = $1
       ON CONFLICT (session_id, jid) DO UPDATE SET
         saved_name = COALESCE(linked_chats.saved_name, EXCLUDED.saved_name),
         verified_name = COALESCE(linked_chats.verified_name, EXCLUDED.verified_name),
         notify_name = COALESCE(linked_chats.notify_name, EXCLUDED.notify_name),
         phone_digits = COALESCE(linked_chats.phone_digits, EXCLUDED.phone_digits),
         names = COALESCE((
           SELECT array_agg(n ORDER BY n)
           FROM (
             SELECT DISTINCT btrim(x) AS n
             FROM unnest(COALESCE(linked_chats.names, '{}') || COALESCE(EXCLUDED.names, '{}')) AS x
             WHERE btrim(x) <> ''
             LIMIT 24
           ) capped
         ), '{}'),
         title = COALESCE(
           CASE
             WHEN linked_chats.title !~* '@(lid|s\\.whatsapp\\.net|g\\.us|c\\.us|newsletter|broadcast)$'
             THEN linked_chats.title
           END,
           CASE
             WHEN EXCLUDED.title !~* '@(lid|s\\.whatsapp\\.net|g\\.us|c\\.us|newsletter|broadcast)$'
             THEN EXCLUDED.title
           END,
           linked_chats.title,
           EXCLUDED.title
         )`,
      [fromId, intoId],
    );
    // A message both links stored: keep the new row, fill media and transcript from the old one.
    await client.query(
      `UPDATE linked_messages dst
       SET media_path = COALESCE(dst.media_path, src.media_path),
           transcript = COALESCE(dst.transcript, src.transcript),
           transcript_model = COALESCE(dst.transcript_model, src.transcript_model),
           transcript_error = CASE WHEN COALESCE(dst.transcript, src.transcript) IS NOT NULL THEN NULL
                                   ELSE COALESCE(dst.transcript_error, src.transcript_error) END
       FROM linked_messages src
       WHERE src.session_id = $1 AND dst.session_id = $2 AND dst.wa_message_id = src.wa_message_id`,
      [fromId, intoId],
    );
    await client.query(
      `DELETE FROM linked_messages src
       USING linked_messages dst
       WHERE src.session_id = $1 AND dst.session_id = $2 AND dst.wa_message_id = src.wa_message_id`,
      [fromId, intoId],
    );
    await client.query(`UPDATE linked_messages SET session_id = $2 WHERE session_id = $1`, [fromId, intoId]);
    await client.query(
      `INSERT INTO linked_jid_aliases (session_id, alias_jid, canonical_jid)
       SELECT $2, alias_jid, canonical_jid FROM linked_jid_aliases WHERE session_id = $1
       ON CONFLICT (session_id, alias_jid) DO NOTHING`,
      [fromId, intoId],
    );
    await client.query(`DELETE FROM linked_jid_aliases WHERE session_id = $1`, [fromId]);
    await client.query(`DELETE FROM linked_chats WHERE session_id = $1`, [fromId]);
    await client.query("COMMIT");
    return chats.rowCount ?? 0;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** Ask the open phone which @lid belongs to which phone number, then fold those rows. */
async function foldLidMappings(session: Session): Promise<void> {
  const sock = session.live;
  if (!sock || session.removed) return;
  const { rows } = await pool.query<{ jid: string }>(
    `SELECT jid FROM linked_chats
     WHERE session_id = $1 AND is_group = false AND jid ~* '@lid$'`,
    [session.id],
  );
  let merged = 0;
  for (const row of rows) {
    if (session.removed || session.live !== sock) return;
    let pn: string | null = null;
    try {
      pn = await sock.signalRepository.lidMapping.getPNForLID(row.jid);
    } catch {
      pn = null;
    }
    const canonical = barePnJid(pn);
    if (!canonical) continue;
    if (await foldChat(session.id, row.jid, canonical)) merged++;
  }
  if (merged) console.log(`linked device ${session.id}: merged ${merged} duplicate chats`);
}

function scheduleFold(session: Session): void {
  if (session.foldTimer) clearTimeout(session.foldTimer);
  session.foldTimer = setTimeout(() => {
    session.foldTimer = undefined;
    if (session.removed) return;
    void foldLidMappings(session).catch((err) => logLinked(session.id, err));
  }, 3000);
}

/** Copy names, then keep one chat when the two addresses are the same person. */
async function mergeChatIdentity(session: Session, intoJid: string, fromJid: string): Promise<void> {
  if (session.removed || !intoJid || !fromJid || intoJid === fromJid) return;
  if (ignoredJid(intoJid) || ignoredJid(fromJid) || isJidGroup(intoJid) || isJidGroup(fromJid)) return;
  const pair = canonicalPair(intoJid, fromJid);
  if (pair) {
    await foldChat(session.id, pair.alias, pair.canonical);
    return;
  }
  await duringSync(session, () => pool.query(
    `UPDATE linked_chats dst
     SET
       saved_name = CASE
         WHEN dst.saved_name IS NULL THEN src.saved_name
         WHEN src.saved_name IS NULL THEN dst.saved_name
         WHEN strpos(lower(dst.saved_name), lower(src.saved_name)) > 0
              AND char_length(dst.saved_name) >= char_length(src.saved_name)
           THEN dst.saved_name
         ELSE src.saved_name
       END,
       verified_name = COALESCE(dst.verified_name, src.verified_name),
       notify_name = COALESCE(dst.notify_name, src.notify_name),
       phone_digits = COALESCE(dst.phone_digits, src.phone_digits),
       names = COALESCE((
         SELECT array_agg(n ORDER BY n)
         FROM (
           SELECT DISTINCT btrim(x) AS n
           FROM unnest(COALESCE(dst.names, '{}') || COALESCE(src.names, '{}')) AS x
           WHERE btrim(x) <> ''
           LIMIT 24
         ) capped
       ), '{}'),
       title = COALESCE(
         CASE
           WHEN dst.saved_name IS NULL THEN src.saved_name
           WHEN src.saved_name IS NULL THEN dst.saved_name
           WHEN strpos(lower(dst.saved_name), lower(src.saved_name)) > 0
                AND char_length(dst.saved_name) >= char_length(src.saved_name)
             THEN dst.saved_name
           ELSE src.saved_name
         END,
         COALESCE(dst.verified_name, src.verified_name),
         COALESCE(dst.notify_name, src.notify_name),
         CASE
           WHEN dst.title !~* '@(lid|s\\.whatsapp\\.net|g\\.us|c\\.us|newsletter|broadcast)$' THEN dst.title
         END,
         CASE
           WHEN src.title !~* '@(lid|s\\.whatsapp\\.net|g\\.us|c\\.us|newsletter|broadcast)$' THEN src.title
         END,
         dst.title
       ),
       updated_at = now()
     FROM linked_chats src
     WHERE dst.session_id = $1
       AND src.session_id = $1
       AND dst.jid = $2
       AND src.jid = $3`,
    [session.id, intoJid, fromJid],
  ));
}

function rememberChat(session: Session, chat: {
  id?: string | null;
  name?: string | null;
  displayName?: string | null;
  username?: string | null;
  pnJid?: string | null;
}): void {
  if (!chat.id || session.removed) return;
  const label = clean(chat.displayName) || clean(chat.name) || clean(chat.username);
  const phone = phoneFromJid(chat.pnJid) ?? phoneFromJid(chat.id);
  void duringSync(session, async () => {
    await rememberIdentity(session, chat.id!, {
      extraNames: label ? [label] : [],
      phoneDigits: phone,
    });
    if (chat.pnJid && chat.pnJid !== chat.id) {
      await rememberIdentity(session, chat.pnJid, {
        extraNames: label ? [label] : [],
        phoneDigits: phone,
      });
      await mergeChatIdentity(session, chat.id!, chat.pnJid);
      await mergeChatIdentity(session, chat.pnJid, chat.id!);
    }
  }).catch((err) => logLinked(session.id, err));
}

function rememberContact(session: Session, contact: Partial<Contact>): void {
  if (!contact.id || session.removed) return;
  void duringSync(session, async () => {
    const identity: ChatIdentity = {
      savedName: contact.name,
      verifiedName: contact.verifiedName,
      notifyName: contact.notify,
      phoneDigits: phoneFromJid(contact.phoneNumber) ?? phoneFromJid(contact.id),
      extraNames: contact.username ? [contact.username] : [],
    };
    const ids = new Set<string>([contact.id!]);
    if (contact.phoneNumber) ids.add(contact.phoneNumber);
    if (contact.lid) ids.add(contact.lid);
    const list = [...ids].filter((id) => !ignoredJid(id));
    for (const id of list) await rememberIdentity(session, id, identity);
    const people = list.filter((id) => !isJidGroup(id));
    for (let i = 1; i < people.length; i++) {
      await mergeChatIdentity(session, people[0], people[i]);
      await mergeChatIdentity(session, people[i], people[0]);
    }
  }).catch((err) => logLinked(session.id, err));
}

async function storeMessage(session: Session, msg: WAMessage, source?: WASocket, current?: () => boolean): Promise<void> {
  const waId = msg.key.id;
  const rawJid = msg.key.remoteJid;
  const download = waId && !source ? takeDownload(session.id, waId) : undefined;
  if (!waId || !rawJid || ignoredJid(rawJid) || session.removed) {
    return;
  }
  const chatJid = await resolveChatJid(session, rawJid, msg.key.remoteJidAlt);
  if (source && (isNumberADevice(chatJid) || !isNumberADevice(source.user?.id))) return;

  const content = extractMessageContent(msg.message) ?? undefined;
  const contentType = getContentType(content);
  if (contentType && SKIP_TYPES.has(contentType)) {
    return;
  }
  if (!contentType && !msg.messageStubType && !textOf(content)) {
    return;
  }

  const isGroup = Boolean(isJidGroup(chatJid));
  const fromMe = Boolean(msg.key.fromMe);
  const senderJid = fromMe ? session.meJid : isGroup ? msg.key.participant || msg.participant || null : chatJid;
  const senderName = clean(msg.pushName);
  await rememberIdentity(session, chatJid, {
    notifyName: !fromMe && !isGroup ? senderName : null,
    verifiedName: source && !fromMe ? named(msg.verifiedBizName) : null,
    phoneDigits: phoneFromJid(chatJid),
  });

  if (current && !current()) return;
  const inserted = await pool.query(
    `INSERT INTO linked_messages
       (session_id, wa_message_id, chat_jid, sender_jid, sender_name, sent_at, text_body, raw_type, from_me)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (session_id, wa_message_id) DO NOTHING
     RETURNING id`,
    [session.id, waId, chatJid, senderJid, senderName, sentAt(msg), textOf(content), rawTypeOf(contentType, msg.messageStubType), fromMe],
  );
  const id = inserted.rows[0]?.id;
  if (id && session.id === numberASession) notifyChats();
  if (source && current && content?.videoMessage) {
    void withMediaSlot(() => readWikiVideo(source,msg,chatJid,current))
      .catch(() => console.error("Number A video analysis unavailable"));
    return;
  }
  const media = linkedMedia(content);
  if (source && current && media && (media.kind === "image" || media.kind === "audio")) {
    const claim = await pool.query(
      `UPDATE linked_messages m SET media_state='pending', media_attempt_at=now(), media_error=NULL
       FROM linked_sessions s WHERE s.id=m.session_id AND s.phone=$1 AND m.session_id=$2
         AND m.wa_message_id=$3 AND m.chat_jid=$4 AND m.from_me=$5 AND m.raw_type=$6
         AND m.media_path IS NULL AND (m.media_attempt_at IS NULL OR (m.media_state IN ('failed','preview') AND m.media_attempt_at<now()-interval '1 minute') OR m.media_attempt_at<now()-interval '5 minutes')
       RETURNING m.id`, [numberADigits,numberASession,waId,chatJid,fromMe,media.kind]);
    const target = claim.rows[0]?.id;
    if (target) void withMediaSlot(() => saveNumberAMedia(source,msg,target,media.kind,textOf(content),current))
      .catch(() => console.error("Number A media storage unavailable"));
    return;
  }
  if (id && media) {
    const result = source && canScreenMedia(media.kind)
      ? withMediaSlot(() => readLinkedMedia(source, session.id, msg, media))
      : download ?? Promise.resolve(unavailableMediaMessage(media.kind));
    void result.then(async (screened) => {
      if (session.removed) return;
      await pool.query(
        "UPDATE linked_messages SET text_body = concat_ws(chr(10), text_body, $2::text) WHERE id = $1 AND session_id = $3",
        [id, screened, session.id],
      );
      if (session.id === numberASession) notifyChats();
    }).catch((err) => logLinked(session.id, err));
  }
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

async function readLinkedMedia(
  sock: WASocket,
  sessionId: string,
  msg: WAMessage,
  media: { kind: string; mime: string | null },
): Promise<string> {
  try {
    if (media.kind === "audio" && !(await transcriptionEnabled())) return unavailableMediaMessage(media.kind);
    const stream = await sock.downloadMediaMessage(msg, "stream", {}, mediaContext(sock, sessionId));
    const timeout = setTimeout(() => stream.destroy(), 30_000);
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of stream) {
        bytes += chunk.length;
        if (bytes > MAX_LOCAL_MEDIA_BYTES) return UNSCREENED_ATTACHMENT;
        chunks.push(chunk);
      }
      const data = Buffer.concat(chunks, bytes);
      if (media.kind === "audio") {
        const result = await transcribeAudio({ data, mime: media.mime, filename: "voice.ogg" });
        return "[Voice transcript]\n" + result.text;
      }
      return await screenMedia(media.kind, media.mime, data);
    } finally {
      clearTimeout(timeout);
    }
  } catch {
    return UNSCREENED_ATTACHMENT;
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
    scheduleFold(session);
  });
  sock.ev.on("messages.upsert", ({ messages, type }) => {
    if (!current()) return;
    // notify is a message just sent or received. append is offline catch-up
    // and must not stand in front of that. Both screen supported media in this handler.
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
  sock.ev.on("lid-mapping.update", (update: { lid?: string; pn?: string }) => {
    if (!current()) return;
    const lid = update?.lid;
    const pn = update?.pn;
    if (!lid || !pn) return;
    const digits = phoneFromJid(pn);
    void duringSync(session, async () => {
      await rememberIdentity(session, lid, { phoneDigits: digits });
      await rememberIdentity(session, pn, { phoneDigits: digits });
      await mergeChatIdentity(session, lid, pn);
      await mergeChatIdentity(session, pn, lid);
    }).catch((err) => logLinked(session.id, err));
  });
  sock.ev.on("groups.upsert", (groups) => {
    if (!current()) return;
    for (const group of groups) {
      if (!group.id) continue;
      void rememberIdentity(session, group.id, { subject: group.subject }).catch((err) => logLinked(session.id, err));
    }
  });
  sock.ev.on("groups.update", (groups) => {
    if (!current()) return;
    for (const group of groups) {
      if (!group.id || !group.subject) continue;
      void rememberIdentity(session, group.id, { subject: group.subject }).catch((err) => logLinked(session.id, err));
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
      void ensureSessionRow(session.id, session.phone)
        .then(() => absorbOldLinks(session))
        .catch((err) => logLinked(session.id, err));
    }
    scheduleFold(session);
    requestContactNamesIfMissing(session, sock, gen);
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
    session.authKeys = state.keys;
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
  await foldStoredDuplicates().catch((err) => console.error(`linked device: ${safeError(err)}`));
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

export class LinkedSyncError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "LinkedSyncError";
    this.status = status;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForLinkedSync(session: Session, quietMs: number, maxMs: number, graceMs: number): Promise<void> {
  const started = Date.now();
  const deadline = started + maxMs;
  let quietAt = 0;
  while (Date.now() < deadline) {
    if (session.removed) return;
    const busy =
      session.syncInflight > 0 ||
      session.backlogQueue.length > 0 ||
      session.ingestingBacklog ||
      session.liveQueue.length > 0 ||
      session.ingestingLive;
    // The phone answers after the requests. Ignore an early quiet stretch.
    if (busy || Date.now() - started < graceMs) quietAt = 0;
    else if (!quietAt) quietAt = Date.now();
    else if (Date.now() - quietAt >= quietMs) return;
    await delay(200);
  }
}

/**
 * Names saved in the phone's contacts reach a linked device only through the
 * critical_unblock_low app-state collection. A normal resync sends changes
 * since the stored version, so a name missed earlier never comes back.
 * Clearing that version makes WhatsApp send the whole list again
 * (contacts.upsert with each saved name). This is a read, not a send.
 */
async function requestContactNames(session: Session, sock: WASocket): Promise<void> {
  if (session.removed || session.live !== sock || !session.authKeys) return;
  session.contactsRequested = true;
  await session.authKeys.set({ "app-state-sync-version": { critical_unblock_low: null } });
  await sock.resyncAppState(["critical_unblock_low"], true);
  try {
    if (sock.ev.isBuffering()) sock.ev.flush();
  } catch (err) {
    logLinked(session.id, err);
  }
}

/** Once per process, after the phone opens: ask for the whole contact list so saved names stay current. */
function requestContactNamesIfMissing(session: Session, sock: WASocket, gen: number): void {
  if (session.contactsRequested) return;
  setTimeout(() => {
    if (gen !== session.generation || session.removed || session.live !== sock || session.phase !== "open") return;
    if (session.contactsRequested || session.syncing) return;
    void requestContactNames(session, sock).catch((err) => logLinked(session.id, err));
  }, 20_000);
}

/**
 * Ask one already-open phone for recent history and contact names.
 * Uses the live Baileys socket. Does not log out, delete creds, show a QR,
 * or send a chat message. Duplicate message ids stay no-ops.
 */
export async function syncLinkedPhone(id: string): Promise<{ chats: number; messages: number }> {
  assertSessionId(id);
  await ready();
  const session = sessions.get(id);
  if (!session || session.removed) throw new LinkedSyncError("This phone is not linked", 404);
  if (session.syncing) throw new LinkedSyncError("Sync already running for this phone", 409);
  const sock = session.live;
  if (session.phase !== "open" || !sock) throw new LinkedSyncError("This phone is not connected", 409);
  session.syncing = true;
  try {
    const started = await pool.query<{ started: Date }>(`SELECT clock_timestamp() AS started`);
    const start = started.rows[0]?.started ?? new Date();
    const before = await pool.query<{ jid: string; title: string | null }>(
      `SELECT jid, title FROM linked_chats WHERE session_id = $1`,
      [session.id],
    );
    const beforeTitle = new Map(before.rows.map((row) => [row.jid, row.title ?? null]));

    try {
      await requestContactNames(session, sock);
    } catch (err) {
      logLinked(session.id, err);
    }
    if (session.removed || session.phase !== "open" || session.live !== sock) {
      throw new LinkedSyncError("This phone is not connected", 409);
    }

    const anchors = await pool.query<{
      chat_jid: string;
      wa_message_id: string;
      from_me: boolean;
      ts_ms: string | number;
    }>(
      `SELECT chat_jid, wa_message_id, from_me, ts_ms
       FROM (
         SELECT DISTINCT ON (chat_jid)
           chat_jid, wa_message_id, from_me, sent_at,
           (EXTRACT(EPOCH FROM sent_at) * 1000)::bigint AS ts_ms
         FROM linked_messages
         WHERE session_id = $1
         ORDER BY chat_jid, sent_at DESC, id DESC
       ) recent
       ORDER BY sent_at DESC
       LIMIT $2`,
      [session.id, HISTORY_CHAT_CAP],
    );

    let requested = 0;
    let lastError: string | null = null;
    for (const row of anchors.rows) {
      if (session.removed || session.phase !== "open" || session.live !== sock) break;
      if (ignoredJid(row.chat_jid) || !row.wa_message_id) continue;
      const ts = typeof row.ts_ms === "number" ? row.ts_ms : Number(row.ts_ms);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      try {
        // Peer-data request to this phone for the latest page before the
        // newest stored message. Not a send to a customer.
        await sock.fetchMessageHistory(
          HISTORY_PER_CHAT,
          { remoteJid: row.chat_jid, id: row.wa_message_id, fromMe: Boolean(row.from_me) },
          Math.round(ts),
        );
        requested++;
      } catch (err) {
        lastError = safeError(err);
        logLinked(session.id, err);
        if (session.phase !== "open" || session.live !== sock) break;
      }
      await delay(25);
    }

    try {
      if (sock.ev.isBuffering()) sock.ev.flush();
    } catch (err) {
      logLinked(session.id, err);
    }
    await waitForLinkedSync(session, requested > 0 ? SYNC_QUIET_MS : 1500, SYNC_MAX_WAIT_MS, requested > 0 ? 8000 : 0);

    if (!requested && anchors.rows.length > 0 && (session.phase !== "open" || session.live !== sock || session.removed)) {
      throw new LinkedSyncError("This phone is not connected", 409);
    }
    if (!requested && anchors.rows.length > 0 && lastError) {
      throw new LinkedSyncError(lastError, 502);
    }

    const after = await pool.query<{ jid: string; title: string | null }>(
      `SELECT jid, title FROM linked_chats WHERE session_id = $1`,
      [session.id],
    );
    const changed = new Set<string>();
    for (const row of after.rows) {
      const title = row.title ?? null;
      if (!beforeTitle.has(row.jid) || beforeTitle.get(row.jid) !== title) changed.add(row.jid);
    }
    const inserted = await pool.query<{ chat_jid: string; n: number | string }>(
      `SELECT chat_jid, count(*)::int AS n
       FROM linked_messages
       WHERE session_id = $1 AND created_at >= $2
       GROUP BY chat_jid`,
      [session.id, start],
    );
    let messages = 0;
    for (const row of inserted.rows) {
      changed.add(row.chat_jid);
      messages += num(row.n);
    }
    console.log(`linked device ${session.id}: sync updated ${changed.size} chats, ${messages} messages (${requested} requested)`);
    return { chats: changed.size, messages };
  } finally {
    session.syncing = false;
  }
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

function bestName(candidates: Array<string | null | undefined>): string | null {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const name = named(candidate);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(name);
  }
  if (!unique.length) return null;
  const richer = unique.filter((name) => {
    const lower = name.toLowerCase();
    return unique.some((other) => {
      const otherLower = other.toLowerCase();
      return otherLower !== lower && lower.includes(otherLower);
    });
  });
  if (richer.length) {
    richer.sort((a, b) => b.length - a.length || a.localeCompare(b));
    return richer[0];
  }
  return unique[0];
}

function storedNames(value: string[] | null | undefined): string[] {
  return Array.isArray(value) ? value : [];
}

/** Saved name, then verified, notify, and push name. A longer name that contains a shorter one wins. Phone digits are the fallback before a raw jid. */
function displayTitle(input: {
  title: string | null;
  pushName: string | null;
  savedName: string | null;
  verifiedName: string | null;
  notifyName: string | null;
  names: string[] | null;
  phoneDigits: string | null;
  isGroup: boolean;
  jid: string;
}): { title: string; safeTitle: string } {
  const stored = storedNames(input.names);
  const chosen = input.isGroup
    ? bestName([input.title, ...stored])
    : bestName([
        input.savedName,
        input.verifiedName,
        input.notifyName,
        input.title,
        input.pushName,
        ...stored,
      ]);
  if (chosen) return { title: chosen, safeTitle: chosen };
  const digits = !input.isGroup && input.phoneDigits && /^[0-9]{6,20}$/.test(input.phoneDigits) ? input.phoneDigits : null;
  if (digits) {
    const shown = `+${digits}`;
    return { title: shown, safeTitle: shown };
  }
  return { title: input.jid, safeTitle: input.isGroup ? "Unnamed group" : "Unknown contact" };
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

/** Words and trailing digit runs from the boss's own phrase. "caleb 6611" and "caleb6611" both yield caleb and 6611. */
function searchTokens(query: string | null | undefined, max: number): string[] {
  const trimmed = query?.trim().slice(0, max).toLowerCase() ?? "";
  if (!trimmed) return [];
  const pieces = trimmed.split(/[^\p{L}\p{N}]+/u).map((part) => part.trim()).filter((part) => part.length >= 2);
  const extra: string[] = [];
  for (const part of pieces) {
    const match = /^([\p{L}][\p{L}\p{N}]*?)(\d{3,})$/u.exec(part);
    if (match?.[1] && match[2] && match[1].length >= 2) extra.push(match[1], match[2]);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of [...pieces, ...extra]) {
    if (seen.has(token) || token.length > 80) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= 8) break;
  }
  return out;
}

/** The boss's own words. A chat is a full match only when every one is in its name or ends its number. */
function queryWords(query: string | null | undefined, max: number): string[] {
  const trimmed = query?.trim().slice(0, max).toLowerCase() ?? "";
  const words = trimmed.split(/[^\p{L}\p{N}]+/u).filter((part) => part.length >= 2 && part.length <= 80);
  return [...new Set(words)].slice(0, 8);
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
  /** WhatsApp jid. Admin only; the model tool does not print it. */
  jid: string;
  /** Digits of the contact's phone number, when WhatsApp sent one. */
  phoneDigits: string | null;
  /** Every word of the search is in this chat's name or ends its number. */
  fullMatch: boolean;
  /** 1:1 chat with no name saved on the phone: the title is the person's own WhatsApp name or the number. */
  notSaved: boolean;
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
  phoneDigits: string | null;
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
  saved_name: string | null;
  verified_name: string | null;
  notify_name: string | null;
  phone_digits: string | null;
  names: string[] | null;
  sent_at: Date;
  hk_time: string;
  text_body: string | null;
  transcript: string | null;
  raw_type: string;
  from_me: boolean;
  sender_name: string | null;
  has_media: boolean;
  full_match: boolean;
}

function previewOf(rawType: string, hasMedia: boolean, textBody: string | null, transcript: string | null): string {
  const text = oneLine(transcript || textBody || "", 90);
  const note = mediaNote(rawType, hasMedia) || (!text && bareStub(rawType) ? "System message" : null);
  if (note && text) return oneLine(`${note} ${text}`, 90);
  return text || note || "";
}

const CHAT_LIST_SQL = `
SELECT c.id, c.jid, c.title, c.is_group, c.session_id, s.phone AS session_phone,
       c.saved_name, c.verified_name, c.notify_name, c.phone_digits, c.names,
       push.name AS push_name,
       last.sent_at, last.hk_time, last.text_body, last.transcript, last.raw_type,
       last.from_me, last.sender_name, last.has_media,
       (
         ($5::text IS NOT NULL AND strpos(regexp_replace(nm.text, '[[:space:][:punct:]]+', '', 'g'), $5::text) > 0)
         OR (cardinality($6::text[]) > 0 AND score.hits = cardinality($6::text[]))
       ) AS full_match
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
LEFT JOIN LATERAL (
  SELECT COALESCE(
    NULLIF(c.phone_digits, ''),
    CASE
      WHEN c.is_group = false
       AND c.jid ~* '@(s\\.whatsapp\\.net|c\\.us)$'
       AND regexp_replace(split_part(split_part(c.jid, '@', 1), ':', 1), '\\D', '', 'g') ~ '^[0-9]{6,20}$'
      THEN regexp_replace(split_part(split_part(c.jid, '@', 1), ':', 1), '\\D', '', 'g')
    END
  ) AS digits
) phone ON true
LEFT JOIN LATERAL (
  SELECT lower(concat_ws(' ',
    c.title, c.saved_name, c.verified_name, c.notify_name, array_to_string(c.names, ' '), push.name,
    CASE WHEN c.is_group = false THEN (
      SELECT string_agg(DISTINCT who.sender_name, ' ')
      FROM linked_messages who
      WHERE who.chat_jid = c.jid
        AND who.session_id = c.session_id
        AND who.from_me = false
    ) END
  )) AS text
) nm ON true
LEFT JOIN LATERAL (
  SELECT count(*)::int AS hits
  FROM unnest($6::text[]) AS piece
  WHERE strpos(nm.text, piece) > 0
     OR (
       piece ~ '^[0-9]{3,}$'
       AND char_length(COALESCE(phone.digits, '')) >= char_length(piece)
       AND right(phone.digits, char_length(piece)) = piece
     )
) score ON true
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
WHERE (
        ($1::text IS NULL AND cardinality($4::text[]) = 0)
        OR EXISTS (
          SELECT 1 FROM unnest($4::text[]) AS tok
          WHERE strpos(nm.text, tok) > 0
             OR (
               tok ~ '^[0-9]{3,}$'
               AND char_length(COALESCE(phone.digits, '')) >= char_length(tok)
               AND right(phone.digits, char_length(tok)) = tok
             )
        )
        OR (
          $1::text IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM linked_messages smsg
            WHERE smsg.chat_jid = c.jid
              AND smsg.session_id = c.session_id
              AND (COALESCE(smsg.text_body, '') ILIKE $1 ESCAPE '\\'
                   OR COALESCE(smsg.transcript, '') ILIKE $1 ESCAPE '\\')
          )
        )
      )
  AND ($3::text IS NULL OR c.session_id = $3)
  AND NOT EXISTS (
    SELECT 1 FROM linked_jid_aliases al
    WHERE al.session_id = c.session_id AND al.alias_jid = c.jid
  )
ORDER BY full_match DESC, score.hits DESC, last.sent_at DESC, c.id DESC
LIMIT $2`;

function chatPhoneDigits(row: { phone_digits: string | null; jid: string; is_group: boolean }): string | null {
  if (row.is_group) return null;
  if (row.phone_digits && /^[0-9]{6,20}$/.test(row.phone_digits)) return row.phone_digits;
  return phoneFromJid(row.jid);
}

function mapChat(row: ChatListRow): LinkedChatSummary {
  const isGroup = Boolean(row.is_group);
  const phoneDigits = chatPhoneDigits(row);
  const names = displayTitle({
    title: row.title,
    pushName: row.push_name,
    savedName: row.saved_name,
    verifiedName: row.verified_name,
    notifyName: row.notify_name,
    names: row.names,
    phoneDigits,
    isGroup,
    jid: row.jid,
  });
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
    jid: row.jid,
    phoneDigits,
    fullMatch: Boolean(row.full_match),
    notSaved: !isGroup && !named(row.saved_name) && !named(row.verified_name),
  };
}

/** Recent linked chats from every phone, or one phone when `sessionId` is set. `more` means another page exists past `limit`. */
export async function listLinkedChats(
  query: string | null,
  limit: number,
  sessionId?: string | null,
): Promise<{ chats: LinkedChatSummary[]; more: boolean }> {
  const cap = Math.min(Math.max(limit, 1), 200);
  const width = cap > 30 ? 200 : 80;
  const pattern = searchPattern(query, width);
  const tokens = searchTokens(query, width);
  const phone = sessionId && SESSION_ID.test(sessionId) ? sessionId : null;
  const compact = (query ?? "").slice(0, width).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  const { rows } = await pool.query<ChatListRow>(CHAT_LIST_SQL, [
    pattern,
    cap + 1,
    phone,
    tokens,
    compact.length >= 2 ? compact : null,
    queryWords(query, width),
  ]);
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
    saved_name: string | null;
    verified_name: string | null;
    notify_name: string | null;
    phone_digits: string | null;
    names: string[] | null;
  }>(
    `SELECT c.id, c.jid, c.title, c.is_group, c.session_id, s.phone AS session_phone,
            c.saved_name, c.verified_name, c.notify_name, c.phone_digits, c.names,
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
  const phoneDigits = chatPhoneDigits(row);
  const names = displayTitle({
    title: row.title,
    pushName: row.push_name,
    savedName: row.saved_name,
    verifiedName: row.verified_name,
    notifyName: row.notify_name,
    names: row.names,
    phoneDigits,
    isGroup,
    jid: row.jid,
  });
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
    phoneDigits,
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
    not_saved: boolean;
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
      jid: chat.jid,
      phone_digits: chat.phoneDigits,
      is_group: chat.isGroup,
      last_at: chat.lastAt,
      preview: chat.preview,
      from_me: chat.fromMe,
      sender: chat.sender,
      session_id: chat.sessionId,
      phone_label: chat.phoneLabel,
      not_saved: chat.notSaved,
    })),
  };
}

function excludedMedia(body: WAMessageContent): boolean {
  for (let depth=0; depth<=5; depth++) {
    if (body.viewOnceMessage || body.viewOnceMessageV2 || body.viewOnceMessageV2Extension ||
        body.groupStatusMessage || body.groupStatusMessageV2 || body.imageMessage?.viewOnce ||
        body.videoMessage?.viewOnce || body.audioMessage?.viewOnce) return true;
    const inner = body.ephemeralMessage || body.documentWithCaptionMessage || body.editedMessage ||
      body.associatedChildMessage || body.pollCreationOptionImageMessage;
    if (!inner?.message) return false;
    body = inner.message;
  }
  return true;
}

export function numberARecorder(sock: WASocket, current: () => boolean, onError: () => void) {
  const session = createSession(numberASession);
  session.live = sock;
  session.meJid = sock.user?.id ?? null;
  session.phone = numberADigits;
  let ready = false;
  const verified = () => current() && isNumberADevice(sock.user?.id);
  const direct = (jid?: string | null) => !!jid && /^[1-9]\d{5,19}(:\d+)?@(s\.whatsapp\.net|lid)$/.test(jid)
    && !isNumberADevice(jid) && jid !== sock.user?.lid;
  let tail = Promise.resolve();
  function queue(job: () => Promise<void>) {
    if (!verified()) return tail;
    tail = tail.then(async () => {
      if (!verified()) return;
      if (!ready) {
        await ensureSessionRow(numberASession, numberADigits);
        ready = true;
      }
      await job();
    }).catch(onError);
    return tail;
  }
  return {
    contacts(contacts: Partial<Contact>[]) {
      if (!contacts.length) return tail;
      return queue(async () => {
        const {rows} = await pool.query<{jid:string;alias_jid:string|null}>(
          `SELECT c.jid,a.alias_jid FROM linked_chats c JOIN linked_sessions s ON s.id=c.session_id
           LEFT JOIN linked_jid_aliases a ON a.session_id=c.session_id AND a.canonical_jid=c.jid
           WHERE c.session_id=$1 AND s.phone=$2 AND NOT c.is_group
             AND EXISTS (SELECT 1 FROM linked_messages m WHERE m.session_id=c.session_id AND m.chat_jid=c.jid)`,
          [numberASession,numberADigits]);
        const chats = new Map<string,string>();
        for (const row of rows) {
          chats.set(row.jid,row.jid);
          if (row.alias_jid) chats.set(row.alias_jid,row.jid);
        }
        const changes = new Map<string,ChatIdentity>();
        for (const contact of contacts) {
          if (!contact.id || !direct(contact.id)) continue;
          const phone = barePnJid(contact.phoneNumber);
          const main = barePnJid(contact.id);
          if (phone && (!direct(phone) || (main && main !== phone))) continue;
          const jid = chats.get(main ?? contact.id) ?? (phone && chats.get(phone));
          if (!jid || (phone && barePnJid(jid) && phone !== jid)) continue;
          const label = (value?:string) => {
            const name = named(value);
            return name && !/^\+?[0-9 ()-]{6,}$/.test(name) ? name : null;
          };
          const entry = changes.get(jid) ?? {};
          entry.savedName = label(contact.name) ?? entry.savedName;
          entry.notifyName = label(contact.notify) ?? label(contact.username) ?? entry.notifyName;
          entry.verifiedName = label(contact.verifiedName) ?? entry.verifiedName;
          if (entry.savedName || entry.notifyName || entry.verifiedName) changes.set(jid,entry);
        }
        for (const [jid,identity] of changes) {
          if (!verified()) return;
          await rememberIdentity(session,jid,identity);
        }
        if (changes.size) notifyChats();
      });
    },
    mapping(lid: string, pn: string) {
      return queue(async () => {
        if (direct(lid) && isLidJid(lid) && direct(pn) && barePnJid(pn)) {
          const existing = await pool.query("SELECT 1 FROM linked_chats WHERE session_id=$1 AND jid=$2", [numberASession, lid]);
          if (existing.rowCount) await foldChat(numberASession, lid, barePnJid(pn)!);
        }
      });
    },
    record(messages: WAMessage[]) {
      return queue(async () => {
        for (const msg of messages) {
          if (!verified()) return;
          const key = msg.key;
          if (!key?.id || !direct(key.remoteJid) || !msg.message || typeof key.fromMe !== "boolean") continue;
          if (key.remoteJidAlt && !direct(key.remoteJidAlt)) continue;
          if (msg.broadcast || msg.key.participant || msg.participant) continue;
          if (excludedMedia(msg.message)) continue;
          try {
            await storeMessage(session, msg, sock, verified);
          } catch {
            onError();
          }
        }
      });
    },
  };
}
