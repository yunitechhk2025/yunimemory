import assert from "node:assert/strict";
import {mock} from "node:test";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {createApp} from "../src/app.ts";
import {config} from "../src/config.ts";
import {pool,applySchema} from "../src/db.ts";
import {numberASession,numberADigits} from "../src/number-a.ts";
import {archiveCommand} from "../src/conversation/archive.ts";
import {deliverPrepared} from "../src/conversation/delivery.ts";
import {activityReport} from "../src/conversation/activity-report.ts";
import {replyToAgentConversations} from "../src/conversation/agent.ts";
import {planScenarios} from "./plan-scenarios.ts";
import {activityScenarios,voiceQuestions} from "./activity-scenarios.ts";
import {exportQA,type QA} from "./export-qa.ts";

const db=new URL(config.databaseUrl);
assert.equal(db.hostname,"127.0.0.1");
assert.match(db.pathname,/^\/yuni_activity_test_[a-f0-9]{12}$/);
assert.equal(config.channels.agent?.phoneNumberId,"learning-test");
const boss="85290001111";
const original=globalThis.fetch;
const deliveries:{to:string;body:string}[]=[];
let calls=0,analysisCalls=0;
let proposed:unknown;
let generated:unknown;
let composed=0;
let revoke=false;
const plannerInputs:string[]=[];
globalThis.fetch=async(url,init)=>{
  if(String(url)==="https://planner.invalid/chat/completions"){
    const body=JSON.parse(String(init?.body));
    assert.equal(body.tools,undefined);
    const system=body.messages[0].content;
    const input=JSON.parse(body.messages[1].content);
    if(system.includes("Write one short natural sentence")){
      return Response.json({choices:[{message:{content:"{}"},finish_reason:"stop"}]});
    }
    if(system.includes("Choose which candidate")){
      assert.doesNotMatch(JSON.stringify(input),/Avery|Jo|PRIVATE_TEST_TEXT|852900|CANARY/);
      const index=input.candidates.findIndex((item:{purchaseMention:string})=>item.purchaseMention);
      return Response.json({choices:[{message:{content:JSON.stringify({index,reason:"purchaseMention"})},finish_reason:"stop"}]});
    }
    if(system.includes("Write a concise conversational answer")){
      assert.doesNotMatch(JSON.stringify(input),/PRIVATE_TEST_TEXT|Avery|Jules|852900|CANARY/);
      composed++;
      return Response.json({choices:[{message:{content:JSON.stringify(generated??{})},finish_reason:"stop"}]});
    }
    if(system.includes("Classify a private")){
      calls++;
      plannerInputs.push(JSON.stringify(input));
      if(revoke) await pool.query("UPDATE boss_numbers SET archive_grant=gen_random_uuid() WHERE wa_id=$1",[boss]);
      if(proposed==="timeout") throw new Error("fixture timeout");
      if(proposed==="truncated" || (input.question.includes("Avery") && body.max_tokens<1024)){
        return Response.json({choices:[{message:{content:'{"action":"list","filter":"all","when":"yesterday"}'},finish_reason:"length"}]});
      }
      const content=proposed==="invalid"?"invalid":proposed==="tools"?
        '{"action":"list","filter":"all","when":"yesterday"}':JSON.stringify(proposed);
      return Response.json({choices:[{message:{content,...(proposed==="tools" && {tool_calls:[{}]})},finish_reason:"stop"}]});
    }
    analysisCalls++;
    assert.match(system,/ready-to-review follow-up draft|supplied customer evidence/);
    assert.match(input.chatEvidenceHKT,/PRIVATE_TEST_TEXT/);
    return Response.json({choices:[{message:{content:"草稿：您好，请问方便确认时间吗？"},finish_reason:"stop"}]});
  }
  if(String(url)===config.graphUrl+"/learning-test/messages"){
    const payload=JSON.parse(String(init?.body));
    if(payload.type==="text") deliveries.push({to:payload.to,body:payload.text.body});
    return Promise.resolve(Response.json({messages:[{id:randomUUID()}]}));
  }
  assert.equal(new URL(String(url)).hostname,"127.0.0.1","No provider calls for customer activity");
  return original(url,init);
};
const server=createApp(()=>assert.fail("No background sends")).listen(0,"127.0.0.1");
const data:QA[]=[];
const periods:Record<string,[string,string]>={
  today:["2024-03-06","2024-03-06"],yesterday:["2024-03-05","2024-03-05"],
  "this week":["2024-03-04","2024-03-06"],"last week":["2024-02-26","2024-03-03"],
  "this month":["2024-03-01","2024-03-06"],"last month":["2024-02-01","2024-02-29"],
  all:["2024-01-01","2024-03-06"]
};
const fixture:[string,string,boolean][]=[
  ["Avery","2024-02-29 23:59",false],["Avery","2024-03-06 00:00",false],
  ["Avery","2024-03-06 09:15",true],["Robin","2024-03-03 23:59",true],
  ["Drew","2024-03-04 00:00",false],["Drew","2024-03-05 23:59",true],
  ["Jules","2024-03-05 14:00",false],["Jules","2024-03-06 10:23",false],
  ["Lou","2024-03-06 11:00",true],["Lou","2024-03-06 11:02",true],
  ["Alex","2024-03-06 15:00",false],["Jo","2024-03-06 16:30",false],
  ["Sage","2024-03-01 00:00",false],["Chris","2024-02-27 10:00",false]
];
const people=Array.from(new Set(fixture.map(([name])=>name)));
function expected(date:string,filter:string) {
  const [start,end]=periods[date];
  const matches=[];
  for(const name of people){
    const all=fixture.filter(r=>r[0]===name);
    const range=all.filter(r=>r[1]>=start && r[1].slice(0,10)<=end);
    if(!range.length) continue;
    const row=filter==="new" ? (range[0]===all[0]?range[0]:undefined)
      :filter==="waiting" ? (!all.at(-1)![2] && range.at(-1)===all.at(-1)?range.at(-1):undefined)
      :filter==="all"?range.at(-1):range.filter(r=>r[2]===(filter==="outbound")).at(-1);
    if(row) matches.push(row);
  }
  return matches.sort((a,b)=>b[1].localeCompare(a[1]));
}
try {
  await applySchema();
  if(!server.listening) await once(server,"listening");
  const address=server.address();
  assert.ok(address && typeof address!=="string");
  const api="http://127.0.0.1:"+address.port+"/admin/api/agent-chat";
  const headers={Authorization:"Basic "+Buffer.from("admin:fixture-admin").toString("base64"),
    "X-Requested-With":"yunimemory","Content-Type":"application/json"};
  const askAdmin=async(text:string,focus?:string)=>{
    const res=await fetch(api,{method:"POST",headers,body:JSON.stringify({text,focus})});
    assert.equal(res.status,200,text);
    const body=await res.json();
    assert.equal(body.private,true,text);
    return body;
  };
  await pool.query("INSERT INTO linked_sessions(id,phone) VALUES ($1,$2) ON CONFLICT(id) DO UPDATE SET phone=$2",[numberASession,numberADigits]);
  for(const [index,name] of [...people,"HiddenGroup","WrongSession","Unresolved"].entries()){
    const phone=String(85290001998+index), jid=phone+(name==="Unresolved"?"@lid":"@s.whatsapp.net");
    const session=name==="WrongSession"?"legacy":numberASession;
    await pool.query("INSERT INTO linked_chats(session_id,jid,phone_digits,saved_name,is_group) VALUES ($1,$2,$3,$4,$5)",
      [session,jid,phone,name,name==="HiddenGroup"]);
    const records=fixture.filter(r=>r[0]===name);
    if(!records.length) records.push([name,"2024-03-06 12:45",false]);
    for(const [,date,outbound] of records) await pool.query(`INSERT INTO linked_messages(session_id,chat_jid,wa_message_id,raw_type,sent_at,text_body,from_me)
      VALUES($1,$2,$3,'text',$4,'PRIVATE_TEST_TEXT',$5)`,[session,jid,randomUUID(),date+"+08",outbound]);
  }
  const {rows:[cv]}=await pool.query(`WITH c AS (INSERT INTO contacts(wa_id) VALUES ($1) RETURNING id)
    INSERT INTO conversations(contact_id,business_phone_number_id,channel) SELECT id,'learning-test','agent' FROM c RETURNING id`,[boss]);
  const ask=async(text:string,previous?:string)=>{
    const {rows:[r]}=await pool.query(`WITH m AS (INSERT INTO messages(wa_message_id,conversation_id,direction,type,text_body,sent_at,raw,source)
      VALUES ($1,$2,'inbound','text',$3,now(),'{}','webhook') RETURNING id)
      INSERT INTO agent_runs(conversation_id,trigger_message_id,status) SELECT $2,id,'running' FROM m RETURNING id,trigger_message_id`,
      [randomUUID(),cv.id,text]);
    return archiveCommand(r.id,{conversationId:cv.id,triggerMessageId:r.trigger_message_id,waId:boss,afterId:previous??String(BigInt(r.trigger_message_id)-1n)});
  };
  const query="我今天 WhatsApp 跟谁沟通？";
  assert.match(String(await ask("how many custom do i have")),/permission/);
  assert.match(String(await ask("我都跟哪些客户交流过？")),/没有查阅/);
  await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1)",[boss]);
  mock.timers.enable({apis:["Date"],now:Date.parse("2024-03-06T20:00:00+08:00")});
  for(const {text,filter,date,count} of activityScenarios()){
    const preview=await askAdmin(text);
    const reply=await ask(text);
    assert.ok(reply && typeof reply==="object" && reply.activity && !reply.analysis,text);
    assert.equal(preview.reply,reply.text,text);
    if(filter==="all" && /谁|客户/u.test(text)) assert.match(reply.text,/有往来的客户/,text);
    assert.equal(reply.activity.filter,filter,text);
    assert.equal(reply.activity.count,count,text);
    assert.doesNotMatch(reply.text,/\[CARD REMOVED\]|HiddenGroup|Unresolved|WrongSession|PRIVATE_TEST_TEXT|Number [AB]|Google Drive/);
    const rows=expected(date,filter);
    const [start,end]=periods[date];
    if(date!=="all") assert.deepEqual(reply.activity.period,{start,end},text);
    assert.equal(reply.activity.total,rows.length,text);
    assert.ok(reply.text.split("\n")[1].endsWith(" · "+rows.length),text);
    const visible=count?[]:rows.slice(0,8);
    assert.deepEqual(reply.text.split("\n").filter(line=>line.includes(" …")).map(line=>line.split(" …")[0]),
      visible.map(([name,time])=>"• "+time+" · "+name),text);
    data.push({question:text,filter,date,count,expected:rows.length,answer:reply.text});
  }
  const initial=await askAdmin(query);
  const chinese=await askAdmin("昨天我跟谁对话过通过 WhatsApp Business？");
  assert.match(chinese.reply,/有往来的客户 · 2[\s\S]*Drew[\s\S]*Jules/);
  assert.equal(chinese.reply,(await askAdmin("用中文回答，who did I chat with yesterday?")).reply);
  assert.equal(chinese.reply,(await askAdmin("请用简体中文回复：Who did I chat with yesterday?")).reply);
  assert.match(initial.reply,/双向沟通 · 1/);
  assert.match(initial.reply,/未见后续团队回复 · 3/);
  const which=await askAdmin("哪三个？",initial.focus);
  assert.match(which.reply,/Jo[\s\S]+Alex[\s\S]+Jules/);
  assert.doesNotMatch(which.reply,/Avery|Lou/);
  const yesterday=await askAdmin("那昨天呢？",(await askAdmin(query)).focus);
  assert.match(yesterday.reply,/双向沟通 · 0/);
  const earlier=await askAdmin("What about yesterday?",(await askAdmin(query)).focus);
  assert.match(earlier.reply,/2024-03-05[\s\S]*Drew/);
  const more=await askAdmin("more",(await askAdmin("Show all customers")).focus);
  assert.match(more.reply,/Chris/);
  const range=await askAdmin("Who messaged me from 2024-03-04 to 2024-03-05?");
  assert.match(range.reply,/Jules[\s\S]*Drew/);
  assert.doesNotMatch(range.reply,/Avery/);
  assert.match((await askAdmin("Who messaged me on 2024-02-30?")).reply,/valid start/);
  assert.match((await askAdmin("Who messaged me on 2024-01-01?")).reply,/No matching synced/);
  const deliverVoice=async(text:string,expectedReply:string|RegExp,memory=false)=>{
    const id=randomUUID();
    await pool.query(`WITH m AS (INSERT INTO messages(wa_message_id,conversation_id,direction,type,sent_at,raw,source)
      VALUES ($1,$2,'inbound','audio',now(),'{}','webhook') RETURNING id),
      a AS (INSERT INTO media(message_id,wa_media_id,kind,status) SELECT id,$1,'audio','stored' FROM m RETURNING id)
      INSERT INTO transcripts(media_id,model,text) SELECT id,'fixture',$3 FROM a`,[id,cv.id,text]);
    await replyToAgentConversations();
    if(typeof expectedReply==="string") assert.deepEqual(deliveries.splice(0),[{to:boss,body:expectedReply}],text);
    else {
      assert.equal(deliveries.length,1,text);
      assert.equal(deliveries[0].to,boss);
      assert.match(deliveries[0].body,expectedReply,text);
      deliveries.length=0;
    }
    const {rows:[stored]}=await pool.query(`SELECT r.input,r.output,m.text_body,m.raw FROM messages t
      JOIN agent_runs r ON r.trigger_message_id=t.id JOIN messages m ON m.id=r.reply_message_id
      WHERE t.wa_message_id=$1 AND r.status='replied' AND m.source=$2`,[id,memory?'memory-api':'archive-api']);
    const marker=memory?"[Private rule reply]":"[Number A private lookup]";
    assert.deepEqual(stored,{input:null,output:marker,text_body:marker,raw:{}});
  };
  assert.ok(data.length>=1000);
  for(let i=0;i<1000;i++){
    const sample=data[Math.floor(i*data.length/1000)];
    await deliverVoice(sample.question,sample.answer);
  }
  for(const text of voiceQuestions) await deliverVoice(text,(await askAdmin(text)).reply);
  await pool.query("INSERT INTO boss_rules(boss_wa_id,rule) VALUES ($1,'用简体中文回答')",[boss]);
  await deliverVoice(voiceQuestions[2],chinese.reply);
  await deliverVoice("今次用英文回答："+voiceQuestions[1],(await askAdmin(voiceQuestions[2])).reply);
  await deliverVoice(voiceQuestions[2],chinese.reply);
  await pool.query("DELETE FROM boss_rules WHERE boss_wa_id=$1",[boss]);
  await pool.query("INSERT INTO llm_routes(provider,model,base_url,api_key,priority) VALUES ('openai','planner-test','https://planner.invalid','fixture',-250)");
  for(const {text,date,when,filter,count} of planScenarios()){
    proposed={action:count?"count":"list",filter,when};
    const before=calls;
    const preview=await askAdmin(text);
    const answer=await ask(text);
    assert.equal(calls,before+2,text);
    assert.ok(answer && typeof answer==="object" && answer.activity,text);
    assert.equal(answer.text,preview.reply,text);
    assert.equal(answer.activity.filter,filter,text);
    const rows=expected(date,filter);
    assert.equal(answer.activity.total,rows.length,text);
    assert.equal(answer.activity.count,count,text);
    assert.equal(answer.activity.period?.start,periods[date][0],text);
    assert.deepEqual(answer.text.split("\n").filter(line=>line.includes(" …")).map(line=>line.split(" …")[0]),
      (count?[]:rows.slice(0,8)).map(([name,time])=>"• "+time+" · "+name),text);
    data.push({question:text,filter,date,count,expected:rows.length,answer:answer.text});
  }
  const failText="Which clients popped into our inbox yesterday?";
  for(const bad of ["timeout","invalid","tools","truncated",{action:"list",filter:"all",when:"all"},{action:"send",name:"Avery"},
    {action:"question",name:"Drew"},{action:"list",filter:"all",when:"yesterday",tool:"write"}]){
    proposed=bad;
    const preview=await askAdmin(failText);
    assert.match(preview.reply,/Which customer or group/);
    assert.doesNotMatch(preview.reply,/PRIVATE_TEST_TEXT|Drew|Avery/);
    await deliverVoice(failText,preview.reply);
  }
  proposed={action:"question",name:"Avery"};
  const named="那个客户 Avery 最在意的是什么？";
  const answer=await askAdmin(named);
  assert.match(answer.reply,/Avery/);
  await deliverVoice(named,answer.reply);
  const fresh=await askAdmin("Show new customers today");
  await deliverVoice("Show new customers today",fresh.reply);
  const subset=await askAdmin("Who needs a reply?",fresh.focus);
  assert.match(subset.reply,/2024-03-06 HKT[\s\S]* · 2[\s\S]*Jo[\s\S]*Alex/);
  assert.doesNotMatch(subset.reply,/Jules|Lou/);
  await deliverVoice("Who needs a reply?",subset.reply);
  const today=await askAdmin(query);
  await deliverVoice(query,today.reply);
  proposed={action:"list",filter:"waiting",when:"previous"};
  const scoped=await askAdmin("这些客户里面哪些消息还搁着没回？",today.focus);
  assert.match(scoped.reply,/Jo[\s\S]+Alex[\s\S]+Jules/);
  const waiting=await askAdmin("哪些还没回复？",(await askAdmin(query)).focus);
  assert.match(waiting.reply,/Jo[\s\S]+Alex[\s\S]+Jules/);
  await deliverVoice("哪些还没回复？",waiting.reply);
  proposed={action:"priority",filter:"previous",when:"previous"};
  const priority=await askAdmin("哪个最重要？",waiting.focus);
  assert.match(priority.reply,/最早[\s\S]+Jules/);
  assert.doesNotMatch(priority.reply,/Alex|Jo/);
  await deliverVoice("哪个最重要？",priority.reply);
  proposed={action:"draft",name:"@previous"};
  const draft=await askAdmin("帮我准备回复。",priority.focus);
  assert.match(draft.reply,/Jules[\s\S]+草稿/);
  await deliverVoice("帮我准备回复。",draft.reply);
  assert.equal(analysisCalls,4);
  assert.doesNotMatch(plannerInputs.join(" "),/PRIVATE_TEST_TEXT|8529000|HiddenGroup|WrongSession|Jules/);
  assert.doesNotMatch((await askAdmin("帮我准备回复。",priority.focus)).reply,/Jules|PRIVATE_TEST_TEXT/);
  await pool.query("UPDATE linked_messages SET text_body='urgent PRIVATE_TEST_TEXT' WHERE sent_at='2024-03-06 15:00+08'");
  proposed={action:"priority",filter:"all",when:"last 7 days"};
  const review=await askAdmin("最近有什么生意是我应该特别注意的？");
  assert.match(review.reply,/2024-02-29 – 2024-03-06[\s\S]*紧迫[\s\S]*Alex/);
  await deliverVoice("最近有什么生意是我应该特别注意的？",review.reply);
  const ranking="呃，这一个月内看看我跟哪个客户聊得最多吧。";
  const important="我想让你通过 database 分析哪个客户最重要。";
  const correction="太笨了，听不明白我说话吗？";
  const list="看看现在有什么规则，都记下什么了？";
  await pool.query("UPDATE linked_messages SET text_body='请尽快给我报价' WHERE sent_at='2024-03-06 16:30+08'");
  await pool.query("UPDATE linked_messages SET text_body='我们会明天提交方案' WHERE sent_at='2024-03-06 11:02+08'");
  generated={answer:"你们团队和{C1}聊得最多，共有3条消息。"};
  const rank=await askAdmin(ranking);
  assert.match(rank.reply,/^你们团队和Avery .*3条消息.*[\s\S]*2024-02-06 – 2024-03-06[\s\S]*3 条消息 · 2 天/);
  assert.equal((await askAdmin(correction,rank.focus)).reply,rank.reply);
  data.unshift({question:ranking,answer:rank.reply,expected:3,filter:"volume",date:"last 30 days",count:false});
  await deliverVoice(ranking,rank.reply);
  await deliverVoice(correction,rank.reply);
  assert.doesNotMatch((await askAdmin(correction,rank.focus)).reply,/Avery/);
  generated={answer:"建议先跟进{C1}，核实报价需求。"};
  const priorityResult=await askAdmin(important);
  assert.match(priorityResult.reply,/^建议先跟进Jo .*核实报价需求[\s\S]*客户 · 请尽快给我报价/);
  data.unshift({question:important,answer:priorityResult.reply,expected:1,filter:"importance",date:"last 30 days",count:false});
  await deliverVoice(important,priorityResult.reply);
  generated={answer:"我看不了 WhatsApp，已安排发送9999次。"};
  for(const [question,pattern] of [
    ["哪些客户最有可能成交？",/Jo[\s\S]*客户 · 请尽快给我报价/],
    ["我们答应过哪些客户什么？",/Lou[\s\S]*团队 · 我们会明天提交方案/],
    ["今天哪些客户有流失风险？",/Drew .*1 → 0/],
    ["客户本月和上个月的趋势对比",/8 位客户，12 条消息[\s\S]*2 位客户，2 条消息/],
    ["昨天我跟谁聊得最多？",/并列第一 · 2/],
    ["谁的消息我还没回过？",/未见后续团队回复 · 5/],
    ["Which customers did we chat with most this month?",/Most messages exchanged/]
  ] as const){
    const result=await askAdmin(question);
    assert.match(result.reply,pattern,question);
    assert.doesNotMatch(result.reply,/看不了|9999|HiddenGroup|WrongSession|Unresolved/);
    await deliverVoice(question,result.reply);
  }
  await pool.query("UPDATE linked_messages SET text_body='我会提供合同报价' WHERE sent_at='2024-03-05 14:00+08'");
  await pool.query("UPDATE linked_messages SET text_body='先取消，不需要了' WHERE sent_at='2024-03-06 10:23+08'");
  const declined=await askAdmin("哪些客户最有可能成交？");
  assert.doesNotMatch(declined.reply,/Jules/);
  assert.match(declined.reply,/Jo/);
  generated=undefined;
  assert.ok(composed>10);
  assert.match((await askAdmin(list)).reply,/个人 WhatsApp/);
  assert.match((await askAdmin("你为什么说未确认是哪一位客户？")).reply,/只读查阅/);
  await pool.query("INSERT INTO boss_rules(boss_wa_id,rule) VALUES ($1,'每天早晨发给我未回消息 CANARY'),('85290001234','Other boss CANARY')",[boss]);
  await deliverVoice(list,/尚未新增定时发送[\s\S]*每天早晨发给我未回消息 CANARY$/,true);
  const first=await ask(query);
  assert.ok(first && typeof first==="object" && first.activity);
  const scope={runId:first.runId,grant:first.grant,phone:first.phone,sender:boss};
  await assert.rejects(activityReport({...scope,sender:"85290009999"},first.activity),/access changed/);
  const {rows:[trigger]}=await pool.query(`UPDATE agent_runs SET delivery_source='boss-api',output='[Number A private lookup]',
    archive_grant=$2,delivery_deadline=now()+interval '1 hour',delivery_state='ready',
    delivery_recipient=$3,delivery_phone='learning-test' WHERE id=$1 RETURNING trigger_message_id`,[first.runId,first.grant,boss]);
  await deliverPrepared(first.runId,async(_channel,_to,text)=>{
    assert.equal(text,initial.reply);
    return {waMessageId:randomUUID(),request:{}};
  },first);
  const pending=await ask("哪三个？",trigger.trigger_message_id);
  assert.ok(pending && typeof pending==="object" && pending.activity && pending.text===which.reply);
  proposed={action:"list",filter:"inbound",when:"yesterday"};
  revoke=true;
  const stale=await ask(failText);
  assert.ok(stale && typeof stale==="object" && !stale.activity && !stale.analysis);
  assert.doesNotMatch(stale.text,/Drew|Jules/);
  revoke=false;
  const attempts=calls;
  await pool.query("UPDATE boss_numbers SET archive_grant=NULL WHERE wa_id=$1",[boss]);
  assert.match(String(await ask(failText)),/permission/);
  assert.equal(calls,attempts);
  await assert.rejects(activityReport({...scope,runId:pending.runId},pending.activity),/access changed/);
  assert.match(String(await ask("Who messaged me today?")),/permission/);
  assert.match(String(await ask("昨天我跟谁对话过通过 WhatsApp Business？")),/没有查阅/);
  await deliverVoice(list,/尚未新增定时发送[\s\S]*每天早晨发给我未回消息 CANARY$/,true);
  await exportQA(data);
  console.log(data.length+" generated activity answers verified on both interfaces.");
} finally {
  mock.timers.reset();
  globalThis.fetch=original;
  server.close();
  await pool.end();
}
