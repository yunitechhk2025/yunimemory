import {customerScenarios,directory} from "./customer-scenarios.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createApp } from "./reference/app.ts";
import { config } from "../src/config.ts";
import { applySchema,pool } from "../src/db.ts";
import { numberASession,numberADigits } from "../src/number-a.ts";
import { syncNextCustomer } from "../src/customer/store.ts";
import { archiveCommand, continueCustomer } from "./reference/conversation/archive.ts";
import { answerCustomerQuestion } from "./reference/conversation/customer-chats.ts";
import { deliverPrepared } from "./reference/conversation/delivery.ts";

const db=new URL(config.databaseUrl);
assert.equal(db.hostname,"127.0.0.1");
assert.match(db.pathname,/^\/yuni_learning_test_[a-f0-9]{12}$/);
assert.equal(config.channels.agent?.phoneNumberId,"learning-test");
const server=createApp(()=>assert.fail("Unexpected action")).listen(0,"127.0.0.1");
const original=globalThis.fetch;
const email="fixture.sales@example.org", own="team@example.org";
const boss="85290001212",phone="85290001211";
const prompts:string[]=[],phrasing:string[]=[];
let failDrive=false, wrongBearer=false, paused=false;
let waiting!:()=>void,resume!:()=>void;
const started=new Promise<void>(resolve=>waiting=resolve),released=new Promise<void>(resolve=>resume=resolve);
let account="one";
globalThis.fetch=async(input,init)=>{
  const url=new URL(String(input));
  if (url.hostname==="127.0.0.1") return original(input,init);
  if (url.hostname==="oauth2.googleapis.com") {
    const key=new URLSearchParams(String(init?.body)).get("refresh_token");
    if (paused) {waiting();await released}
    return Response.json({access_token:key,expires_in:3600});
  }
  if (url.hostname==="sales.invalid") {
    const payload=JSON.parse(String(init?.body));
    if(payload.messages[0].content.startsWith("Write one short natural sentence")){
      phrasing.push(String(init?.body));
      return Response.json({choices:[{message:{content:"{}"},finish_reason:"stop"}]});
    }
    prompts.push(String(init?.body));
    return Response.json({choices:[{message:{role:"assistant",content:"Status fixture"},finish_reason:"stop"}],
      usage:{prompt_tokens:100,completion_tokens:5}});
  }
  if (new Headers(init?.headers).get("Authorization")!=="Bearer "+account || (init?.method??"GET")!=="GET") wrongBearer=true;
  if (url.pathname.endsWith("/messages")) return Response.json({messages:[{id:"mail1"},{id:"mail2"}]});
  if (url.hostname==="gmail.googleapis.com") {
    const id=url.pathname.split("/").pop();
    return Response.json({id,labelIds:["INBOX"],internalDate:String(Date.now()),snippet:"4111 1111 1111 1111",
      payload:{headers:[{name:"From",value:id==="mail1"?"Fixture <"+email+">":"Wrong <other@example.org>"},
        {name:"To",value:own},{name:"Subject",value:id==="mail1"?"REVISED_QUOTE":"OTHER_SECRET"}]}});
  }
  if (url.pathname.endsWith("/files")) return failDrive ? new Response("unavailable",{status:503}) : Response.json({files:[
    {id:"f1",name:"DRIVE_MARKER",modifiedTime:new Date().toISOString(),permissions:[{type:"user",emailAddress:email}]},
    {id:"f2",name:"OTHER_SECRET",modifiedTime:new Date().toISOString(),permissions:[{type:"group",emailAddress:email}]}]});
  if (url.pathname.endsWith("/events")) return Response.json({items:[
    {id:"e1",status:"confirmed",summary:"MEETING_MARKER",start:{date:"2027-01-01"},attendees:[{email,responseStatus:"tentative"}]},
    {id:"e2",status:"cancelled",summary:"OTHER_SECRET",attendees:[{email}]}]});
  throw Error("Unexpected call");
};
try {
  await applySchema();
  if (!server.listening) await once(server,"listening");
  const address=server.address();
  assert.ok(address && typeof address!=="string");
  const api="http://127.0.0.1:"+address.port+"/admin/api/";
  const auth={Authorization:"Basic "+Buffer.from("admin:fixture-admin").toString("base64")};
  const post=(path:string,body:unknown,xhr=true)=>fetch(api+path,{method:"POST",headers:{...auth,
    "Content-Type":"application/json",...(xhr?{"X-Requested-With":"yunimemory"}:{})},body:JSON.stringify(body)});
  await pool.query("INSERT INTO linked_sessions(id,phone) VALUES ($1,$2) ON CONFLICT(id) DO UPDATE SET phone=$2",[numberASession,numberADigits]);
  const chat=async(session:string,num:string)=>{
    const {rows:[row]}=await pool.query(`INSERT INTO linked_chats(session_id,jid,phone_digits,saved_name)
      VALUES ($1,$2||'@s.whatsapp.net',$2,$3) RETURNING id,jid`,[session,num,num===phone?"Skyler Lau":"Other"]);
    await pool.query(`INSERT INTO linked_messages(session_id,chat_jid,wa_message_id,raw_type,sent_at,text_body)
      VALUES ($1,$2,$3,'text',now(),'WA_MARKER original request')`,[session,row.jid,randomUUID()]);
    return "number-a/chats/"+row.id+"/sources";
  };
  const path=await chat(numberASession,phone),other=await chat(numberASession,"85290001213"),old=await chat("legacy",phone);
  await pool.query(`INSERT INTO google_account(client_id,client_secret,email,refresh_token) VALUES ('fixture','fixture',$1,$2)
    ON CONFLICT(id) DO UPDATE SET email=$1,refresh_token=$2`,[own,account]);
  await pool.query("INSERT INTO llm_routes(provider,model,base_url,api_key,priority) VALUES ('openai','customer-check','https://sales.invalid','fixture',-250)");
  const state=async()=>(await fetch(api+path,{headers:auth})).json();
  const link=async()=>({action:"link",email,account:(await state()).account});
  const first=await link();
  assert.equal((await fetch(api+path)).status,401);
  assert.equal((await fetch(api+old,{headers:auth})).status,404);
  assert.equal((await post(path,first,false)).status,403);
  assert.equal((await post(old,first)).status,409);
  assert.equal((await post(path,{...first,email:own})).status,409);
  assert.equal((await post(path,{...first,email:"bad address"})).status,400);
  assert.equal((await post(path,first)).status,201);
  assert.equal((await post(other,first)).status,409);
  await applySchema();
  assert.equal((await Promise.all([syncNextCustomer(),syncNextCustomer()])).filter(Boolean).length,1);
  const info=await state();
  assert.deepEqual(info.sources.map((s:{count:number})=>s.count),[1,1,1]);
  assert.doesNotMatch(JSON.stringify(info),/MARKER|REVISED/);
  const {rows:[cv]}=await pool.query(`WITH c AS (INSERT INTO contacts(wa_id) VALUES ($1) RETURNING id)
    INSERT INTO conversations(contact_id,business_phone_number_id,channel) SELECT id,'learning-test','agent' FROM c RETURNING id`,[boss]);
  const ask=async(text="Skyler status",previous?:string)=>{
    const {rows:[r]}=await pool.query(`WITH m AS (INSERT INTO messages(wa_message_id,conversation_id,direction,type,text_body,sent_at,raw,source)
      VALUES ($1,$2,'inbound','text',$3,now(),'{}','webhook') RETURNING id)
      INSERT INTO agent_runs(conversation_id,trigger_message_id,status) SELECT $2,id,'running' FROM m RETURNING id,trigger_message_id`,
      [randomUUID(),cv.id,text]);
    return archiveCommand(r.id,{conversationId:cv.id,triggerMessageId:r.trigger_message_id,waId:boss,afterId:previous ?? String(BigInt(r.trigger_message_id)-1n)});
  };
  const bareNames=["skyler","skyler lau"];
  const overviewQuestions=["my customer skyler","what is info about skyler","I mean skyler lau",...bareNames];
  assert.equal((await post("agent-chat",{text:"skyler"},false)).status,403);
  assert.equal((await fetch(api+"agent-chat",{method:"POST",headers:{"Content-Type":"application/json","X-Requested-With":"yunimemory"},body:JSON.stringify({text:"skyler"})})).status,401);
  for (const text of overviewQuestions) assert.equal(await ask(text),undefined);
  assert.equal(await ask(),undefined);
  await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1)",[boss]);
  const run=await ask();
  assert.ok(run && typeof run==="object" && run.analysis?.context?.revision);
  assert.match(run.text,/Gmail 1.*Drive 1.*Calendar 1/);
  assert.equal((await answerCustomerQuestion(run.analysis)).text,"Status fixture");
  assert.match(prompts[0],/WA_MARKER/);
  for (const word of ["REVISED_QUOTE","DRIVE_MARKER","MEETING_MARKER","tentative","CARD REMOVED"]) assert.ok(prompts[0].includes(word),word);
  assert.doesNotMatch(prompts[0],/OTHER_SECRET|4111 1111|fixture.sales@/);
  assert.equal(JSON.parse(prompts[0]).tools,undefined);
  const preview=await (await post("agent-chat",{text:"Skyler status"})).json();
  assert.equal(preview.private,true);
  assert.match(preview.reply,/WhatsApp only/);
  assert.doesNotMatch(prompts[1],/REVISED_QUOTE|DRIVE_MARKER|MEETING_MARKER/);
  const scoped=await ask("Number A Skyler status");
  assert.ok(scoped && typeof scoped==="object" && scoped.analysis?.context);
  assert.equal(scoped.analysis.context.facts.length,0);
  const chatOnly=await ask("What did Skyler send me recently?");
  assert.ok(chatOnly && typeof chatOnly==="object" && !chatOnly.analysis);
  assert.doesNotMatch(chatOnly.text,/REVISED_QUOTE|DRIVE_MARKER|MEETING_MARKER/);
  await pool.query("UPDATE boss_numbers SET archive_grant=NULL WHERE wa_id=$1",[boss]);
  assert.equal(await run.analysis.authorize(),false);
  await assert.rejects(answerCustomerQuestion(run.analysis),/access expired/);
  for (const text of overviewQuestions) {
    if (bareNames.includes(text)) assert.equal(await ask(text),undefined);
    else assert.match(String(await ask(text)),/permission/);
  }
  assert.equal(prompts.length,2);
  assert.equal(phrasing.length,1);
  assert.doesNotMatch(phrasing[0],/WA_MARKER|REVISED_QUOTE|MEETING_MARKER|Skyler|DRIVE_MARKER|8529000/);
  assert.match(String(await ask()),/permission/);
  await pool.query("UPDATE boss_numbers SET archive_grant=gen_random_uuid() WHERE wa_id=$1",[boss]);
  for (const text of overviewQuestions) {
    const overview=await ask(text);
    assert.ok(overview && typeof overview==="object" && overview.analysis);
    assert.match(overview.text,/Skyler Lau/);
    assert.match(overview.analysis.evidence,/WA_MARKER/);
    assert.equal(overview.analysis.context?.facts.length,0);
    await answerCustomerQuestion(overview.analysis);
    const consoleAnswer=await (await post("agent-chat",{text,history:[{text:"hello",reply:"UNRELATED_HISTORY"}]})).json();
    assert.equal(consoleAnswer.private,true);
    assert.match(consoleAnswer.reply,/Skyler Lau[\s\S]*Status fixture/);
    for (const prompt of prompts.slice(-2)) {
      assert.match(prompt,/WA_MARKER/);
      assert.doesNotMatch(prompt,/UNRELATED_HISTORY|REVISED_QUOTE|DRIVE_MARKER|MEETING_MARKER/);
      assert.equal(JSON.parse(prompt).tools,undefined);
    }
  }
  for (const text of ["Hello","Thanks","Plan my day","what should I focus on today?","NoSuchPerson","Draft a follow-up"]) {
    assert.equal(await ask(text),undefined);
    const ordinary=await (await post("agent-chat",{text})).json();
    assert.equal(ordinary.private,undefined);
    assert.doesNotMatch(prompts.at(-1)!,/WA_MARKER|MEETING_MARKER/);
  }
  const firstTurn=await (await post("agent-chat",{text:"How is Skyler?"})).json();
  assert.match(firstTurn.focus,/^[a-f0-9-]{36}$/);
  assert.doesNotMatch(firstTurn.reply,/Number [AB]/iu);
  const follow=async(text:string,focus?:string)=>(await post("agent-chat",{text,focus})).json();
  assert.match((await follow("What did she send me?")).reply,/Which customer/);
  const missed=await follow("What did Skyle send me?");
  assert.match(missed.reply,/full saved name/);
  const corrected=await follow("skyler",missed.focus);
  assert.match(corrected.reply,/Skyler Lau[\s\S]*WA_MARKER/);
  assert.doesNotMatch(corrected.reply,/Status fixture/);
  const again=await follow("skyler lau",corrected.focus);
  assert.match(again.reply,/Skyler Lau[\s\S]*Status fixture/);
  assert.match((await follow("What did she send me?",again.focus)).reply,/WA_MARKER/);
  const second=await follow("What did she send me?",firstTurn.focus);
  assert.match(second.reply,/WA_MARKER/);
  assert.match((await follow("What did she send me?",firstTurn.focus)).reply,/Which customer/);
  const yesterday=await follow("What did she send me yesterday?",second.focus);
  assert.doesNotMatch(yesterday.reply,/WA_MARKER/);
  assert.match(yesterday.reply,/No matching/);
  const docs=await follow("Any related documents?",yesterday.focus);
  assert.doesNotMatch(prompts.at(-1)!,/DRIVE_MARKER|REVISED_QUOTE|MEETING_MARKER/);
  const draft=await follow("Draft a follow-up",docs.focus);
  assert.equal(draft.private,true);
  assert.match(prompts.at(-1)!,/ready-to-review follow-up draft/);
  assert.match(prompts.at(-1)!,/WA_MARKER/);
  assert.equal(JSON.parse(prompts.at(-1)!).tools,undefined);
  const plan=await follow("What should I focus on today?",draft.focus);
  assert.equal(plan.focus,undefined);
  assert.doesNotMatch(prompts.at(-1)!,/WA_MARKER|DRIVE_MARKER|REVISED_QUOTE/);
  assert.match((await follow("What did he send me?",draft.focus)).reply,/Which customer/);
  for (const person of directory) {
    const jid=person.phone+"@s.whatsapp.net";
    if (person.phone!==phone) {
      await pool.query("INSERT INTO linked_chats(session_id,jid,phone_digits,saved_name) VALUES ($1,$2,$3,$4)",
        [numberASession,jid,person.phone,person.saved]);
      await pool.query(`INSERT INTO linked_messages(session_id,chat_jid,wa_message_id,raw_type,sent_at,text_body)
        VALUES ($1,$2,$3,'text',now(),$4)`,[numberASession,jid,randomUUID(),person.marker+" updated request"]);
    }
    await pool.query(`INSERT INTO linked_messages(session_id,chat_jid,wa_message_id,raw_type,sent_at,text_body,from_me)
      VALUES ($1,$2,$3,'text',now()-interval '2 days','OLD_REQUEST',false),
             ($1,$2,$4,'text',now(),'STAFF_PROPOSAL',true)`,[numberASession,jid,randomUUID(),randomUUID()]);
  }
  let cases=0;
  for (const {text,person,kind} of customerScenarios()) {
    const start:number=prompts.length;
    const lookup=await ask(text);
    assert.ok(lookup && typeof lookup==="object" && lookup.customer?.phone===person.phone,text);
    assert.equal(Boolean(lookup.analysis),kind!=="messages",text);
    if (lookup.analysis) {
      assert.equal(Boolean(lookup.analysis.context?.revision),kind==="status" && person.phone===phone,text);
      await answerCustomerQuestion(lookup.analysis);
    }
    const preview=await follow(text);
    assert.equal(preview.private,true,text);
    assert.ok(preview.reply.startsWith(person.saved+" …"+person.phone.slice(-4)),text);
    assert.doesNotMatch(preview.reply,/Number [AB]/iu,text);
    const calls=prompts.slice(start);
    if (kind==="messages") {
      assert.equal(calls.length,0,text);
      assert.equal(preview.reply,lookup.text,text);
      assert.ok(lookup.text.includes(person.marker),text);
      assert.doesNotMatch(lookup.text,/STAFF_PROPOSAL/,text);
      assert.equal(lookup.text.includes("OLD_REQUEST"),!/(?:last|latest) message\b|最[後后]一[條条]/iu.test(text),text);
    } else {
      assert.equal(calls.length,2,text);
      assert.doesNotMatch(calls[1],/REVISED_QUOTE|DRIVE_MARKER|MEETING_MARKER/,text);
      for (const call of calls) {
        const body=JSON.parse(call);
        assert.equal(body.tools,undefined,text);
        assert.equal(body.messages.length,2,text);
        if(kind==="overview") {
          assert.match(call,/four short lines|四行/u,text);
          assert.doesNotMatch(call,/REVISED_QUOTE|DRIVE_MARKER|MEETING_MARKER/,text);
        }
        assert.match(call,/STAFF_PROPOSAL/,text);
        assert.ok(call.includes(person.marker),text);
        for(const other of directory) if (other!==person) assert.ok(!call.includes(other.marker),text);
      }
    }
    cases++;
  }
  console.log(cases+" generated customer questions passed in both admin chat and the boss handler.");
  for(const text of ["robin","my customer robin","我個客 Robin","What did Robin send me?","Robin status"]) {
    const start:number=prompts.length;
    const reply=await follow(text);
    const lookup=await ask(text);
    assert.ok(lookup && typeof lookup==="object" && lookup.clarification && !lookup.analysis);
    assert.equal(reply.reply,lookup.text);
    assert.doesNotMatch(reply.reply,/MARKER|Robin Ma|Robin Yu/);
    assert.equal(prompts.length,start);
  }
  const ambiguous=await follow("What was Robin's last message?");
  const chosen=await follow("Robin Yu",ambiguous.focus);
  assert.match(chosen.reply,/YU_MARKER/);
  assert.doesNotMatch(chosen.reply,/MA_MARKER|OLD_REQUEST|STAFF_PROPOSAL/);
  const confirmed=await follow("What did she send?",chosen.focus);
  assert.match(confirmed.reply,/YU_MARKER/);
  const latest=await follow("What was her last message?",confirmed.focus);
  assert.match(latest.reply,/YU_MARKER/);
  assert.doesNotMatch(latest.reply,/MA_MARKER|OLD_REQUEST|STAFF_PROPOSAL/);
  const switched=await follow("Robin Ma",latest.focus);
  assert.match(switched.reply,/Robin Ma/);
  const lastMessage=await follow("佢最後一條訊息係咩？",switched.focus);
  assert.match(lastMessage.reply,/MA_MARKER/);
  assert.doesNotMatch(lastMessage.reply,/YU_MARKER|OLD_REQUEST|STAFF_PROPOSAL/);
  const afterActivity=await (await post("agent-chat",{text:"Help me prepare for a presentation",history:[
    {text:"What about yesterday?",reply:"WhatsApp · 2024-03-05 HKT\nPRIVATE_ACTIVITY_MARKER"}]})).json();
  assert.equal(afterActivity.private,undefined);
  assert.doesNotMatch(prompts.at(-1)!,/PRIVATE_ACTIVITY_MARKER/);
  assert.match(prompts.at(-1)!,/Never substitute a Drive search/);
  const general=await (await post("agent-chat",{text:"Give me a writing exercise",history:[
    {text:"robin ma",reply:lastMessage.reply},{text:"My topic",reply:"ORDINARY_HISTORY"}]})).json();
  assert.equal(general.private,undefined);
  assert.match(prompts.at(-1)!,/ORDINARY_HISTORY/);
  assert.doesNotMatch(prompts.at(-1)!,/MA_MARKER/);
  for (const text of ["Plan my day","What can you do?","你可以讀取 WhatsApp 對話嗎？","My calendar"]) {
    const changed=await follow(text,(await follow("robin")).focus);
    assert.equal(changed.focus,undefined,text);
    assert.doesNotMatch(changed.reply,/MARKER|full saved name|完整姓名/,text);
  }
  const waiting=await ask("What was Robin's last message?");
  assert.ok(waiting && typeof waiting==="object" && waiting.clarification);
  const {rows:[trigger]}=await pool.query(`UPDATE agent_runs SET delivery_source='boss-api',output='private',
    archive_grant=$2,delivery_deadline=now()+interval '1 hour',delivery_state='ready',
    delivery_recipient=$3,delivery_phone='learning-test' WHERE id=$1 RETURNING trigger_message_id`,[waiting.runId,waiting.grant,boss]);
  await deliverPrepared(waiting.runId,async()=>({waMessageId:randomUUID(),request:{}}),waiting);
  const clarified=await ask("Robin Ma",trigger.trigger_message_id);
  assert.ok(clarified && typeof clarified==="object" && !clarified.analysis);
  assert.match(clarified.text,/MA_MARKER/);
  assert.doesNotMatch(clarified.text,/YU_MARKER|OLD_REQUEST|STAFF_PROPOSAL/);
  const pending=await ask("Skyler 最新狀態");
  assert.ok(pending && typeof pending==="object" && pending.analysis?.context?.revision);
  const files=await continueCustomer({runId:pending.runId,sender:boss,grant:pending.grant,phone:pending.phone},"Any related documents?",pending.customer);
  assert.ok(typeof files==="object" && files.analysis?.context?.revision);
  assert.match(JSON.stringify(files.analysis.context),/DRIVE_MARKER/);
  assert.doesNotMatch(JSON.stringify(files.analysis.context),/MEETING_MARKER|REVISED_QUOTE/);
  await pool.query(`UPDATE agent_runs SET delivery_source='boss-api',output='[Number A private lookup]',
    archive_grant=$2,delivery_deadline=now()+interval '1 hour',delivery_state='ready',
    delivery_recipient=$3,delivery_phone='learning-test' WHERE id=$1`,[pending.runId,pending.grant,boss]);
  const remove={action:"unlink",account:info.account,link:info.link};
  assert.equal((await post(other,remove)).status,409);
  assert.equal((await post(path,remove)).status,200);
  assert.equal((await post(path,first)).status,201);
  assert.equal((await post(path,remove)).status,409);
  assert.equal(await pending.analysis.authorize(),false);
  await deliverPrepared(pending.runId,async()=>assert.fail("Stale delivery"),pending);
  assert.equal((await pool.query("SELECT delivery_state FROM agent_runs WHERE id=$1",[pending.runId])).rows[0].delivery_state,"skipped");
  failDrive=true;
  assert.equal(await syncNextCustomer(),true);
  const partial=await ask();
  assert.ok(partial && typeof partial==="object" && partial.analysis?.context?.revision);
  assert.match(partial.text,/Drive unavailable/);
  assert.doesNotMatch(JSON.stringify(partial),/DRIVE_MARKER/);
  const rotate=async(key:string)=>{
    account=key;
    await pool.query("UPDATE google_account SET refresh_token=$1 WHERE id=1",[key]);
    assert.equal((await state()).link,null);
    assert.equal((await post(path,await link())).status,201);
  };
  await rotate("two");
  assert.equal(await partial.analysis.authorize(),false);
  paused=true;
  const stale=syncNextCustomer();
  await Promise.race([started,stale.then(()=>assert.fail("Expected a paused account refresh"))]);
  await rotate("three");
  paused=false;
  failDrive=false;
  assert.equal(await syncNextCustomer(),true);
  resume();
  assert.equal(await stale,false);
  assert.equal(wrongBearer,false);
  assert.equal((await state()).sources[1].count,1);
  await pool.query("UPDATE customer_google SET checked_at=now()-interval '1 hour'");
  assert.doesNotMatch(JSON.stringify(await ask()),/DRIVE_MARKER|REVISED_QUOTE/);
  await pool.query("UPDATE google_account SET refresh_token=NULL WHERE id=1");
  assert.equal((await state()).link,null);
  assert.doesNotMatch(phrasing.join(" "),/WA_MARKER|REVISED_QUOTE|MEETING_MARKER|Skyler|DRIVE_MARKER|8529000/);
  console.log("Customer status checks passed for all sources, account changes, delivery, stale data and role isolation.");
} finally {
  globalThis.fetch=original;
  server.close();
  await pool.end();
}
