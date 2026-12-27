import {plainWhatsApp} from "../src/plain-whatsapp.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync,readdirSync} from "node:fs";
process.env.DATABASE_URL="postgresql://127.0.0.1:1/test";
const {decode,includesFacts,dates,bindFacts,sameSelection}=await import("../src/intelligence/model.ts");

test("a count draft must use a single authorized field and cannot ride along on writes or follow-ups",()=>{
  const draft=["符合条件的客户有 ",{field:"total"}," 位。"];
  const parse=(overrides:object)=>decode({action:"customers",language:"simplified",report:"count",draft,...overrides},
    "客户有几位","2024-03-12")?.draft;
  const values={total:"12"};
  assert.equal(bindFacts(parse({}),values),"符合条件的客户有 12 位。");
  const page=decode({action:"customers",language:"simplified",report:"list",draft:["共",{field:"total"},{field:"shown"},{field:"people"}]},
    "有哪些","2024-03-12");
  assert.equal(bindFacts(page?.draft,{total:"9",shown:"8",people:"{C1}"}),undefined);
  for(const change of [{draft:["截至 2024-03-12"]},{draft:["１２",{field:"total"}]},{draft:["截至上周"]},{draft:[...draft,{field:"total"}]},
    {draft:["{C1}",...draft]},{draft:["总共",{field:"shown"}]},{draft:["总共",{field:"total",value:"12"}]},
    {previous:true},{narrow:true},{more:true},{write:true},{action:"remember"},{action:"schedule"},{action:"contact"}]){
    assert.equal(bindFacts(parse(change),values),undefined);
  }
});

test("only the shared planner can route natural-language boss and admin turns",()=>{
  for(const path of ["admin/agent-chat.ts","conversation/agent.ts",...readdirSync("src/intelligence").map(p=>"intelligence/"+p)]){
    const source=readFileSync("src/"+path,"utf8");
    assert.doesNotMatch(source,/\b(assistantIntent|systemIntent|customerQuestion|archiveCommand|activityFollowUp|phrase|replyPreferences|ruleLanguage|falseDenial|semanticCandidate|reviewOnly)\s*\(/u,path);
    assert.doesNotMatch(source,/\.(?:test|exec)\(\s*(?:question|text|original|input)\b|\b(?:question|text|original|input)\.(?:match|startsWith|endsWith|search)\(|\b(?:reply|answer|response)\s*[:=]\s*["'`][^"'`]+/u,path);
    if(path.startsWith("admin/")||path.startsWith("conversation/"))assert.match(source,/orchestrate\(/u);
  }
  for(const file of readdirSync("src",{recursive:true,encoding:"utf8"})){
    if(file.endsWith(".ts"))assert.doesNotMatch(readFileSync("src/"+file,"utf8"),/scripts\/reference/u);
  }
});
test("model choices cannot invent contacts, grant authority or expand the plan schema",()=>{
  const base={action:"contact",language:"simplified"};
  const plan=(overrides:object)=>decode({...base,...overrides},"看看 Avery 的情况","2024-03-06");
  assert.equal(plan({target:"Avery"})?.target,"Avery");
  for(const item of [{target:"Robin"},{target:"Avery",previous:true},{quote:"常用中文"},{sender:"me"},{id:"1e2"},{minute:1440},{period:"unknown"},{period:{start:"2024-02-30",end:"2024-03-05"}},{action:"sql"},{write:"yes"}]){
    assert.equal(plan(item),undefined);
  }
  assert.deepEqual(dates("lastMonth","2024-03-06"),{start:"2024-02-01",end:"2024-02-29"});
  assert.deepEqual(dates("dayBeforeYesterday","2024-03-02"),{start:"2024-02-29",end:"2024-02-29"});
  assert.deepEqual(dates("yesterday","2024-03-01"),{start:"2024-02-29",end:"2024-02-29"});
});
test("contact references and larger numbers cannot satisfy a missing count",()=>{
  assert(!includesFacts("{C1} 10",["1"]));
  assert(!includesFacts("1",["{C1}","1"]));
  assert(includesFacts("{C1} 1",["{C1}","1"]));
});

test("private source labels keep simplified Chinese in simplified replies",()=>{
  assert.equal(plainWhatsApp("Number A 和 Number B",true),"客户对话 和 与 Yuni 的对话");
});

test("only a continuing named request inherits source restrictions and topic",()=>{
  const focus={phone:"fixture",label:"Avery",requested:"status",whatsAppOnly:true} as const;
  const plan=decode({action:"contact",previous:true,language:"english"},"What about yesterday?","2024-03-06",focus);
  assert.equal(plan?.whatsappOnly,true);
  assert.equal(plan?.topic,"status");
  const fresh=decode({action:"contact",target:"Chris",language:"english"},"Chris","2024-03-06",focus);
  assert.equal(fresh?.whatsappOnly,false);
  assert.equal(fresh?.topic,"question");
});
test("a new period preserves prior filters, but explicit list, all dates and filter changes win",async()=>{
  const {groupGoal}=await import("../src/intelligence/evidence.ts");
  const focus={kind:"activity" as const,report:"volume" as const,filter:"waiting" as const,within:["inbound" as const],
    language:"simplified" as const,count:false,chinese:true,period:{start:"2024-03-06",end:"2024-03-06"}};
  const plan=(changes:object)=>groupGoal(decode({action:"customers",language:"simplified",previous:true,...changes},
    "那上周呢？","2024-03-06",focus)!,focus);
  const dateOnly={action:"customers",language:"simplified",periodOnly:true,period:"dayBeforeYesterday",report:"list",filter:"all"};
  const clarified=groupGoal(decode(dateOnly,"那前天呢？","2024-03-06",focus)!,focus);
  assert.equal(clarified.report,"volume");
  assert.equal(clarified.filter,"waiting");
  assert.deepEqual(clarified.within,["inbound"]);
  assert.deepEqual(clarified.period,{start:"2024-03-04",end:"2024-03-04"});
  assert.equal(decode(dateOnly,"那前天呢？","2024-03-06"),undefined);
  for(const conflicts of [{write:true},{target:"Robin"},{period:"unchanged"},{action:"workspace"},{periodOnly:"yes"}])
    assert.equal(decode({...dateOnly,...conflicts},"Robin","2024-03-06",focus),undefined);
  const other=plan({period:"lastWeek"});
  assert.equal(other.filter,"waiting");
  assert.deepEqual(other.within,["inbound"]);
  assert.equal(other.report,"volume");
  assert.deepEqual(other.period,{start:"2024-02-26",end:"2024-03-03"});
  const list=plan({report:"list",period:"all",filter:"both"});
  assert.equal(list.report,"list");
  assert.equal(list.filter,"both");
  assert.equal(list.period,undefined);
});

test("a verifier cannot approve a topic against an unrestricted count or a different speaker or polarity",()=>{
  const mention={term:"Cedar",source:"chat",absent:false};
  assert.ok(sameSelection({...mention,term:"CEDAR"},mention));
  assert.ok(sameSelection("standard",undefined));
  for(const wrong of ["unsupported",undefined,"standard",{...mention,source:"customer"},{...mention,absent:true},{...mention,term:"Oak"}]){
    assert.ok(!sameSelection(wrong,mention));
    assert.ok(!sameSelection(mention,wrong));
  }
  const parse=(selection:unknown)=>decode({action:"customers",language:"english",report:"count",selection},
    "How many chats mention Cedar?","2024-03-06");
  for(const wrong of [null,"everyone",{...mention,term:""},{...mention,term:"Oak"},{...mention,source:"group"},
    {...mention,absent:"false"},{...mention,extra:true}]) assert.equal(parse(wrong),undefined);
  assert.deepEqual(parse(mention)?.selection,mention);
});

test("all is distinct from a page size, a date range, and a count",async()=>{
  const {groupGoal}=await import("../src/intelligence/evidence.ts");
  const prior={kind:"activity",report:"count",filter:"inbound",period:{start:"2024-03-05",end:"2024-03-05"},
    count:true,chinese:true,language:"simplified",pageSize:8,selection:{term:"Maple",source:"saved",absent:false}} as const;
  const all={action:"customers",language:"simplified",report:"list",listSize:"all",selection:"previous",previous:true};
  const parsed=decode(all,"全部列出来，一行一个","2024-03-06",prior);
  assert.ok(parsed);
  const full=groupGoal(parsed,prior);
  assert.deepEqual([full.listSize,full.offset,full.period,full.selection],["all",0,prior.period,prior.selection]);
  for(const change of [{action:"contact"},{report:"count"},{listSize:"everything"},{write:true}])
    assert.equal(decode({...all,...change},"List everyone","2024-03-06",prior),undefined);
  const next=groupGoal({...parsed,more:true,when:"all",listSize:undefined},{...full,shown:38,pageSize:120});
  assert.deepEqual([next.listSize,next.offset,next.period,next.selection],["all",38,prior.period,prior.selection]);
  assert.equal(groupGoal({...parsed,more:true},prior).offset,0);
});

test("displayed discussion reads only the checkpoint, independent of a saved-name filter",()=>{
  const focus={kind:"activity",report:"list",filter:"all",count:false,chinese:true,language:"simplified",
    selection:{term:"Milo",source:"saved",absent:false}} as const;
  const read=(extra:object)=>decode({action:"discuss",language:"simplified",selection:"previous",...extra},
    "Milo 分别聊了什么？","2024-03-06",focus);
  assert.equal(read({})?.action,"discuss");
  for(const extra of [{write:true},{target:"Milo"},{position:1},{positions:["123"]},{selection:focus.selection},
    {quote:"Milo"},{narrow:true},{listSize:2},{id:"1"},{draft:["anything"]}])assert.equal(read(extra),undefined);
});
