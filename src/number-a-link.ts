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
    sock.ev.on("messaging-history.set", ({ messages, lidPnMappings }) => event(async () => {
      const peers = new Map(lidPnMappings?.map(({lid,pn}) => [lid,pn]));
      void recorder.record(messages.map(msg => {
        const key = msg.key;
        const pn = key?.remoteJid && peers.get(key.remoteJid);
        return pn && !key.remoteJidAlt ? { ...msg, key:{ ...key, remoteJidAlt:pn } } : msg;
      }));
    }));
    sock.ev.on("lid-mapping.update", ({ lid, pn }) => event(async () => { void recorder.mapping(lid, pn); }));
    void sock.connect().catch(() => event(() => closed()));
  }

  return {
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
