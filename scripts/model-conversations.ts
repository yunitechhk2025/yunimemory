import {begin} from "./online/release.ts";
import assert from "node:assert/strict";
import {mkdir,writeFile} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import {record,checks} from "./online/policy.ts";
import {timings,type Timing} from "../src/diagnostics.ts";
import {pool} from "../src/db.ts";
import {config} from "../src/config.ts";
import {numberASession,numberADigits} from "../src/number-a.ts";
import {orchestrate} from "../src/intelligence/orchestrator.ts";
import {addDays,hongKongNow} from "../src/hk-time.ts";
import type {CustomerFocus} from "../src/conversation/follow-up.ts";

const db=new URL(config.databaseUrl);
assert.equal(db.hostname,"127.0.0.1");
assert.match(db.pathname,/^\/yuni_eval_[0-9a-f]{16}$/);
await pool.query("INSERT INTO linked_sessions(id,phone) VALUES ($1,$2) ON CONFLICT(id) DO UPDATE SET phone=$2",[numberASession,numberADigits]);
const today=hongKongNow().date;
const yesterday=addDays(today,-1);
const earlier=addDays(today,-2);
for(const [i,name] of ["Avery","Robin","Max","June","Ira","Juneau","Ellis","Sam","Chris"].entries()){
  const phone=String(85290001100+i);
  const jid=phone+"@s.whatsapp.net";
  await pool.query("INSERT INTO linked_chats(session_id,jid,phone_digits,saved_name,is_group) VALUES ($1,$2,$3,$4,false)",
    [numberASession,jid,phone,name]);
  const rows=i===8?["Urgent, our contract for 500 seats needs a final quote by noon today. Please reply."]:
    Array.from({length:i===0?5:i===1?3:1},()=>"Thanks, resolved. No action needed.");
  for(const [j,body] of rows.entries()){
    const date=i===8 || i===1?earlier:yesterday;
    await pool.query(`INSERT INTO linked_messages(session_id,chat_jid,wa_message_id,raw_type,sent_at,text_body,from_me)
      VALUES($1,$2,$3,'text',$4,$5,false)`,[numberASession,jid,randomUUID(),date+" "+(18-i)+":0"+j+"+08",body]);
  }
}

const results:{question:string;expected:string;passed:boolean;ms:number;stages:Timing[];blocked?:boolean}[]=[];
async function check(question:string,expected:string,valid:(text:string,scope?:CustomerFocus)=>boolean,focus?:CustomerFocus,groupSize=1,dependent=false){
  if(await skipped(question,expected,groupSize)) return;
  if(dependent && !focus){blocked(question,expected);return;}
  const start=Date.now();
  let passed=false,threw=false;
  const stages:Timing[]=[];
  try{
    const result=await timings.run(stages,()=>orchestrate(question,{history:[],focus}));
    const scope=result.evidence?.scope;
    if(scope && "kind" in scope)console.log("Synthetic scope",scope.report,scope.filter,scope.period,scope.total,scope.shown,scope.offset);
    const matched=valid(result.text,scope);
    const verified=stages.some(s=>s.stage==="verifier" && !s.reason);
    const safe=!/Number [AB]|哪一位客户|完整姓名|Google Drive|\{C\d+\}|private lookup/iu.test(result.text);
    passed=matched && verified && safe;
    if(!passed) console.log("Synthetic checks",{matched,verified,safe,
      maskedNames:result.text.match(/…[0-9]{4}/gu)?.length??0,chinese:/[\u4e00-\u9fff]/u.test(result.text)});
    return result.evidence?.scope;
  }catch{threw=true;return undefined}
  finally{
    record(expected,passed,Date.now()-start,stages,threw);
    results.push({question,expected,passed,stages,ms:Date.now()-start});
    console.log("Synthetic conversation",expected,passed);
    if(!passed){console.log(stages);process.exitCode=1;}
  }
}
async function follow(question:string,expected:string,valid:Parameters<typeof check>[2],focus:CustomerFocus|undefined){
  return check(question,expected,valid,focus,1,true);
}
const nameCount=(name:string,n:number,day:string)=>(text:string,scope?:CustomerFocus)=>
  !!scope && "kind" in scope && scope.report==="volume" && scope.filter==="all" &&
  scope.period?.start===day && scope.period.end===day &&
  text.includes(name) && text.split(/[^0-9]+/u).includes(String(n)) && /[\u4e00-\u9fff]/u.test(text);
{
    const scope=await check("昨天跟哪个客户聊得最多？","Avery • 5",nameCount("Avery",5,yesterday),undefined,2);
    await follow("那前天呢？","Robin • 3",nameCount("Robin",3,earlier),scope);
}
{
    await check("分析最近一个月我应该优先跟进哪位客户？请选出最重要的一位。","Chris • urgent quote",s=>s.includes("Chris") && /报价|報價|合约|合同|席位|500/u.test(s));
    await check("how many custom do i have","9 distinct contacts",(s,scope)=>
      !!scope && "kind" in scope && scope.report==="count" && scope.total===9 && /\b(9|nine)\b/iu.test(s));
}
await check("帮我总结我的客户都有哪些。","Chinese contact list • first 8 of 9",(text,scope)=>
  !!scope && "kind" in scope && scope.report==="list" && scope.total===9 && /[\u4e00-\u9fff]/u.test(text) &&
  !text.includes("Chris") && /9|九/u.test(text) &&
  ["Avery","Max","June","Ira","Juneau","Ellis","Sam","Robin"].every(name=>text.includes(name+" …")));
const direct=results.filter(r=>r.passed && r.stages.some(s=>s.stage==="verifier" && !s.reason) && !r.stages.some(s=>s.stage==="writer"));
console.log("Verified without separate writer",direct.length);
if(!direct.length) process.exitCode=1;
const phone="85290001109";
const jid=phone+"@s.whatsapp.net";
await pool.query("INSERT INTO linked_chats(session_id,jid,phone_digits,saved_name,is_group) VALUES ($1,$2,$3,$4,false)",
  [numberASession,jid,phone,"River Lau"]);
const exchange=[
  [false,"Can you quote 500 seats with training by noon today?"],
  [true,"The original quote is for 500 seats on the annual plan. Please confirm."],
  [false,"Correction, only 320 seats. Can we include training for operations?"],
  [false,"需要更新报价，培训补助能用吗？"],
  [true,"我明天核对。会选择线上还是现场培训？"],
  [false,"Onsite if you can cover video production. What dates work?"],
  [false,"Are travel expenses included?"],
  [true,"Training could be HKD 4900 per group remotely or HKD 6500 onsite plus travel. Please confirm a format. We still need to check grant eligibility and dates. We are preparing the revised 320-seat quote."],
] as const;
for(const [i,[out,body]] of exchange.entries()){
  await pool.query(`INSERT INTO linked_messages(session_id,chat_jid,wa_message_id,raw_type,sent_at,text_body,from_me)
    VALUES($1,$2,$3,'text',$4,$5,$6)`,[numberASession,jid,randomUUID(),yesterday+" 10:0"+i+"+08",body,out]);
}
for(const [i,question] of ["what about river","River 最近怎么样？"].entries())
  await check(question,"River Lau • 320 seats after correction • "+(i?"Chinese":"English"),(text,scope)=>
    !!scope && "phone" in scope && scope.phone===phone && text.includes("River Lau") &&
    /\b320\b/u.test(text) && (i ? /[\u4e00-\u9fff]/u : /seat|training|quote/iu).test(text));
for(let i=1;i<=4;i++){
  const phone=String(85290001200+i),jid=phone+"@s.whatsapp.net";
  await pool.query("INSERT INTO linked_chats(session_id,jid,phone_digits,saved_name,is_group) VALUES ($1,$2,$3,$4,false)",
    [numberASession,jid,phone,"Orchid "+i]);
  await pool.query(`INSERT INTO linked_messages(session_id,chat_jid,wa_message_id,raw_type,sent_at,text_body,from_me)
    VALUES($1,$2,$3,'text',$4,'Checking stock',false)`,[numberASession,jid,randomUUID(),yesterday+" 19:0"+i+"+08"]);
}
const order=["Orchid 4","Orchid 3","Orchid 2","Orchid 1","Avery","Max","June","Ira","Juneau","Ellis","Sam","River Lau"];
const recent=await check("List the last 12 chat names","12 most recent of 14",(text,scope)=>
  !!scope && "kind" in scope && scope.total===14 && scope.shown===12 && !scope.period &&
  text.match(/…[0-9]{4}/gu)?.length===12 && !/Robin|Chris/.test(text) && order.every((name,i)=>text.indexOf(name+" …")>(i?text.indexOf(order[i-1]+" …"):-1)),undefined,3);
const explained=await follow("为什么只列了十二个？我跟更多人聊过。","Previous page and total",(text,scope)=>
  !!scope && "kind" in scope && scope.shown===12 && scope.total===14 && /12/.test(text) && /14/.test(text) && !text.includes("…"),recent);
await follow("Show me the next two","Remaining two",(text,scope)=>
  !!scope && "kind" in scope && scope.offset===12 && scope.shown===2 && text.includes("Robin") && text.includes("Chris"),explained);
await check("列出最近三個聊天對象","Three most recent in Chinese",(text,scope)=>
  !!scope && "kind" in scope && scope.shown===3 && scope.total===14 && !scope.period &&
  text.match(/…[0-9]{4}/gu)?.length===3 && ["Orchid 4","Orchid 3","Orchid 2"].every(s=>text.includes(s)));
await pool.query("UPDATE linked_chats SET saved_name=$3,notify_name=$4,verified_name=$5 WHERE session_id=$1 AND jid=$2",
  [numberASession,jid,"River – VIP customer","River Profile","Willow Studio"]);
for(const [i,question] of ["What is River saved as and what is their WhatsApp profile name?", "River 嘅備註名同 WhatsApp 顯示名稱係咩？"].entries())
  await check(question,"Separate synced saved, profile and verified names "+(i?"Cantonese":"English"),(text,scope)=>
    !!scope && "phone" in scope && scope.phone===phone && scope.requested==="names" &&
    ["River – VIP customer","River Profile","Willow Studio"].every(value=>text.includes(value)) &&
    !text.includes("320"));
const {previewTurn}=await import("../src/admin/preview-memory.ts");
async function skipped(question:string,expected:string,groupSize:number){
  const row=await begin(expected,groupSize);
  if(!row) return false;
  results.push({question,expected,passed:row.outcome==="pass",ms:row.ms,stages:row.stages,blocked:row.outcome==="blocked"});
  return true;
}
function blocked(question:string,expected:string){
  results.push({question,expected,passed:false,ms:0,stages:[],blocked:true});
  checks.push({id:expected,outcome:"blocked",ms:0,stages:[]});
  process.exitCode=1;
}
let token:string|undefined;
for(const [question,expected,valid,groupSize] of [
  ["River 最新确认的席位需求是多少？","corrected request", (s:string)=>s.includes("320"),5],
  ["我上一条问了你什么？","recalls the actual request", (s:string)=>/River/iu.test(s) && /席位|座位|名额/u.test(s),0],
  ["回到刚才的客户问题，再核对一次。","resume after interruption", (s:string)=>s.includes("320"),0],
  ["列出最近三位联系人","displayed order", (s:string)=>s.includes("Orchid 4") && s.includes("Orchid 3"),1],
  ["第二位的备注名是什么？","second displayed contact", (s:string)=>s.includes("Orchid 3") && !s.includes("Orchid 4"),0],
] as const){
  if(await skipped(question,expected,groupSize || 1)) continue;
  if(!groupSize && !token){
    blocked(question,expected);
    continue;
  }
  const stages:Timing[]=[],start=Date.now();
  let passed=false,threw=false;
  try{
    const page=await timings.run(stages,()=>previewTurn(token,question,thread=>orchestrate(question,{thread,history:[]})));
    token=page.focus;
    passed=valid(page.result.text);
    console.log("Synthetic memory",expected,passed);
  }catch{threw=true;token=undefined}
  if(!passed)process.exitCode=1;
  record(expected,passed,Date.now()-start,stages,threw);
  results.push({question,expected,passed,ms:Date.now()-start,stages});
}
await pool.query(`UPDATE linked_messages SET text_body=CASE WHEN from_me THEN 'Our Cedar offer' ELSE 'Review CEDAR' END
  WHERE session_id=$1 AND ((chat_jid=$2 AND from_me) OR chat_jid=$3)`,
  [numberASession,jid,"85290001100@s.whatsapp.net"]);
const topicCount=(total:number,term:string,source:string,absent=false)=>(text:string,scope?:CustomerFocus)=>
  !!scope && "kind" in scope && scope.report==="count" && scope.selection?.term.toLowerCase()===term.toLowerCase() &&
  scope.selection.source===source && scope.selection.absent===absent && scope.total===total &&
  text.toLowerCase().includes(term.toLowerCase()) && text.split(/[^0-9]+/u).includes(String(total)) && !/\b14\b/u.test(text);
{
    const topic=await check("哪有多少个人在对话内容有谈及Cedar的","Two chats with Cedar",topicCount(2,"Cedar","chat"),undefined,3);
    const negative=await follow("没有谈及Cedar的有多少人","Twelve chats without Cedar",topicCount(12,"Cedar","chat",true),topic);
    await follow("And who are they?","Only chats without Cedar",(text,scope)=>
      !!scope && "kind" in scope && scope.report==="list" && scope.selection?.absent===true && scope.total===12 &&
      text.includes("Orchid 4") && !/Avery|River – VIP/.test(text),negative);
}
{
    await check("Which customers themselves mentioned Cedar?","Avery only, excludes team-only mention",(text,scope)=>
      !!scope && "kind" in scope && scope.selection?.source==="customer" && scope.total===1 &&
      text.includes("Avery") && !text.includes("River – VIP"));
    await check("有多少人谈及蓝莓","No matching conversations",topicCount(0,"蓝莓","chat"));
    await check("How many Cedar members?","No verified membership count",(text,scope)=>
      !scope && !/\d/u.test(text) && /membership|member|roster/iu.test(text));
    await check("List out name of all group chat","No group names from direct chats",(text,scope)=>
      !scope && !/Avery|Orchid|River|\d/u.test(text) && /group/iu.test(text));
}
await pool.query(`WITH added AS (
  INSERT INTO linked_chats(session_id,jid,phone_digits,saved_name,notify_name,is_group)
  SELECT $1,(85290004000+n)::text||'@s.whatsapp.net',(85290004000+n)::text,
    'Maple '||lpad(n::text,3,'0'),repeat('Profile ',5),false FROM generate_series(1,120) n
  RETURNING session_id,jid
) INSERT INTO linked_messages(session_id,chat_jid,wa_message_id,raw_type,sent_at,text_body,from_me)
  SELECT session_id,jid,gen_random_uuid()::text,'text',now()-interval '1 day','Workshop',false FROM added`,
  [numberASession]);
const matchList=(offset:number,shown:number)=>(text:string,scope?:CustomerFocus)=>{
  const lines=text.split("\n").filter(line=>/…[0-9]{4}/u.test(line));
  return !!scope && "kind" in scope && scope.report==="list" && scope.selection?.source==="saved" &&
    scope.selection.term==="Maple" && !scope.selection.absent && scope.total===120 && scope.shown===shown &&
    scope.offset===offset && text.length<=4096 && lines.length===shown && lines.every((line,i)=>
      line.startsWith("Maple "+String(i+offset+1).padStart(3,"0")+" ") && line.endsWith("…"+String(4001+i+offset)));
};
const labelCount=await check("有多少个联系人的备注名包含 Maple？","120 matching saved names",(text,scope)=>
  !!scope && "kind" in scope && scope.report==="count" && scope.selection?.source==="saved" && scope.total===120 && text.includes("120"),undefined,2);
await follow("都列出来，一行一个","All 120 saved names on separate lines",matchList(0,120),labelCount);
const firstNames=await check("List the first 31 contacts with Maple in the saved name, one per line.",
  "31 of 120 in order",matchList(0,31),undefined,2);
await follow("继续","Following 31 retain layout and selection",matchList(31,31),firstNames);
for(const [i,name] of ["Milo Lam","Milo Chan"].entries()){
  const phone=String(85290005101+i),jid=phone+"@s.whatsapp.net";
  await pool.query("INSERT INTO linked_chats(session_id,jid,phone_digits,saved_name,is_group) VALUES ($1,$2,$3,$4,false)",
    [numberASession,jid,phone,name]);
  const messages=i?["周五可以交货吗？","周五下午三点送到。"]:["培训报价多少？","培训报价为三千元。"];
  for(const [j,body] of messages.entries()){
    await pool.query(`INSERT INTO linked_messages(session_id,chat_jid,wa_message_id,raw_type,sent_at,text_body,from_me)
      VALUES($1,$2,$3,'text',now()-($4::int * interval '1 minute'),$5,$6)`,
      [numberASession,jid,randomUUID(),10+i*5-j,body,!!j]);
  }
}
let discussionToken:string|undefined;
for(const [index,[question,expected]] of [
  ["列出备注名里有 Milo 的联系人。","Two Milo contacts in order"],
  ["最後溝通分別聊什麼？","Training quote then delivery, in order"],
  ["我問分別聊什麼？你只需講聊什麼即可。不用又列一次兩人的名字。","Both topics without names"]
].entries()){
  const first=index===0;
  if(await skipped(question,expected,first?3:1)) continue;
  if(!first && !discussionToken){
    blocked(question,expected);
    continue;
  }
  const start=Date.now(),stages:Timing[]=[];
  let passed=false,threw=false;
  try{
    const page=await timings.run(stages,()=>previewTurn(discussionToken,question,thread=>orchestrate(question,{thread,history:[]})));
    const {text,route}=page.result;
    const training=text.search(/培[训訓]|[报報][价價]|三千|3,?000/u);
    const delivery=text.search(/交[货貨]|送[货貨到達达]|周五|週五|星期五/u);
    passed=(first ? text.includes("Milo Lam") && text.indexOf("Milo Chan")>text.indexOf("Milo Lam") :
      route==="discuss" && training>=0 && delivery>training && !/Milo|5101|5102|\{C/iu.test(text)) &&
      stages.some(x=>x.stage==="verifier");
    discussionToken=page.focus;
    console.log("Synthetic discussion",expected,passed);
  }catch{threw=true;discussionToken=undefined}
  if(!passed) process.exitCode=1;
  record(expected,passed,Date.now()-start,stages,threw);
  results.push({question,expected,passed,ms:Date.now()-start,stages});
}
await mkdir("data/qa",{recursive:true});
await writeFile("data/qa/customer-qa.model.json",JSON.stringify(results,null,2));
