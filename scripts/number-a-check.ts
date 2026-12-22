import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { WASocket } from "@whiskeysockets/baileys";
import { createApp } from "../src/app.ts";
import { config, businessChannel } from "../src/config.ts";
import { pool, applySchema } from "../src/db.ts";
import { createNumberALink } from "../src/number-a-link.ts";
import { numberADigits, numberASession } from "../src/number-a.ts";
import { humanChannelContext } from "../src/conversation/agent.ts";
import { archiveCommand } from "../src/conversation/archive.ts";

const database = new URL(config.databaseUrl);
assert.equal(database.hostname, "127.0.0.1");
assert.match(database.pathname, /^\/yuni_learning_test_[a-f0-9]{12}$/);
assert.match(config.linkedAuthDir, /yuni-integration-[^/]+\/linked-auth$/);
assert.equal(config.channels.human, undefined);
assert.equal(businessChannel("former"), null);
assert.equal(businessChannel(numberASession), null);
await applySchema();
let attempts = 0, downloads = 0, sends = 0;
let events: EventEmitter;
let sock: WASocket;
const link = createNumberALink(options => {
  attempts++;
  assert.equal(options.markOnlineOnConnect, false);
  const ev = events = new EventEmitter();
  ev.on("creds.update", update => Object.assign(options.auth.creds, update));
  sock = {
    ev, get user() { return options.auth.creds.me; },
    async connect() {}, async end() {}, async logout() {},
    async sendMessage() { sends++; }, async downloadMediaMessage() { downloads++; throw new Error("unavailable"); },
  } as unknown as WASocket;
  return sock;
});
async function waitFor(test: () => Promise<boolean> | boolean) {
  for (let n = 0; n < 200; n++) {
    if (await test()) return;
    await delay(20);
  }
  assert.fail("Number A fixture timeout: " + link.status().phase);
}
const server = createApp(() => assert.fail("Linked chats must not trigger agent work")).listen(0,"127.0.0.1");
const customer = "85290000021", other = "85290000022";
const jid = customer + "@s.whatsapp.net";
const inbound = { key:{ id:"one", remoteJid:jid, fromMe:false }, messageTimestamp:1700000000,
  message:{conversation:"booking 4111 1111 1111 1111"} };
const reply = { key:{ id:"two", remoteJid:"123456789@lid", remoteJidAlt:jid, fromMe:true },
  messageTimestamp:1700000001, message:{conversation:"confirmed"} };
const photo = { ...inbound, key:{...inbound.key,id:"skipped"}, message:{documentMessage:{}} };
try {
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port + "/admin/api/number-a/";
  const auth = { Authorization:"Basic " + Buffer.from("test:fixture-admin").toString("base64") };
  const get = (url: string) => fetch(base + url, { headers:auth });
  for (const [name,method] of [["status","GET"],["chats","GET"],["chats/1/messages","GET"],["pair","POST"],["code","POST"],["link","DELETE"]]) {
    assert.equal((await fetch(base + name,{method})).status,401);
    if (method !== "GET") assert.equal((await fetch(base + name,{headers:auth,method})).status,403);
  }
  assert.equal((await fetch(base+"history",{method:"POST",headers:{...auth,"X-Requested-With":"yunimemory"}})).status,404);
  assert.equal((await (await get("status")).json()).phase,"offline");
  await link.restore();
  assert.equal(attempts,0);
  await Promise.all([link.pair(),link.pair()]);
  assert.equal(attempts,1);
  const wrong = events!;
  wrong.emit("connection.update",{qr:"fixture"});
  await waitFor(() => link.status().phase === "qr");
  assert.ok(link.code());
  assert.ok(!("qr" in link.status()));
  wrong.emit("creds.update",{me:{id:"85253615061:1@s.whatsapp.net"}});
  wrong.emit("connection.update",{connection:"open"});
  wrong.emit("messaging-history.set",{messages:[inbound,photo]});
  await waitFor(() => link.status().phase === "wrong_phone");
  await link.restore();
  await assert.rejects(access(join(config.linkedAuthDir,numberASession,"creds.json")));
  assert.equal((await pool.query("SELECT 1 FROM linked_messages WHERE session_id=$1",[numberASession])).rowCount,0);
  await link.pair();
  events!.emit("creds.update",{me:{id:numberADigits+":2@s.whatsapp.net"}});
  events!.emit("connection.update",{connection:"close",lastDisconnect:{error:{output:{statusCode:515}}}});
  await waitFor(() => attempts === 3);
  events!.emit("connection.update",{connection:"open"});
  await waitFor(() => link.status().phase === "connected");
  await assert.rejects(sock!.sendMessage(jid,{text:"blocked"}),/read-only/);
  wrong.emit("messages.upsert",{messages:[photo]});
  events!.emit("messages.upsert",{messages:[inbound, reply,
    {...photo,key:{...photo.key,remoteJid:"123456@g.us",remoteJidAlt:jid}},
    {...photo,broadcast:true}, {...photo,key:{...photo.key,remoteJid:numberADigits+"@s.whatsapp.net"}},
    {...photo,message:{viewOnceMessage:{message:photo.message}}}]});
  events!.emit("messaging-history.set",{messages:[inbound,reply]});
  await waitFor(async () => (await pool.query("SELECT 1 FROM linked_messages WHERE session_id=$1",[numberASession])).rowCount === 2);
  const legacy = (await pool.query("INSERT INTO linked_chats(jid) VALUES ($1) RETURNING id",[jid])).rows[0];
  await pool.query("INSERT INTO linked_messages(wa_message_id,chat_jid,sent_at,raw_type,text_body) VALUES ('one',$1,now(),'text','legacy-private')",[jid]);
  assert.equal((await get("chats/"+legacy.id+"/messages")).status,404);
  const chats = await (await get("chats?q=booking")).json();
  assert.equal(chats.length,1);
  assert.equal(chats[0].message_count,2);
  const rows = await (await get("chats/"+chats[0].id+"/messages")).json();
  assert.deepEqual(rows.map((m:{direction:string}) => m.direction),["inbound","outbound"]);
  assert.doesNotMatch(JSON.stringify(rows),/4111|legacy-private/);
  assert.equal(downloads+sends,0);
  assert.equal(link.status().warning,false);
  const doc = { ...photo, key:{ ...photo.key, id:"doc" } };
  events!.emit("messages.upsert",{messages:[doc,doc]});
  await waitFor(async () => (await pool.query("SELECT 1 FROM linked_messages WHERE session_id=$1 AND wa_message_id='doc' AND text_body IS NOT NULL",[numberASession])).rowCount === 1);
  assert.equal(downloads,1);

  const { rows:[turn] } = await pool.query(`
    WITH c AS (INSERT INTO contacts(wa_id) VALUES ($1) RETURNING id),
    cv AS (INSERT INTO conversations(contact_id,business_phone_number_id,channel) SELECT id,$2,'agent' FROM c RETURNING id),
    m AS (INSERT INTO messages(wa_message_id,conversation_id,direction,type,text_body,sent_at,raw)
          SELECT 'trigger-a',id,'inbound','text',$3,now(),'{}' FROM cv RETURNING id,conversation_id)
    INSERT INTO agent_runs(conversation_id,trigger_message_id,status) SELECT conversation_id,id,'running' FROM m
    RETURNING id,conversation_id,trigger_message_id`,[customer,config.channels.agent!.phoneNumberId,"/archive +"+customer]);
  const context = await humanChannelContext(turn.conversation_id,turn.trigger_message_id,customer);
  assert.match(context!,/confirmed/);
  assert.doesNotMatch(context!,/legacy-private/);
  assert.equal(await humanChannelContext(turn.conversation_id,turn.trigger_message_id,other),null);
  const command = {conversationId:turn.conversation_id,triggerMessageId:turn.trigger_message_id,waId:customer,afterId:"0"};
  assert.equal(typeof await archiveCommand(turn.id,command),"string");
  await pool.query("INSERT INTO boss_numbers(wa_id,archive_grant) VALUES ($1,gen_random_uuid())",[customer]);
  const allowed = await archiveCommand(turn.id,command);
  assert.ok(allowed && typeof allowed === "object" && allowed.text.includes("confirmed"));
  await link.disconnect();
  await link.restore();
  assert.equal(attempts,3);
  assert.equal((await (await get("status")).json()).chats,1);
  console.log("Number A pairing, read-only intake, isolation, admin and agent authorization passed.");
} finally {
  await link.disconnect();
  server.close();
  await pool.end();
}
