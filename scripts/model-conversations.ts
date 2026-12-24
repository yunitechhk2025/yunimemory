import assert from "node:assert/strict";
import {mkdir,writeFile} from "node:fs/promises";
import {randomUUID} from "node:crypto";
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

const results:{question:string;expected:string;passed:boolean;ms:number;stages:Timing[]}[]=[];
async function check(question:string,expected:string,valid:(text:string,scope?:CustomerFocus)=>boolean,focus?:CustomerFocus){
  const start=Date.now();
  let passed=false;
  const stages:Timing[]=[];
  try{
    const result=await timings.run(stages,()=>orchestrate(question,{history:[],focus}));
    const scope=result.evidence?.scope;
    if(scope && "kind" in scope)console.log("Synthetic scope",scope.report,scope.filter,scope.period,scope.total);
    passed=valid(result.text,scope) && !/Number [AB]|哪一位客户|完整姓名|Google Drive|\{C\d+\}|private lookup/iu.test(result.text);
    return result.evidence?.scope;
  }catch{return undefined}
  finally{
    results.push({question,expected,passed,stages,ms:Date.now()-start});
    console.log("Synthetic conversation",expected,passed);
    if(!passed){console.log(stages);process.exitCode=1;}
  }
}
const nameCount=(name:string,n:number,day:string)=>(text:string,scope?:CustomerFocus)=>
  !!scope && "kind" in scope && scope.report==="volume" && scope.filter==="all" &&
  scope.period?.start===day && scope.period.end===day &&
  text.includes(name) && text.split(/[^0-9]+/u).includes(String(n)) && /[\u4e00-\u9fff]/u.test(text);
await Promise.all([
  (async()=>{
    const scope=await check("昨天跟哪个客户聊得最多？","Avery • 5",nameCount("Avery",5,yesterday));
    await check("那前天呢？","Robin • 3",nameCount("Robin",3,earlier),scope);
  })(),
  (async()=>{
    await check("分析最近一个月我应该优先跟进哪位客户？请选出最重要的一位。","Chris • urgent quote",s=>s.includes("Chris") && /报价|報價|合约|合同|席位|500/u.test(s));
    await check("how many custom do i have","9 distinct contacts",s=>/\b(9|nine)\b/iu.test(s));
  })()
]);
await mkdir("data/qa",{recursive:true});
await writeFile("data/qa/customer-qa.model.json",JSON.stringify(results,null,2));
