import {begin} from "./online/release.ts";
import {hongKongNow,addDays} from "../src/hk-time.ts";
import {planTurn,writeAnswer} from "../src/intelligence/model.ts";
import assert from "node:assert/strict";
import {systemKnowledge} from "../src/conversation/system-knowledge.ts";
import {record} from "./online/policy.ts";
import {timings,type Timing} from "../src/diagnostics.ts";
const authorized=async()=>true;
const cases=[
  ["你看我跟哪一位客户聊得最多？","customers","volume","all"],
  ["你觉得哪一位客户最重要？","customers","importance"],
  ["你觉得哪一位客户有流失风险？","customers","risk"],
  ["你知道 Number A 吗？","capability"],
  ["你知道Number A吗？","capability"],
  ["你为什么说未确认是哪一位客户？","explain"],
  ["呃，这一个月内看看我跟哪个客户聊得最多吧。","customers","volume","all"],
  ["how many custom do i have","customers","count"],
  ["我想让你通过 database 分析哪个客户最重要。","customers","importance"],
  ["昨天我跟谁对话过通过 WhatsApp Business？","customers","list","all","yesterday"],
  ["我都跟哪些客户交流过？","customers","list","all"],
  ["太笨了，听不明白我说话吗？","repeat"],
  ["每天早上八点发给我未回复的客户","schedule"],
  ["my customer Avery","contact"],
  ["hi","chat"],
  ["尋日有幾多位客人主動搵過我哋呀？","customers","count","inbound","yesterday"],
  ["只统计双方都发过消息的客户，昨天跟谁聊得最多？","customers","volume","both","yesterday"]
];
export async function runPlans(){
  for(const [i,[question,goal,report,filter,day]] of cases.entries()){
    const id="plan-"+(i+1);
    if(await begin(id)) continue;
    const stages:Timing[]=[],start=Date.now();
    let passed=false,threw=false;
    try{
      const focus=goal==="repeat"?{kind:"activity" as const,filter:"all" as const,report:"volume" as const,language:"simplified" as const,chinese:true,count:false}:undefined;
      const yesterday=addDays(hongKongNow().date,-1);
      const p=await timings.run(stages,()=>planTurn(question,focus,{preview:false,customerAccess:true,preferences:[]},authorized));
      const ok=p.action===goal && (!report || p.report===report) && (!filter || p.filter===filter) &&
        (day!=="yesterday" || p.period?.start===yesterday && p.period.end===yesterday) &&
        (goal!=="schedule" || p.write && p.minute===480 && p.filter==="waiting") &&
        (goal!=="contact" || p.target==="Avery");
      if(!ok)console.log("Synthetic plan mismatch",id,{action:p.action,report:p.report,filter:p.filter,
        requestedDay:p.period?.start===yesterday && p.period.end===yesterday,write:p.write,minute:p.minute,exactTarget:p.target==="Avery"});
      passed=ok;
      if(!ok)process.exitCode=1;
    }catch{threw=true;process.exitCode=1}
    record(id,passed,Date.now()-start,stages,threw);
  }
  async function writer(id:string,run:()=>Promise<void>){
    if(await begin(id)) return;
    const stages:Timing[]=[],start=Date.now();
    try{
      await timings.run(stages,run);
      record(id,true,Date.now()-start,stages);
    }catch(error){
      record(id,false,Date.now()-start,stages,!(error instanceof assert.AssertionError));
      process.exitCode=1;
    }
  }
  await writer("capability",async()=>{
    const capability=await writeAnswer({question:cases[3][0],language:"simplified",purpose:"capability",
      facts:{businessLine:systemKnowledge,customerArchiveReadOnly:true,customerSearchAllowed:true,currentRecordsRetrieved:false,changesMade:false}},
      authorized,true);
    assert.match(capability,/WhatsApp|业务|客户对话/);
    assert.doesNotMatch(capability,/Number [AB]|哪一位|哪位客户|完整姓名|电话号码|無法確認|无法确认|无法确定/iu);
  });
  await writer("synthetic",async()=>{
    const answer=await writeAnswer({question:cases[0][0],language:"simplified",purpose:"volume",
      facts:{report:"volume",inbound:"contact",outbound:"team",criteria:["all"],tiedAtTop:1,period:"last 30 days",people:[{ref:"{C1}",messages:17,activeDays:8},{ref:"{C2}",messages:10,activeDays:2}]}},authorized,true,["{C1}","17"]);
    assert.ok(answer.includes("{C1}") && answer.includes("17"));
  });
}
