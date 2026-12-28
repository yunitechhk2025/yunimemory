import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import type {Activity} from "../src/conversation/activity.ts";
import type {Entry} from "../src/intelligence/evidence.ts";
process.env.DATABASE_URL="postgresql://127.0.0.1:1/test";
Object.assign(process.env,{LLM_API_KEY:"fixture",LLM_BASE_URL:"https://planner.invalid",LLM_MODEL:"gemini-fixture"});
const {decode,writeAnswer}=await import("../src/intelligence/model.ts");
const {groupGoal}=await import("../src/intelligence/evidence.ts");

test("a comparison is read-only, limited to names in the question and preserved on a date change",()=>{
  const targets=["Kai West","Lee Hill"];
  const parse=(change:object)=>decode({action:"customers",report:"investigate",language:"english",targets,...change},
    "Compare Kai West and Lee Hill","2026-12-28");
  assert.deepEqual(parse({})?.targets,targets);
  for(const change of [{targets:["Kai West"]},{targets:["Kai West","Kai West"]},{targets:["Kai West","Una"]},
    {targets:["Kai West",""]},{targets:[1,2]},{targets:["Kai West","Lee Hill","Lee","Hill","Kai"]},
    {action:"schedule"},{action:"workspace"},{write:true},{previous:true},{phones:["123"]},{report:"count"}])
    assert.equal(parse(change),undefined);
  const prior={...groupGoal(parse({})!),subjects:["12025550122","12025550123"]};
  const plan=decode({action:"customers",periodOnly:true,period:"yesterday",language:"english"},"yesterday","2026-12-28",prior)!;
  assert.deepEqual(groupGoal(plan,prior).subjects,prior.subjects);
  assert.equal(groupGoal(parse({})!,prior).subjects,undefined);
});

test("the original baseline and all problem scenarios remain replayable",()=>{
  const tasks=readFileSync("scripts/business/tasks.txt","utf8").trim().split("\n");
  const failures=JSON.parse(readFileSync("scripts/business/regressions.json","utf8"));
  assert.equal(tasks.length,100);
  assert.equal(Object.keys(failures).length,30);
  for(const n of Object.keys(failures)) assert.ok(tasks[Number(n)-1].split("||").every(q=>q.split("|").every(Boolean)));
  assert.match(tasks[55],/promotional campaign/);
});

test("expansion may use only the current eligible references or the next page",async()=>{
  const {expansion}=await import("../src/intelligence/investigate.ts");
  const step={next:false,older:["{C3}"]};
  assert.deepEqual(expansion(step,false,step.older),step);
  assert.equal(expansion({next:true,older:[]},false,[]),undefined);
  for(const bad of [{next:true},{older:["{C2}"]},{older:["{C3}","{C3}"]},{older:["12025550123"]},
    {query:"select"},{id:1},{older:[3]}]) assert.equal(expansion({...step,...bad},true,step.older),undefined);
});

const comparison:Activity={kind:"activity",report:"investigate",filter:"all",count:false,chinese:false,language:"english",
  period:{start:"2026-11-13",end:"2026-11-13"},subjects:["12025550122","12025550123"]};
const entry=(id:string,samples:NonNullable<Entry["samples"]>,status:Entry["status"]="activity",n=samples.length):Entry=>({
  id,n,status,samples,saved_name:"Fictional contact "+id.slice(-2),notify_name:null,verified_name:null,
  days:n?1:0,received:n,prev:0,waiting:false,last:"2026-11-13",reply_minutes:null
});
const message=(body:string|null,priority=1,type="text")=>({body,priority,type,speaker:"inbound" as const,hkt:"2026-11-13 08:12",day:"2026-11-13"});

test("a verified inactive subject keeps its comparison position and an unavailable identity still requires clarification",async()=>{
  const access=await import("../src/customer/access.ts");
  const {investigate}=await import("../src/intelligence/investigate.ts");
  const [active,inactive]=comparison.subjects!;
  const read=(status:Entry["status"])=>async()=>({entries:[entry(active,[message("Please send the proof")]),entry(inactive,[],status)],
    row:{total:2,through:"10"}});
  const ask=(status:Entry["status"])=>investigate(access.consoleReader,comparison,"Compare the contacts",async()=>true,
    undefined,read(status),r=>r.saved_name!);
  const result=await ask("noActivity");
  assert.deepEqual([...result.names.keys()],["{C1}","{C2}"]);
  assert.deepEqual(result.required,["{C1}","{C2}"]);
  assert.deepEqual(result.candidates,comparison.subjects);
  assert.deepEqual((result.facts as {people:unknown[]}).people,[
    {ref:"{C1}",position:1,status:"activity",totalMessages:1,limited:false,messages:[{
      speaker:"inbound" as const,hkt:"2026-11-13 08:12",body:"Please send the proof"}]},
    {ref:"{C2}",position:2,status:"noActivity",totalMessages:0,limited:false,messages:[]}
  ]);
  assert.deepEqual((await ask("unavailable")).facts,
    {unresolvedIndividual:true,askForOneIdentifier:true,comparisonUnavailable:true});
});

test("unavailable, captioned and shortened evidence each affect comparison coverage",async()=>{
  const access=await import("../src/customer/access.ts");
  const {investigate}=await import("../src/intelligence/investigate.ts");
  const [active,inactive]=comparison.subjects!;
  const rows=[
    message("[Voice note unavailable]",1,"audio"),
    message("The print proof is attached\n[Picture unavailable]",2,"image"),
    message("[Voice transcript]\nThe sample needs a signature",3,"audio"),
    message("印".repeat(500),4)
  ];
  const result=await investigate(access.consoleReader,comparison,"Compare the signed proofs",async()=>true,undefined,
    async()=>({entries:[entry(active,rows),entry(inactive,[],"noActivity")],row:{total:2,through:"10"}}),r=>r.saved_name!);
  const facts=result.facts as {coverage:{complete:boolean};people:{unreadableMessages:number;shortenedMessages:number;messages:{body:string|null}[]}[]};
  const [person]=facts.people;
  assert.equal(facts.coverage.complete,false);
  assert.equal(person.unreadableMessages,1);
  assert.equal(person.shortenedMessages,2);
  const [empty,caption,transcript,long]=person.messages.map(m=>m.body);
  assert.deepEqual([empty,caption,transcript],[null,"The print proof is attached","[Voice transcript] The sample needs a signature"]);
  assert.match(long??"",/Text shortened|…/u);
});

test("expansion widens evidence within a bounded per-contact limit and retains the original snapshot",async t=>{
  const access=await import("../src/customer/access.ts");
  const {pool}=await import("../src/db.ts");
  const {investigate}=await import("../src/intelligence/investigate.ts");
  const [active,inactive]=comparison.subjects!;
  const calls:number[]=[];
  t.mock.method(pool,"query",async()=>({rows:[]}));
  t.mock.method(globalThis,"fetch",async()=>Response.json({choices:[{
    message:{content:JSON.stringify({next:false,older:["{C1}"]})},finish_reason:"stop"
  }]}));
  const result=await investigate(access.consoleReader,comparison,"What condition did they set before production?",async()=>true,undefined,
    async(page,depth,_deadline,terms)=>{
      assert.deepEqual(page.subjects,calls.length?[active]:[active,inactive]);
      assert.equal(page.listThrough,calls.length?"10":undefined);
      assert.ok(terms.includes("production"));
      calls.push(depth);
      const subjects=[entry(active,Array.from({length:depth},(_,i)=>message(i===depth-1?"Signed proof required":"Logistics update "+i,
        i===depth-1?2:i===0?1:i+2)),"activity",80)];
      if(calls.length===1) subjects.push(entry(inactive,[],"noActivity"));
      return {entries:subjects,row:{total:subjects.length,through:"10"}};
    },r=>r.saved_name!);
  assert.deepEqual(calls,[5,16,24]);
  const f=result.facts as {coverage:{complete:boolean};people:{messages:{body:string}[]}[]};
  assert.equal(f.coverage.complete,false);
  assert.equal(f.people[0].messages.length,24);
  assert.equal(f.people[0].messages[0].body,"Logistics update 0");
  assert.equal(f.people[0].messages.at(-1)?.body,"Signed proof required");
});

test("a partial comparison survives a read failure, while access loss aborts before evidence escapes",async t=>{
  const access=await import("../src/customer/access.ts");
  const {pool}=await import("../src/db.ts");
  const {investigate}=await import("../src/intelligence/investigate.ts");
  const [active,inactive]=comparison.subjects!;
  t.mock.method(pool,"query",async()=>({rows:[]}));
  t.mock.method(globalThis,"fetch",async()=>Response.json({choices:[{
    message:{content:JSON.stringify({next:false,older:["{C1}"]})},finish_reason:"stop"
  }]}));
  for(const revoke of [false,true]){
    let allowed=true;
    const attempt=investigate(access.consoleReader,comparison,"Compare production conditions",async()=>allowed,undefined,
      async(_page,depth)=>{
        if(depth>5){
          allowed=!revoke;
          throw Error("Fixture read failed");
        }
        return {entries:[entry(active,[message("Signed proof required")],"activity",20),entry(inactive,[],"noActivity")],
          row:{total:2,through:"10"}};
      },r=>r.saved_name!);
    if(revoke) await assert.rejects(attempt,{reason:"access"});
    else {
      const result=await attempt;
      assert.deepEqual(result.candidates,comparison.subjects);
      assert.equal((result.facts as {coverage:{readInterrupted:boolean}}).coverage.readInterrupted,true);
    }
  }
});

test("the unseen questions have separate identities, inputs and answer keys",()=>{
  const lines=(file:string)=>readFileSync("scripts/business/"+file+".txt","utf8").trim().split("\n");
  const original=new Set(lines("tasks").map(row=>row.split("|")[0]));
  const fresh=lines("unseen");
  assert.equal(new Set(fresh.map(row=>row.split("|")[0])).size,100);
  for(const row of fresh){
    assert.ok(!original.has(row.split("|")[0]));
    for(const pair of row.split("||")){
      const [q,a]=pair.split("|");
      assert.ok(q && a);
    }
  }
});

test("a changed speaker may reuse only the active verified literal even without a redundant previous flag",()=>{
  const focus={kind:"activity",report:"count",language:"english",filter:"all",count:true,chinese:false,
    selection:{source:"saved",term:"Pine",absent:false}} as const;
  const parse=(term:string)=>decode({action:"customers",report:"count",language:"english",
    selection:{source:"customer",term,absent:false}},"And messages from customers with that same word?","2026-12-28",focus);
  assert.equal(parse("Pine")?.previous,true);
  assert.equal(parse("Pine")?.selection?.source,"customer");
  assert.equal(parse("Elm"),undefined);
});

test("explicit false defaults keep a simple count eligible for verified field binding",()=>{
  const p=decode({action:"customers",language:"english",previous:false,nameOnly:false,report:"count",
    draft:["Contacts ",{field:"total"}]},"Count contacts","2026-12-28");
  assert.ok(p?.draft);
});

test("both replay suites exercise the two access boundaries and distinct fictional groups",async()=>{
  const {businessSuite}=await import("./business/suite.ts");
  for(const which of ["original","unseen"]){
    const {tasks,archive}=businessSuite(which);
    assert.equal(tasks.flat().length,111);
    assert.deepEqual(tasks.flat().filter(t=>t.revoked),[tasks[98][1],tasks[99][0]]);
    assert.equal(archive.filter(c=>c.group).length,1);
    assert.ok(archive.every(c=>c.messages.every(m=>!Number.isNaN(Date.parse(m.stamp.replace(" ","T")+"+08:00")))));
  }
  assert.throws(()=>businessSuite("../unexpected"));
});

test("a verifier pass cannot substitute people for matching messages, even when both totals are zero",async t=>{
  const selection={term:"Spruce",source:"customer",absent:false};
  const facts={report:"count",selection,totalContacts:0,matchingMessages:0,messagesInSelectedChats:0};
  const {pool}=await import("../src/db.ts");
  t.mock.method(pool,"query",async()=>({rows:[]}));
  let drafts=0;
  t.mock.method(globalThis,"fetch",async(url:unknown,init:RequestInit)=>{
    assert.equal(String(url),"https://planner.invalid/chat/completions");
    const {messages}=JSON.parse(String(init.body));
    const result=messages[0].content.startsWith("Yuni role writer.")?
      {answer:++drafts===1?"0 contacts":"0 matching messages"}:
      {valid:true,requested:selection,requestedUnits:["matchingMessages"],
        reported:[{unit:drafts===1?"totalContacts":"matchingMessages",value:0}]};
    return Response.json({choices:[{message:{content:JSON.stringify(result)},finish_reason:"stop"}]});
  });
  const answer=await writeAnswer({question:"How many messages did customers write containing Spruce?",
    language:"english",purpose:"Customer records",facts},async()=>true,true,[]);
  assert.equal(answer,"0 matching messages");
  assert.equal(drafts,2);
});

test("multiple matching messages, selected chat history and unique people use separate totals",async()=>{
  const {countMatches}=await import("../src/intelligence/model.ts");
  const facts={totalContacts:1,matchingMessages:2,messagesInSelectedChats:5};
  const requestedUnits=["matchingMessages","totalContacts"];
  const reported=[{unit:"matchingMessages",value:2},{unit:"totalContacts",value:1}];
  assert.ok(countMatches({requestedUnits,reported},facts,"1 person sent 2 matching messages"));
  for(const invalid of [[],reported.slice(1),[...reported,reported[0]],[{unit:"matchingMessages",value:5},reported[1]],
    [{unit:"messagesInSelectedChats",value:5},reported[1]],[{unit:"unverified",value:2},reported[1]]])
    assert.equal(countMatches({requestedUnits,reported:invalid},facts,"1 person, 2 matches in 5 messages"),false);
  assert.equal(countMatches({requestedUnits,reported},facts,"1 person, 12 matches"),false);
});
