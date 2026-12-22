import { createServer } from "node:http";
import { MAX_STORED_MEDIA_BYTES } from "../src/local-media.ts";
import { transcribeNumberA } from "../src/number-a-media.ts";
import { saveTranscribeConfig } from "../src/transcribe.ts";
import { Readable } from "node:stream";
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
const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const audio = Buffer.from("T2dnUwACAAAAAAAAAAC1NWy2AAAAAApQJvIBE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAALU1bLYBAAAAWR62KQE/T3B1c1RhZ3MNAAAATGF2ZjU4Ljc2LjEwMAEAAAAeAAAAZW5jb2Rlcj1MYXZjNTguMTM0LjEwMCBsaWJvcHVzT2dnUwAEeAwAAAAAAAC1NWy2AgAAAJg9In8EAwMDA/j//vj//vj//vj//g==","base64");
const mp4Audio = Buffer.from("AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAAhmcmVlAAAAMm1kYXTeBABMYXZjNTguMTM0LjEwMAACMEAOARggBwEYIAcBGCAHARggBwEYIAcAAAMnbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAGQAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAlF0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAGQAAAAAAAAAAAAAAAEBAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAABkAAAEAAABAAAAAAHJbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAC7gAAAEsBVxAAAAAAALWhkbHIAAAAAAAAAAHNvdW4AAAAAAAAAAAAAAABTb3VuZEhhbmRsZXIAAAABdG1pbmYAAAAQc21oZAAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAABOHN0YmwAAAB+c3RzZAAAAAAAAAABAAAAbm1wNGEAAAAAAAAAAQAAAAAAAAAAAAIAEAAAAAC7gAAAAAAANmVzZHMAAAAAA4CAgCUAAQAEgICAF0AVAAAAAAENiAAACtEFgICABRGIVuUABoCAgAECAAAAFGJ0cnQAAAAAAAENiAAACtEAAAAgc3R0cwAAAAAAAAACAAAABQAABAAAAAABAAACwAAAABxzdHNjAAAAAAAAAAEAAAABAAAABgAAAAEAAAAsc3RzegAAAAAAAAAAAAAABgAAABYAAAAEAAAABAAAAAQAAAAEAAAABAAAABRzdGNvAAAAAAAAAAEAAAAsAAAAGnNncGQBAAAAcm9sbAAAAAIAAAAB//8AAAAcc2JncAAAAAByb2xsAAAAAQAAAAYAAAABAAAAYnVkdGEAAABabWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAtaWxzdAAAACWpdG9vAAAAHWRhdGEAAAABAAAAAExhdmY1OC43Ni4xMDA=","base64");
let historyRequests = 0, refreshes = 0;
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
    async fetchMessageHistory() { historyRequests++; },
    async requestPlaceholderResend() { historyRequests++; },
    async updateMediaMessage(msg: typeof inbound) { refreshes++; return msg; },
    async sendMessage() { sends++; },
    async downloadMediaMessage(msg: typeof inbound) {
      downloads++;
      if (msg.key.id === "aac") return Readable.from([Buffer.from("//FMQAO//N4EAExhdmM1OC4xMzQuMTAwAAIwQA7/8UxAAX/8ARggB//xTEABf/wBGCAH//FMQAF//AEYIAf/8UxAAX/8ARggB//xTEABf/wBGCAH","base64")]);
      if (msg.key.id === "mp4-audio") return Readable.from([mp4Audio]);
      if (msg.key.id === "max") return Readable.from([picture,Buffer.alloc(MAX_STORED_MEDIA_BYTES-picture.length)]);
      if (msg.key.id === "excess") return Readable.from([picture,Buffer.alloc(MAX_STORED_MEDIA_BYTES-picture.length+1)]);
      if (msg.key.id === "img" && !refreshes) throw {output:{statusCode:410}};
      if (msg.key.id === "img") return Readable.from([picture]);
      if (msg.key.id === "voice") return Readable.from([audio]);
      throw new Error("unavailable");
    },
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
  for (const [name,method] of [["status","GET"],["chats","GET"],["chats/1/messages","GET"],["chats/1/recover","POST"],["names","POST"],["pair","POST"],["code","POST"],["link","DELETE"]]) {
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
  events!.emit("contacts.upsert",[
    {id:jid,name:"Fixture saved name"},
    {id:"123456789@lid",notify:"Fixture account"},
    {id:"123@g.us",phoneNumber:jid,notify:"Group label"},
    {id:other+"@s.whatsapp.net",name:"Unrelated phone"},
  ]);
  await waitFor(async () => (await (await get("chats?q=account")).json())[0]?.profile_name==="Fixture account");
  assert.equal((await (await get("chats?q=saved")).json())[0].saved_name,"Fixture saved name");
  assert.equal((await pool.query("SELECT 1 FROM linked_chats WHERE session_id=$1",[numberASession])).rowCount,1);
  assert.equal((await pool.query("SELECT title FROM linked_chats WHERE id=$1",[legacy.id])).rows[0].title,null);
  events!.emit("contacts.update",[{id:jid,notify:"New profile"}]);
  await waitFor(async () => (await (await get("chats?q=profile")).json())[0]?.profile_name==="New profile");
  events!.emit("messaging-history.set",{messages:[],contacts:[{id:jid,verifiedName:"Verified shop"}]});
  await waitFor(async () => (await (await get("chats?q=verified")).json())[0]?.profile_name==="Verified shop");
  const doc = { ...photo, key:{ ...photo.key, id:"doc" } };
  events!.emit("messages.upsert",{messages:[doc,doc]});
  await waitFor(async () => (await pool.query("SELECT 1 FROM linked_messages WHERE session_id=$1 AND wa_message_id='doc' AND text_body IS NOT NULL",[numberASession])).rowCount === 1);
  assert.equal(downloads,1);

  const img = {...inbound,key:{...inbound.key,id:"img"},message:{imageMessage:{caption:"photo 4111 1111 1111 1111",mimetype:"image/jpeg"}}};
  const voice = {...inbound,key:{...inbound.key,id:"voice",fromMe:true},message:{audioMessage:{mimetype:"audio/ogg; codecs=opus"}}};
  await pool.query("INSERT INTO linked_messages(session_id,wa_message_id,chat_jid,sent_at,raw_type,text_body) VALUES ($1,'img',$2,now(),'image','[Picture unavailable]')",[numberASession,jid]);
  assert.equal(await link.recover(legacy.id),404);
  assert.equal(await link.recover(chats[0].id),202);
  assert.equal(await link.recover(chats[0].id),429);
  assert.equal(historyRequests,1);
  events!.emit("messaging-history.set",{messages:[img,voice]});
  events!.emit("messages.upsert",{messages:[img,voice,
    {...img,key:{...img.key,id:"private"},message:{ephemeralMessage:{message:{editedMessage:{message:{viewOnceMessageV2:{message:img.message}}}}}}}]});
  const list = async () => (await get("chats/"+chats[0].id+"/messages")).json();
  await waitFor(async () => (await list()).filter((m:{media_status:string}) => m.media_status==="stored").length === 2);
  const files = await list();
  assert.equal(files.length,5);
  assert.doesNotMatch(JSON.stringify(files),/4111|Picture unavailable|media_path|mediaKey/);
  assert.equal(downloads,4);
  assert.equal(refreshes,1);
  for (const [kind, bytes, mime] of [["image",picture,"image/png"],["audio",audio,"audio/ogg"]] as const) {
    const row = files.find((r:{type:string}) => r.type===kind);
    assert.equal(row.media_kind,kind);
    assert.ok(row.media_id);
    const url = "media/"+row.media_id;
    assert.equal((await fetch(base+url)).status,401);
    const file = await get(url);
    assert.equal(file.status,200);
    assert.equal(file.headers.get("content-type"),mime);
    assert.equal(file.headers.get("x-content-type-options"),"nosniff");
    assert.deepEqual(Buffer.from(await file.arrayBuffer()),bytes);
    const part = await fetch(base+url,{headers:{...auth,Range:"bytes=0-3"}});
    assert.equal(part.status,206);
    assert.deepEqual(Buffer.from(await part.arrayBuffer()),bytes.subarray(0,4));
    if (kind === "image") assert.match(row.content,/photo/);
  }
  const legacyFile = (await pool.query("UPDATE linked_messages SET media_path=(SELECT media_path FROM linked_messages WHERE session_id=$1 AND wa_message_id='img') WHERE session_id='legacy' AND wa_message_id='one' RETURNING id",[numberASession])).rows[0];
  assert.equal((await get("media/"+legacyFile.id)).status,404);
  let fail = true;
  const speech = createServer((req,res) => {
    req.resume();
    res.writeHead(fail ? 503 : 200,{"Content-Type":"application/json"});
    res.end(JSON.stringify({text:"screen me 4111 1111 1111 1111"}));
  }).listen(0,"127.0.0.1");
  try {
    await once(speech,"listening");
    const local = speech.address();
    assert(local && typeof local !== "string");
    await saveTranscribeConfig({enabled:true, model:"fixture", apiKey:"fixture",baseUrl:"http://127.0.0.1:"+local.port});
    await transcribeNumberA();
    const voiceFile = files.find((m:{type:string}) => m.type==="audio");
    assert.equal((await get("media/"+voiceFile.media_id)).status,200);
    assert.match(JSON.stringify(await list()),/Transcription failed/);
    fail=false;
    await transcribeNumberA();
    const saved = JSON.stringify(await list());
    assert.match(saved,/screen me/);
    assert.doesNotMatch(saved,/4111|Transcription failed/);
  } finally {
    speech.close();
  }
  const thumbnail = Buffer.from("/9j/4AAQSkZJRgABAgAAAQABAAD//gARTGF2YzU4LjEzNC4xMDAA/9sAQwAIBAQEBAQFBQUFBQUGBgYGBgYGBgYGBgYGBwcHCAgIBwcHBgYHBwgICAgJCQkICAgICQkKCgoMDAsLDg4OEREU/8QASgABAAAAAAAAAAAAAAAAAAAAAAEBAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIABAAEAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AAAP/9k=","base64");
  events!.emit("messages.upsert",{messages:[
    {...img,key:{...img.key,id:"thumb"},message:{imageMessage:{jpegThumbnail:thumbnail}}},
    {...img,key:{...img.key,id:"max"}},
    {...img,key:{...img.key,id:"excess"}},
  ]});
  await waitFor(async () => (await list()).filter((r:{media_status:string}) =>
    ["preview","stored","failed"].includes(r.media_status)).length===5);
  const after = await list();
  const preview = after.find((m:{media_status:string})=>m.media_status==="preview");
  assert.deepEqual(Buffer.from(await (await get("media/"+preview.media_id)).arrayBuffer()),thumbnail);
  const tooLarge = after.find((m:{media_status:string})=>m.media_status==="failed");
  assert.equal((await get("media/"+tooLarge.media_id)).status,404);
  assert.equal(after.filter((m:{media_status:string}) => m.media_status==="stored").length,3);
  events!.emit("messages.upsert",{messages:[{...voice,key:{...voice.key,id:"mp4-audio"},message:{audioMessage:{mimetype:"audio/mp4"}}}]});
  await waitFor(async () => (await list()).some((m:{media_mime:string}) => m.media_mime==="audio/mp4"));
  events!.emit("messages.upsert",{messages:[{...voice,key:{...voice.key,id:"aac"},message:{audioMessage:{mimetype:"audio/aac"}}}]});
  await waitFor(async () => (await list()).filter((m:{media_mime:string})=>m.media_mime==="audio/ogg").length===2);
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
  await pool.query(`
    WITH added AS (
      INSERT INTO linked_chats(session_id,jid,saved_name)
      SELECT $1,'page-'||i||'@s.whatsapp.net','Paging fixture' FROM generate_series(1,201) i
      RETURNING session_id,jid
    )
    INSERT INTO linked_messages(session_id,wa_message_id,chat_jid,sent_at,raw_type,text_body)
    SELECT session_id,jid,jid,'2020-01-01','text','fixture' FROM added`, [numberASession]);
  const first = await (await get("chats")).json();
  const second = await (await get("chats?offset=200")).json();
  assert.equal(first.length,200);
  assert.equal(second.length,2);
  assert.equal(new Set([...first,...second].map(row => row.id)).size,202);
  assert.ok(![...first,...second].some(row => row.id === legacy.id));
  const filtered = await (await get("chats?q=paging&offset=200")).json();
  assert.equal(filtered.length,1);
  assert.equal(filtered[0].id,second[1].id);
  assert.deepEqual(await (await get("chats?offset=202")).json(),[]);
  assert.equal((await fetch(base+"chats?offset=200")).status,401);
  const agentList = "../conversations?channel=agent&q=" + customer;
  assert.equal((await (await get(agentList)).json()).length,1);
  assert.deepEqual(await (await get(agentList+"&offset=1")).json(),[]);
  assert.equal((await fetch(base+agentList+"&offset=1")).status,401);
  console.log("Number A pairing, read-only intake, isolation, admin and agent authorization passed.");
} finally {
  await link.disconnect();
  server.close();
  await pool.end();
}
