import { pool } from "./db.ts";
import { numberAScope, identity, retryableVideo } from "./number-a-media.ts";
import { access, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import makeWASocket, { Browsers, DisconnectReason, proto, useMultiFileAuthState, type WASocket } from "@whiskeysockets/baileys";
import { toDataURL } from "qrcode";
import { config } from "./config.ts";
import { isNumberADevice, numberASession } from "./number-a.ts";
import { disconnectCode, numberARecorder, sealReadOnly } from "./linked-device.ts";

type Phase = "offline" | "connecting" | "qr" | "connected" | "retrying" | "wrong_phone" | "failed";
const logger = {
  level: "silent", child() { return this; },
  trace() {}, debug() {}, info() {}, warn() {}, error() {},
};

export function createNumberALink(connect = makeWASocket) {
  const dir = path.resolve(config.linkedAuthDir, numberASession);
  let phase: Phase = "offline";
  let qr: string | undefined;
  let socket: WASocket | undefined;
  let retry: NodeJS.Timeout | undefined;
  let timeout: NodeJS.Timeout | undefined;
  let delay = 1000;
  let warning = false;
  let pending = Promise.resolve();
  let refreshing = false;
  let lastRefresh = 0;

  function serialize(job: () => Promise<void>) {
    pending = pending.then(job).catch(async () => {
      await stop("failed", false);
    });
    return pending;
  }

  async function stop(next: Phase, forget: boolean) {
    clearTimeout(timeout);
    clearTimeout(retry);
    const old = socket;
    socket = undefined;
    qr = undefined;
    phase = next;
    if (old) {
      if (forget && old.user) {
        try { await Promise.race([old.logout(), new Promise(resolve => setTimeout(resolve, 3000))]); } catch {}
      }
      try { await old.end(undefined); } catch {}
    }
    if (forget) await rm(dir, { recursive: true, force: true });
  }

  async function start(pair: boolean) {
    if (!config.linked || !config.adminPassword || socket) return;
    clearTimeout(retry);
    phase = "connecting";
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const { state, saveCreds } = await useMultiFileAuthState(dir);
    const saved = state.creds.me;
    if (saved && !isNumberADevice(saved.id)) return stop("wrong_phone", true);
    if (!saved && !pair) return stop("offline", false);
    const sock = connect({
      auth: state, logger, browser: Browsers.macOS("Chrome"), countryCode: "HK",
      markOnlineOnConnect: false, autoConnect: false, reconnect: false, syncFullHistory: false,
      shouldSyncHistoryMessage: msg => msg.syncType !== proto.HistorySync.HistorySyncType.FULL,
      shouldIgnoreJid: jid => /@(g\.us|broadcast|newsletter)$/.test(jid),
      getMessage: async () => undefined,
    });
    socket = sock;
    sealReadOnly(sock);
    const current = () => socket === sock;
    const recorder = numberARecorder(sock, () => current() && phase === "connected", () => {
      if (current()) warning = true;
    });
    function event(job: () => Promise<void>) {
      void serialize(async () => { if (current()) await job(); });
    }
    async function closed(code?: number) {
      if (code === DisconnectReason.loggedOut || code === DisconnectReason.badSession) return stop("offline", true);
      if (code === DisconnectReason.forbidden || code === DisconnectReason.connectionReplaced ||
          code === DisconnectReason.multideviceMismatch) return stop("failed", false);
      if (!isNumberADevice(state.creds.me?.id)) return stop("offline", true);
      await stop("retrying", false);
      retry = setTimeout(() => void serialize(() => start(false)), delay);
      delay = Math.min(60000, delay * 2);
    }
    timeout = setTimeout(() => event(() => closed()), 150000);
    sock.ev.on("creds.update", update => event(async () => {
      const me = update.me ?? state.creds.me;
      if (!me) return;
      if (!isNumberADevice(me.id) || !isNumberADevice(state.creds.me?.id)) return stop("wrong_phone", true);
      qr = undefined;
      if (phase === "qr") phase = "connecting";
      await saveCreds();
    }));
    sock.ev.on("connection.update", update => event(async () => {
      if (update.connection === "close") return closed(disconnectCode(update.lastDisconnect?.error));
      if (update.connection === "open") {
        if (!isNumberADevice(sock.user?.id) || !isNumberADevice(state.creds.me?.id)) return stop("wrong_phone", true);
        clearTimeout(timeout);
        phase = "connected";
        delay = 1000;
        qr = undefined;
        await saveCreds();
      } else if (update.qr) {
        if (!pair || saved) return stop("offline", true);
        qr = await toDataURL(update.qr, { margin: 4, width: 300 });
        phase = "qr";
      }
    }));
    sock.ev.on("messages.upsert", ({ messages }) => event(async () => { void recorder.record(messages); }));
    sock.ev.on("contacts.upsert", contacts => event(async () => { void recorder.contacts(contacts); }));
    sock.ev.on("contacts.update", contacts => event(async () => { void recorder.contacts(contacts); }));
    sock.ev.on("messaging-history.set", ({ messages, lidPnMappings, contacts }) => event(async () => {
      const peers = new Map(lidPnMappings?.map(({lid,pn}) => [lid,pn]));
      void recorder.record(messages.map(msg => {
        const key = msg.key;
        const pn = key?.remoteJid && peers.get(key.remoteJid);
        return pn && !key.remoteJidAlt ? { ...msg, key:{ ...key, remoteJidAlt:pn } } : msg;
      }));
      void recorder.contacts((contacts ?? []).map(contact => ({
        ...contact, phoneNumber: contact.phoneNumber ?? peers.get(contact.id),
      })));
    }));
    sock.ev.on("lid-mapping.update", ({ lid, pn }) => event(async () => { void recorder.mapping(lid, pn); }));
    void sock.connect().catch(() => event(() => closed()));
  }

  const requested = new Map<string,number>();
  async function recover(chatId: string) {
    const sock = socket;
    if (!sock || phase !== "connected" || !isNumberADevice(sock.user?.id)) return 409;
    const {rows:[anchor]} = await pool.query(
      `WITH records AS (
         SELECT ${retryableVideo} AS retry_video,m.raw_type,m.media_path,m.media_state,m.media_attempt_at,m.chat_jid,m.wa_message_id,m.from_me,m.sent_at,row_number() OVER (ORDER BY m.sent_at DESC,m.id DESC) AS pos
         ${numberAScope} AND c.id=$3
       ), missing AS (
         SELECT coalesce(min(pos) FILTER (WHERE media_attempt_at IS NULL),min(pos)) AS first_pos,
                coalesce(max(pos) FILTER (WHERE media_attempt_at IS NULL),max(pos)) AS last_pos FROM records
         WHERE retry_video OR (raw_type IN ('image','audio') AND media_path IS NULL
           AND (media_attempt_at IS NULL OR (media_state IN ('failed','preview') AND media_attempt_at<now()-interval '1 minute') OR media_attempt_at<now()-interval '5 minutes'))
       )
       SELECT r.chat_jid,r.wa_message_id,r.from_me,extract(epoch FROM r.sent_at)*1000 AS stamp,
              first_pos=1 AS latest,least(300,last_pos-r.pos) AS count
       FROM records r,missing WHERE first_pos IS NOT NULL AND r.pos=greatest(1,first_pos-1)`,
      [...identity,chatId]);
    if (!anchor || !/^[1-9]\d{5,19}@(s\.whatsapp\.net|lid)$/.test(anchor.chat_jid) || isNumberADevice(anchor.chat_jid)) return 404;
    if (socket !== sock || phase !== "connected" || !isNumberADevice(sock.user?.id)) return 409;
    if ((requested.get(chatId) ?? 0) > Date.now()-60000) return 429;
    requested.set(chatId, Date.now());
    try {
      const key = {remoteJid:anchor.chat_jid, id:anchor.wa_message_id, fromMe:anchor.from_me};
      if (Number(anchor.count)>0) {
        await sock.fetchMessageHistory(Number(anchor.count),key,Math.round(Number(anchor.stamp)));
      }
      if (anchor.latest && socket === sock && isNumberADevice(sock.user?.id)) {
        await sock.requestPlaceholderResend(key);
      }
      return 202;
    } catch {
      return 502;
    }
  }

  async function refreshNames() {
    const sock = socket;
    if (!sock || phase !== "connected" || !isNumberADevice(sock.user?.id)) return 409;
    if (refreshing || Date.now()-lastRefresh < 60000) return 429;
    refreshing = true;
    lastRefresh = Date.now();
    try {
      await sock.authState.keys.set({"app-state-sync-version": {critical_unblock_low:null}});
      if (socket !== sock || phase !== "connected" || !isNumberADevice(sock.user?.id)) return 409;
      await sock.resyncAppState(["critical_unblock_low"],true);
      return 202;
    } catch {
      return 502;
    } finally {
      refreshing = false;
    }
  }

  return {
    refreshNames,
    recover,
    status: () => ({ phase, warning }),
    code: () => phase === "qr" ? qr : undefined,
    restore: () => serialize(async () => {
      if (await access(path.join(dir, "creds.json")).then(() => true, () => false)) await start(false);
    }),
    pair: () => serialize(async () => {
      if (socket) return;
      warning = false;
      await start(true);
    }),
    disconnect: () => serialize(() => stop("offline", true)),
  };
}

export const numberALink = createNumberALink();
