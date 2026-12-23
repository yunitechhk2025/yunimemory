import {pool} from "../src/db.ts";
import {consoleReader} from "../src/customer/access.ts";
import {customerRequest} from "./reference/conversation/requirements.ts";
import {followUp,type CustomerFocus} from "./reference/conversation/follow-up.ts";
import {activityFollowUp,activityRequest} from "./reference/conversation/activity.ts";
import {planLookup,semanticCandidate} from "./reference/conversation/planner.ts";

const prior=activityRequest("Who did we chat with yesterday?")!;
const cases:[string,string,CustomerFocus?][]=[
  ["昨天咱们的生意号上都有哪些人找过来？","list:inbound"],
  ["Which clients popped into our inbox yesterday?","list:inbound"],
  ["Who did we ping on WhatsApp yesterday?","list:outbound"],
  ["最近有什么生意是我应该特别注意的？","priority"],
  ["那个客户 Avery 最在意的是什么？","question:Avery"],
  ["哪些还没回复？","list:waiting",prior],
  ["哪个最重要？","priority",{...prior,filter:"waiting"}],
  ["帮我准备回复。","draft",{phone:"fictional",label:"Avery"}],
  ["尋日有幾多位客人主動搵過我哋呀？","count:inbound"],
  ["今天我有多少个客户和我有来有回地聊？","count:both"]
];
async function classify(text:string,focus?:CustomerFocus){
  const request=customerRequest(text);
  const direct=request?.kind==="activity"?request:focus && "kind" in focus ? activityFollowUp(text,focus):undefined;
  if(focus && "phone" in focus && followUp(text)) return followUp(text);
  const result=direct || !semanticCandidate(text,!!focus)?undefined:await planLookup(consoleReader,text,focus);
  const a=direct??result?.activity;
  if(a) return a.priority?"priority":(a.count?"count:":"list:")+a.filter;
  return result?.task && result.task+":"+result.name;
}
try{
  let passed=0;
  for(const [i,[text,expected,focus]] of cases.entries()){
    const ok=await classify(text,focus)===expected;
    if(ok) passed++;
    else console.error("Unverified routing for synthetic case",i+1);
  }
  console.log("Hybrid classification:",passed,"of",cases.length);
  if(passed!==cases.length) process.exitCode=1;
}finally{await pool.end()}
