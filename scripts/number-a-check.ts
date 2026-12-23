import {voiceQuestions} from "./activity-scenarios.ts";
import { createServer } from "node:http";
import { MAX_STORED_MEDIA_BYTES } from "../src/local-media.ts";
import { readNextWikiPhoto, transcribeNumberA } from "../src/number-a-media.ts";
import { saveTranscribeConfig } from "../src/transcribe.ts";
import { Readable } from "node:stream";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { WASocket } from "@whiskeysockets/baileys";
import { createApp } from "./reference/app.ts";
import { config, businessChannel } from "../src/config.ts";
import { pool, applySchema } from "../src/db.ts";
import { createNumberALink } from "../src/number-a-link.ts";
import { numberADigits, numberASession } from "../src/number-a.ts";
import { humanChannelContext } from "../src/conversation/agent.ts";
import { loadBossRuleTurn } from "./reference/boss-rules.ts";
import { buildConversationPrompt } from "../src/conversation/history.ts";
import { archiveCommand } from "./reference/conversation/archive.ts";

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
const clip = Buffer.from("0000ftypisomSyntheticVideoOnly");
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
      if (msg.key.id === "clip") return Readable.from([clip]);
      if (msg.key.id === "txt") return Readable.from([Buffer.from("Please follow up on Tuesday. Budget HKD 300")]);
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
  const wikiUrl = "chats/"+chats[0].id+"/wiki";
  assert.equal((await fetch(base+wikiUrl)).status,401);
  assert.equal((await get("chats/"+legacy.id+"/wiki")).status,404);
  const wiki = await get(wikiUrl);
  assert.equal(wiki.status,200);
  const page = JSON.stringify(await wiki.json());
  assert.match(page,/confirmed/);
  assert.doesNotMatch(page,/legacy-private|4111|media_path/);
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
  const mediaWiki = async () => (await (await get(wikiUrl)).json()).items as {
    id:string; type:string; text:string; topic:number; media_status?:string; media_id?:string;
  }[];
  const inline = await mediaWiki();
  for (const type of ["image","audio"]) {
    const saved = files.find((file:{type:string}) => file.type===type);
    const entry = inline.find(item => item.type===type && item.topic===(type==="image" ? 6 : 7));
    assert.equal(entry?.media_status,"stored");
    assert.equal(entry.media_id,saved.media_id);
    assert.doesNotMatch(entry.text,/no readable content|unavailable/);
    assert.equal((await get("media/"+entry.media_id)).status,200);
  }
  assert.doesNotMatch(JSON.stringify(inline),/media_path|mediaKey|data:image|data:audio|4111/);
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
  const photos = (await mediaWiki()).filter(item => item.topic===6);
  assert.deepEqual(photos.map(item=>item.media_status),["stored","stored","preview","failed"]);
  assert.equal(photos[2].media_id,preview.media_id);
  assert.equal(photos[3].media_id,tooLarge.media_id);
  await pool.query(`INSERT INTO linked_messages(session_id,wa_message_id,chat_jid,sent_at,raw_type,text_body)
    VALUES ($1,'old-photo',$2,now(),'image',E'Keep this caption\n[Picture unavailable]'),
           ($1,'old-voice',$2,now(),'audio','[Voice note unavailable]'),
           ($1,'old-video',$2,now(),'video','[Attachment could not be safely processed]')`,[numberASession,jid]);
  const missing = (await mediaWiki()).filter(item=>item.topic===0 && item.media_status==="unavailable");
  assert.ok(missing.some(item=>item.type==="image" && item.text==="Keep this caption"));
  assert.ok(missing.some(item=>item.type==="audio" && !item.text));
  assert.ok(missing.some(item=>item.type==="video" && !item.text && !item.media_id));
  const more = wikiUrl+"?media=image&offset=4";
  assert.equal((await fetch(base+more)).status,401);
  assert.equal((await get("chats/"+legacy.id+"/wiki?media=image")).status,404);
  assert.equal((await get(wikiUrl+"?media=invalid")).status,400);
  assert.equal((await get(wikiUrl+"?media=audio&offset=-1")).status,400);
  assert.equal((await get(more+"&q="+"x".repeat(81))).status,400);
  const additional = (await (await get(more)).json()).items;
  assert.equal(additional.length,1);
  assert.equal(additional[0].topic,6);
  assert.equal(additional[0].topic_count,5);
  assert.equal((await (await get(wikiUrl+"?media=audio&q=screen")).json()).items.length,1);
  assert.equal((await (await get(wikiUrl+"?media=audio&q=caption")).json()).items.length,0);
  await pool.query("DELETE FROM linked_messages WHERE session_id=$1 AND wa_message_id IN ('old-photo','old-voice','old-video')",[numberASession]);
  events!.emit("messages.upsert",{messages:[{...voice,key:{...voice.key,id:"mp4-audio"},message:{audioMessage:{mimetype:"audio/mp4"}}}]});
  await waitFor(async () => (await list()).some((m:{media_mime:string}) => m.media_mime==="audio/mp4"));
  events!.emit("messages.upsert",{messages:[{...voice,key:{...voice.key,id:"aac"},message:{audioMessage:{mimetype:"audio/aac"}}}]});
  await waitFor(async () => (await list()).filter((m:{media_mime:string})=>m.media_mime==="audio/ogg").length===2);
  const video = {...inbound,key:{...inbound.key,id:"clip"},message:{videoMessage:{mimetype:"video/mp4"}}};
  const txt = {...inbound,key:{...inbound.key,id:"txt"},message:{documentMessage:{mimetype:"text/plain"}}};
  const requests:string[] = [];
  const vision = createServer(async (req,res) => {
    let body = "";
    for await (const part of req) body += part;
    requests.push(body);
    res.writeHead(200,{"content-type":"application/json"});
    res.end(JSON.stringify(req.url==="/v1beta/interactions"
      ? {status:"completed",steps:[{type:"model_output",content:[{type:"text",text:"Video shows a blue sample 4111 1111 1111 1111"}]}]}
      : {choices:[{message:{content:"Photo shows a red sample 4111 1111 1111 1111"}}]}));
  }).listen(0,"127.0.0.1");
  try {
    await once(vision,"listening");
    const at = vision.address();
    assert(at && typeof at !== "string");
    const endpoint = "http://127.0.0.1:"+at.port;
    process.env.NODE_ENV="test";
    process.env.GEMINI_VIDEO_TEST_ORIGIN=endpoint;
    config.geminiVideoApiKey="test-video";
    await pool.query("UPDATE llm_routes SET enabled=false");
    await pool.query("INSERT INTO llm_routes(provider,model,base_url,api_key) VALUES ('openai','fixture-photo',$1,'fixture-key')",[endpoint]);
    const change = (enabled:boolean,xhr=true) => fetch(base+"wiki-settings",{method:"POST",
      headers:{...auth,"content-type":"application/json",...(xhr ? {"X-Requested-With":"yunimemory"}:{})},
      body:JSON.stringify({image:enabled,video:enabled})});
    assert.equal((await fetch(base+"wiki-settings")).status,401);
    assert.equal((await change(true,false)).status,403);
    await readNextWikiPhoto();
    events!.emit("messages.upsert",{messages:[video,txt]});
    await waitFor(async () => JSON.stringify(await list()).includes("Tuesday"));
    assert.equal(requests.length,0);
    assert.ok(!(await list()).some((r:{retry_video:boolean})=>r.retry_video));
    assert.equal((await change(true)).status,200);
    assert.ok((await list()).some((r:{retry_video:boolean})=>r.retry_video));
    await readNextWikiPhoto();
    await readNextWikiPhoto();
    const beforeClip = downloads;
    events!.emit("messaging-history.set",{messages:[video,video,
      {...video,key:{...video.key,id:"oversize"},message:{videoMessage:{mimetype:"video/mp4",fileLength:16777217}}},
      {...video,key:{...video.key,id:"once"},message:{viewOnceMessage:{message:video.message}}}]});
    await waitFor(async () => JSON.stringify(await list()).includes("blue sample"));
    await pool.query("UPDATE linked_messages SET visual_attempt_at=now()-interval '10 minutes' WHERE wa_message_id='clip'");
    events!.emit("messages.upsert",{messages:[video]});
    await delay(120);
    assert.equal(downloads,beforeClip+1);
    assert.ok(!(await list()).some((r:{retry_video:boolean})=>r.retry_video));
    assert.equal(requests.length,2);
    assert.ok(requests[0].includes(picture.toString("base64")));
    assert.ok(requests[1].includes(clip.toString("base64")));
    assert.equal(JSON.parse(requests[1]).store,false);
    const stored = await pool.query("SELECT * FROM linked_messages WHERE session_id=$1 AND raw_type='video'",[numberASession]);
    assert.equal(stored.rowCount,2);
    assert.ok(stored.rows.every(r=>!r.media_path));
    assert.ok(!JSON.stringify(stored.rows).includes(clip.toString("base64")));
    const record = await (await get(wikiUrl)).json();
    assert.ok(record.items.some((r:{topic:number;text:string})=>r.topic===2 && r.text.includes("HKD 300")));
    assert.match(JSON.stringify(record),/blue sample/);
    assert.match(JSON.stringify(record),/red sample/);
    assert.doesNotMatch(JSON.stringify(record),/4111|fixture-key|media_path/);
    assert.equal((await (await get("chats?q=blue%20sample")).json()).length,1);
    assert.equal((await change(false)).status,200);
    const adminAnswer = await fetch(base+"../agent-chat",{method:"POST",
      headers:{...auth,"Content-Type":"application/json","X-Requested-With":"yunimemory"},
      body:JSON.stringify({text:"What is customer Fixture saved name’s budget?",
        history:[{text:"Unrelated question",reply:"SENTINEL_OTHER_THREAD"}]})});
    assert.equal(adminAnswer.status,200);
    assert.equal((await adminAnswer.json()).private,true);
    const privatePrompt = JSON.parse(requests.at(-1)!);
    assert.equal(privatePrompt.tools,undefined);
    assert.equal(privatePrompt.messages.length,2);
    assert.match(JSON.stringify(privatePrompt),/HKD 300/);
    assert.doesNotMatch(JSON.stringify(privatePrompt),/SENTINEL_OTHER_THREAD|legacy-private|4111 1111/);
    assert.equal(sends,0);
  } finally {
    vision.close();
  }
  const { rows:[turn] } = await pool.query(`
    WITH c AS (INSERT INTO contacts(wa_id) VALUES ($1) RETURNING id),
    cv AS (INSERT INTO conversations(contact_id,business_phone_number_id,channel) SELECT id,$2,'agent' FROM c RETURNING id),
    m AS (INSERT INTO messages(wa_message_id,conversation_id,direction,type,text_body,sent_at,raw)
          SELECT 'trigger-a',id,'inbound','text',$3,now(),'{}' FROM cv RETURNING id,conversation_id)
    INSERT INTO agent_runs(conversation_id,trigger_message_id,status) SELECT conversation_id,id,'running' FROM m
    RETURNING id,conversation_id,trigger_message_id`,[customer,config.channels.agent!.phoneNumberId,"/archive +"+customer]);
  const context = await humanChannelContext(turn.conversation_id,turn.trigger_message_id,customer);
  assert.match(context!,/confirmed/);
  assert.match(context!,/blue sample/);
  assert.match(context!,/red sample/);
  assert.match(context!,/screen me/);
  assert.match(context!,/HKD 300/);
  assert.doesNotMatch(context!,/legacy-private/);
  assert.equal(await humanChannelContext(turn.conversation_id,turn.trigger_message_id,other),null);
  const command = {conversationId:turn.conversation_id,triggerMessageId:turn.trigger_message_id,waId:customer,afterId:"0"};
  assert.equal(typeof await archiveCommand(turn.id,command),"string");
  await pool.query("INSERT INTO boss_numbers(wa_id,archive_grant) VALUES ($1,gen_random_uuid())",[customer]);
  const allowed = await archiveCommand(turn.id,command);
  assert.ok(allowed && typeof allowed === "object" && allowed.text.includes("confirmed"));
  await pool.query(`INSERT INTO linked_messages(session_id,wa_message_id,chat_jid,sent_at,raw_type,text_body)
    SELECT $1,'filler-'||i,$2,now()-interval '1 hour','text','Thanks' FROM generate_series(1,40) i`,[numberASession,jid]);
  await pool.query("UPDATE messages SET text_body=$2 WHERE id=$1",[turn.trigger_message_id,"/wiki +"+customer]);
  const highlights = await archiveCommand(turn.id,command);
  assert.ok(highlights && typeof highlights === "object");
  assert.match(highlights.text,/confirmed/);
  assert.match(highlights.text,/blue sample/);
  assert.match(highlights.text,/HKD 300/);
  assert.doesNotMatch(highlights.text,/legacy-private/);
  assert.match((await humanChannelContext(turn.conversation_id,turn.trigger_message_id,customer))!,/red sample/);
  const {rows:[spoken]} = await pool.query(`
    WITH c AS (INSERT INTO contacts(wa_id) VALUES ($1) RETURNING id),
    cv AS (INSERT INTO conversations(contact_id,business_phone_number_id,channel) SELECT id,$2,'agent' FROM c RETURNING id),
    m AS (INSERT INTO messages(wa_message_id,conversation_id,direction,type,sent_at,raw,source)
          SELECT 'voice-lookup',id,'inbound','audio',now(),'{}','webhook' FROM cv RETURNING id,conversation_id),
    a AS (INSERT INTO media(message_id,wa_media_id,kind,status) SELECT id,'voice-lookup','audio','stored' FROM m RETURNING id),
    t AS (INSERT INTO transcripts(media_id,model,text) SELECT id,'fixture',$3 FROM a)
    INSERT INTO agent_runs(conversation_id,trigger_message_id,status) SELECT conversation_id,id,'running' FROM m
    RETURNING id,conversation_id,trigger_message_id`,[other,config.channels.agent!.phoneNumberId,"請幫我總結下 Fixture Saved Name 嘅要求呀。"]);
  const voiceRun = {conversationId:spoken.conversation_id,triggerMessageId:spoken.trigger_message_id,waId:other,afterId:"0"};
  const lookup = () => archiveCommand(spoken.id,voiceRun);
  await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1)",[other]);
  const defaultAccess = await lookup();
  assert.ok(defaultAccess && typeof defaultAccess === "object" && defaultAccess.grant);
  await pool.query("UPDATE boss_numbers SET archive_grant=NULL WHERE wa_id=$1",[other]);
  assert.match(String(await lookup()),/權限/);
  await pool.query("UPDATE boss_numbers SET archive_grant=gen_random_uuid() WHERE wa_id=$1",[other]);
  await pool.query(`INSERT INTO linked_messages(session_id,wa_message_id,chat_jid,sent_at,raw_type,text_body,from_me)
    VALUES ($1,'needs',$2,now(),'text','需要藍色樣板',false),($1,'promise',$2,now(),'text','明天送到 STAFF_ONLY',true)`,[numberASession,jid]);
  const digest = await lookup();
  assert.ok(digest && typeof digest === "object" && digest.grant);
  assert.ok(digest.grant !== defaultAccess.grant);
  assert.match(digest.text,/需要藍色樣板/);
  assert.doesNotMatch(digest.text,/STAFF_ONLY|legacy-private|confirmed/);
  assert.match(String(await archiveCommand(spoken.id,{...voiceRun,waId:customer})),/權限/);
  await pool.query("INSERT INTO linked_chats(session_id,jid,saved_name) VALUES ($1,'88776655@lid','Fixture saved name')",[numberASession]);
  const ambiguous = await lookup();
  const clarificationText=(result:Awaited<ReturnType<typeof lookup>>) => {
    assert.ok(result && typeof result==="object" && result.clarification && !result.customer && !result.analysis);
    return result.text;
  };
  assert.match(clarificationText(ambiguous),/完整.*電話/);
  await pool.query("DELETE FROM linked_chats WHERE session_id=$1 AND jid='88776655@lid'",[numberASession]);
  await pool.query("UPDATE transcripts SET text='幫我總結下 Verified shop 嘅要求呀。' WHERE media_id=(SELECT id FROM media WHERE message_id=$1)",[spoken.trigger_message_id]);
  assert.equal(clarificationText(await lookup()),clarificationText(ambiguous));
  const askVoice = async (text:string) => {
    await pool.query("UPDATE transcripts SET text=$2 WHERE media_id=(SELECT id FROM media WHERE message_id=$1)",[spoken.trigger_message_id,text]);
    return lookup();
  };
  await pool.query(`UPDATE linked_chats SET saved_name='Morgan Chan',verified_name=NULL,notify_name='Morgan'
    WHERE session_id=$1 AND jid=$2`,[numberASession,jid]);
  const visible = await (await get("chats?q=morgan")).json();
  assert.equal(visible[0].profile_name,"Morgan");
  assert.equal(visible[0].saved_name,"Morgan Chan");
  await pool.query(`INSERT INTO linked_messages(session_id,wa_message_id,chat_jid,sent_at,raw_type,text_body)
    VALUES ($1,'sample-sensitive',$2,now(),'text','fixture@example.com fixture-token-abc987')`,[numberASession,jid]);
  const direct = await askVoice("morgan发了什么消息给我");
  assert.ok(direct && typeof direct==="object" && !direct.analysis);
  assert.match(direct.text,/Morgan Chan[\s\S]*需要藍色樣板/);
  assert.doesNotMatch(direct.text,/STAFF_ONLY|legacy-private/);
  const askConsole = async (text:string) => {
    const response = await fetch(base+"../agent-chat",{method:"POST",
      headers:{...auth,"Content-Type":"application/json","X-Requested-With":"yunimemory"},
      body:JSON.stringify({text})});
    assert.equal(response.status,200);
    assert.equal(response.headers.get("cache-control"),"no-store");
    return response.json();
  };
  const counts = async () => (await pool.query(`SELECT (SELECT count(*) FROM messages) AS messages,
    (SELECT count(*) FROM agent_runs) AS runs, (SELECT count(*) FROM conversations) AS conversations`)).rows[0];
  const originalCounts = await counts();
  const note=await askConsole("Remember that our company offers translation services.");
  assert.match(note.reply,/read-only.*No business note was saved/);
  assert.equal(note.private,true);
  for(const query of ["你唔知number A係邊個？ Number A就係我哋嘅 WhatsApp Business。","Number A 是我们的客服号","Who is Number A?","號碼 A 是誰？"]) {
    const system=await askConsole(query);
    assert.equal(system.private,true);
    assert.equal(system.focus,undefined);
    assert.match(system.reply,/WhatsApp Business/);
    assert.doesNotMatch(system.reply,/Morgan|完整姓名|Number [AB]|full saved name/iu);
  }
  const simulated = await askConsole("morgan发了什么消息给我");
  assert.equal(simulated.private,true);
  assert.equal(simulated.reply,direct.text);
  assert.doesNotMatch(simulated.reply,/fixture-token-abc987/);
  assert.match(simulated.reply,/LOGIN DETAILS HIDDEN/);
  assert.match((await askConsole("/wiki +"+customer+" 藍色")).reply,/需要藍色樣板/);
  assert.match((await askConsole("/archive +"+customer+" 藍色")).reply,/需要藍色樣板/);
  assert.match((await askConsole("number a 信息")).reply,/最近的客戶對話/);
  assert.match((await askConsole("可以知道我最近联系的客户的信息吗")).reply,/Morgan/);
  assert.match((await askConsole("幫我總結下 Morgan 嘅要求呀。")).reply,/需要藍色樣板/);
  assert.deepEqual(await counts(),originalCounts);
  assert.equal(sends,0);
  const fullName = await askVoice("What did Morgan Chan send me?");
  assert.ok(fullName && typeof fullName==="object" && fullName.text.includes("需要藍色樣板"));
  const firstNameQuery = "what did morgan send me recently";
  await pool.query("UPDATE linked_chats SET notify_name=NULL WHERE session_id=$1 AND jid=$2",[numberASession,jid]);
  const firstNameReply = await askConsole(firstNameQuery);
  assert.equal(firstNameReply.private,true);
  assert.equal(firstNameReply.reply,fullName.text);
  assert.doesNotMatch(firstNameReply.reply,/STAFF_ONLY|legacy-private|fixture-token-abc987/);
  for(const name of ["morgan","Morgan Chan.","my customer morgan","tell me about our client Morgan","我個客 Morgan","我的客户Morgan"]) {
    const spoken=await askVoice(name);
    assert.ok(spoken && typeof spoken==="object" && spoken.analysis);
    assert.match(spoken.analysis.evidence,/需要藍色樣板/);
    assert.doesNotMatch(spoken.analysis.evidence,/fixture-token-abc987|legacy-private/);
  }
  const spokenFirstName = await askVoice(firstNameQuery);
  assert.ok(spokenFirstName && typeof spokenFirstName==="object" && spokenFirstName.grant);
  assert.equal(spokenFirstName.text,fullName.text);
  assert.equal((await askConsole("morgan发了什么消息给我")).reply,direct.text);
  for (const [verified,notify] of [["Morgan Lee",null],["Different name","Morgan Lee"]]) {
    await pool.query("INSERT INTO linked_chats(session_id,jid,verified_name,notify_name) VALUES ($1,'88776655@lid',$2,$3)",
      [numberASession,verified,notify]);
    const clarification = (await askConsole(firstNameQuery)).reply;
    assert.match(clarification,/full saved name/);
    assert.doesNotMatch(clarification,/Morgan Chan|需要藍色樣板/);
    assert.equal(clarificationText(await askVoice(firstNameQuery)),clarification);
    assert.equal(clarificationText(await askVoice("morgan")),clarification);
    assert.equal(clarificationText(await askVoice("my customer morgan")),clarification);
    assert.equal((await askConsole("my customer morgan")).reply,clarification);
    assert.equal((await askConsole("morgan")).reply,clarification);
    assert.equal(clarificationText(await askVoice("what is info about morgan")),clarification);
    assert.equal((await askConsole("what is info about morgan")).reply,clarification);
    const clarified=await askVoice("I mean morgan chan");
    assert.ok(clarified && typeof clarified==="object" && clarified.analysis);
    assert.match(clarified.analysis.evidence,/需要藍色樣板/);
    assert.doesNotMatch(clarified.analysis.evidence,/fixture-token-abc987|legacy-private/);
    const consoleOverview=await askConsole("I mean morgan chan");
    assert.equal(consoleOverview.private,true);
    assert.match(consoleOverview.reply,/Morgan Chan/);
    assert.doesNotMatch(consoleOverview.reply,/fixture-token-abc987|legacy-private/);
    assert.equal((await askConsole("What did Morgan Chan send me?")).reply,fullName.text);
    await pool.query("DELETE FROM linked_chats WHERE session_id=$1 AND jid='88776655@lid'",[numberASession]);
  }
  assert.match(clarificationText(await askVoice("What did Morg send me?")),/full saved name/);
  for(const question of [...voiceQuestions,"我今天 WhatsApp 跟谁沟通？","how many custom do i have"]) {
    const spoken=await askVoice(question);
    assert.ok(spoken && typeof spoken==="object" && spoken.activity);
    assert.equal(spoken.text,(await askConsole(question)).reply);
    if(question.includes("我")) assert.match(spoken.text,/有往来的客户/);
    else assert.match(spoken.text,/Distinct customer contacts/);
    assert.doesNotMatch(spoken.text,/legacy-private|STAFF_ONLY|Google Drive/);
  }
  const recent = await askVoice("可以知道我最近联系的客户的信息吗");
  assert.ok(recent && typeof recent==="object" && recent.grant);
  assert.match(recent.text,/团队最近联系的客户[\s\S]+Morgan/);
  assert.doesNotMatch(recent.text,/legacy-private|STAFF_ONLY/);
  await pool.query(`INSERT INTO linked_messages(session_id,wa_message_id,chat_jid,sent_at,raw_type,text_body)
    VALUES ($1,'old-specific',$2,now()-interval '45 days','text','Orchid velvet sample')`,[numberASession,jid]);
  const material = await askVoice("What did Morgan say about velvet?");
  assert.ok(material && typeof material==="object" && material.analysis);
  assert.match(material.analysis.evidence,/Orchid velvet sample/);
  const question = await askVoice("客戶 Morgan 的預算是多少？");
  assert.ok(question && typeof question==="object" && question.analysis);
  assert.match(question.analysis.evidence,/HKD 300/);
  assert.doesNotMatch(question.analysis.evidence,/legacy-private/);
  assert.doesNotMatch(question.analysis.evidence,/fixture-token-abc987/);
  assert.equal(await question.analysis.authorize(),true);
  await pool.query("UPDATE boss_numbers SET archive_grant=NULL WHERE wa_id=$1",[other]);
  assert.equal(await question.analysis.authorize(),false);
  assert.match(String(await lookup()),/權限/);
  assert.match(String(await askVoice("morgan发了什么消息给我")),/權限/);
  assert.match(String(await askVoice("可以知道我最近联系的客户的信息吗")),/權限/);
  await pool.query("UPDATE boss_numbers SET archive_grant=gen_random_uuid() WHERE wa_id=$1",[other]);
  assert.equal(await question.analysis.authorize(),false);
  await pool.query("INSERT INTO linked_chats(session_id,jid,saved_name) VALUES ($1,'88776655@lid','Morgan Lam')",[numberASession]);
  assert.match(clarificationText(await askVoice("morgan发了什么消息给我")),/完整.*电话/);
  assert.match((await askConsole("morgan发了什么消息给我")).reply,/完整.*电话/);
  await pool.query("DELETE FROM linked_chats WHERE session_id=$1 AND jid='88776655@lid'",[numberASession]);
  await askVoice("number a 信息");
  const {rows:[batch]} = await pool.query(`WITH t AS (
    INSERT INTO messages(wa_message_id,conversation_id,direction,type,text_body,sent_at,raw,source)
    VALUES ('second-question',$1,'inbound','text','morgan发了什么消息给我',now(),'{}','webhook')
    RETURNING id,conversation_id)
    INSERT INTO agent_runs(conversation_id,trigger_message_id,status) SELECT conversation_id,id,'running' FROM t
    RETURNING id,trigger_message_id`,[spoken.conversation_id]);
  const together = ()=>archiveCommand(batch.id,{...voiceRun,triggerMessageId:batch.trigger_message_id});
  const pair = await together();
  assert.ok(pair && typeof pair==="object" && pair.text.includes("需要藍色樣板"));
  await pool.query("UPDATE messages SET source='api' WHERE id=$1",[spoken.trigger_message_id]);
  assert.match(String(await together()),/權限/);
  await pool.query("UPDATE messages SET source='webhook' WHERE id=$1",[spoken.trigger_message_id]);
  await askVoice("最近有哪些客户联系了我？");
  assert.match(String(await together()),/每次/);
  await askVoice("幫我總結下 Verified shop 嘅要求呀。");

  await pool.query("UPDATE boss_numbers SET archive_grant=NULL WHERE wa_id=$1",[other]);
  const {rows:[follow]} = await pool.query(`INSERT INTO messages(wa_message_id,conversation_id,direction,type,text_body,sent_at,raw)
    VALUES ('remember-lookup',$1,'inbound','text','記住',now(),'{}') RETURNING id`,[spoken.conversation_id]);
  assert.equal((await loadBossRuleTurn(spoken.conversation_id,spoken.trigger_message_id,follow.id)).preceding,null);
  const history = await buildConversationPrompt({conversationId:spoken.conversation_id,triggerMessageId:follow.id,instructions:[],boss:true});
  assert.doesNotMatch(JSON.stringify(history.prompt),/Verified shop|需要藍色樣板|morgan/i);
  await link.disconnect();
  await link.restore();
  assert.equal(attempts,3);
  assert.equal((await (await get("status")).json()).chats,1);
  const source = "chats/"+chats[0].id+"/messages?message="+rows[0].message_id;
  assert.equal((await (await get(source)).json()).length,1);
  assert.equal((await fetch(base+source)).status,401);
  assert.equal((await get("chats/"+chats[0].id+"/messages?message="+legacyFile.id)).status,404);
  const matches = await (await get(wikiUrl+"?q=Budget")).json();
  assert.ok(matches.items.length>0 && matches.items.every((r:{text:string})=>r.text.includes("Budget")));
  assert.equal((await (await get(wikiUrl+"?q=%25")).json()).items.length,0);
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
  assert.equal((await get("chats/"+first[1].id+"/messages?message="+rows[0].message_id)).status,404);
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
  await pool.query("UPDATE linked_chats SET title='same-minute' WHERE session_id=$1 AND jid=$2",[numberASession,jid]);
  await pool.query(`INSERT INTO linked_chats(session_id,jid,title,phone_digits)
    VALUES ($1,'889977665544@lid','same-minute',$2)`,[numberASession,customer]);
  await pool.query(`INSERT INTO linked_messages(session_id,wa_message_id,chat_jid,sent_at,raw_type,text_body)
    SELECT $1,'unresolved','889977665544@lid',max(sent_at),'text','Unresolved price marker'
    FROM linked_messages WHERE session_id=$1 AND chat_jid=$2`,[numberASession,jid]);
  assert.doesNotMatch((await humanChannelContext(turn.conversation_id,turn.trigger_message_id,customer))!,/Unresolved/);
  assert.doesNotMatch(JSON.stringify(await (await get(wikiUrl)).json()),/Unresolved/);
  await pool.query(`INSERT INTO linked_messages(session_id,wa_message_id,chat_jid,sent_at,raw_type,text_body,from_me)
    VALUES ($1,'old-orchid',$2,now()-interval '3 days','text',repeat('background ',50)||'Orchid pickup at Gate 8',true),
           ($1,'future-orchid',$2,now()+interval '1 day','text','Orchid future canary',true),
           ($1,'bad-audio',$2,now()-interval '2 minutes','audio','[Voice note unavailable]',false)`,[numberASession,jid]);
  await pool.query("UPDATE messages SET text_body='Where is the Orchid pickup?' WHERE id=$1",[turn.trigger_message_id]);
  const lookupContext = () => humanChannelContext(turn.conversation_id,turn.trigger_message_id,customer);
  const brief = (await lookupContext())!;
  assert.match(brief,/Gate 8/);
  assert.doesNotMatch(brief,/unavailable|no readable content|future canary|Unresolved|media_path|legacy-private/i);
  const facts = JSON.parse(brief);
  assert.equal(facts.source,"Customer conversations");
  assert.equal(facts.evidence[0].speaker,"Staff");
  assert.match(facts.evidence[0].excerpt,/Gate 8/);
  assert.ok(facts.evidence[0].ref);
  assert.equal((brief.match(/Thanks/g) ?? []).length,0);
  assert.ok(brief.length<=3800);
  const priorLimit = config.agent.humanHistoryLimit;
  config.agent.humanHistoryLimit = 1;
  assert.equal(JSON.parse((await lookupContext())!).evidence.length,1);
  assert.match((await lookupContext())!,/Gate 8/);
  config.agent.humanHistoryLimit = 0;
  assert.equal(await lookupContext(),null);
  config.agent.humanHistoryLimit = priorLimit;
  console.log("Number A pairing, read-only intake, isolation, admin and agent authorization passed.");
} finally {
  await link.disconnect();
  server.close();
  await pool.end();
}
