import assert from "node:assert/strict";
import test, {type TestContext} from "node:test";
import type {Timing} from "../src/diagnostics.ts";

process.env.DATABASE_URL="postgres://fixture:fixture@127.0.0.1:1/plan_repair";
process.env.YUNI_FLASH_LITE_ONLY="true";
process.env.YUNI_GEMINI_KEY="fixture";
process.env.GEMINI_TRANSPORT="native";

const {pool}=await import("../src/db.ts");
const {planTurn}=await import("../src/intelligence/model.ts");
const {timings}=await import("../src/diagnostics.ts");
const {groupGoal}=await import("../src/intelligence/evidence.ts");

const ranking={action:"customers",period:"yesterday",topic:"question",
  report:"volume",listSize:"unspecified",selection:"standard",filter:"all"};
const allowed=async()=>true;

function mockGemini(t:TestContext,respond:(attempt:number,system:string)=>object){
  const requests:{system:string;input:{now:{yesterday:string};preview:boolean};schema:object}[]=[];
  t.mock.method(pool,"query",async()=>({rows:[]}));
  t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
    assert.equal(url,"https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent");
    const {systemInstruction,contents,generationConfig}=JSON.parse(String(init.body));
    const system=systemInstruction.parts[0].text;
    requests.push({system,input:JSON.parse(contents[0].parts[0].text),schema:generationConfig.responseJsonSchema});
    return Response.json({candidates:[{finishReason:"STOP",content:{role:"model",parts:[{
      text:JSON.stringify(respond(requests.length,system))
    }]}}]});
  });
  return requests;
}

const repairs=[
  {preview:true,question:"昨天跟哪个客户聊得最多？",language:"simplified",invalid:{listSize:1},hint:/validation: .*listSize.*ranking/u},
  {preview:false,question:"尋日同邊個客傾得最多？",language:"cantonese",invalid:{nameOnly:true},hint:/validation: .*nameOnly.*ranking/u},
  {preview:false,question:"Who did we chat with most yesterday?",language:"english",invalid:{period:null},hint:/validation: .*period.*required/u}
];

for(const {preview,question,language,invalid,hint} of repairs){
  test(`planner repairs an invalid ranking for ${question}`,async t=>{
    const valid={...ranking,language};
    const requests=mockGemini(t,(attempt,system)=>attempt===2 && hint.test(system)?valid:{...valid,...invalid});
    const stages:Timing[]=[];
    const goal=groupGoal(await timings.run(stages,()=>planTurn(question,undefined,{preview,customerAccess:true},allowed)));
    assert.equal(requests.length,2);
    assert.equal(requests[0].input.preview,preview);
    assert.deepEqual(requests[1].input,requests[0].input);
    assert.deepEqual(requests[1].schema,requests[0].schema);
    assert.deepEqual([goal.report,goal.filter,goal.language,goal.period],["volume","all",language,{
      start:requests[0].input.now.yesterday,end:requests[0].input.now.yesterday
    }]);
    assert.deepEqual(stages.map(({stage,reason,attempt})=>[stage,reason,attempt]),[
      ["planner","invalid_schema",1],["planner",undefined,2]
    ]);
  });
}

test("planner never forwards an invented target to a repair and rejects repeated invalid plans",async t=>{
  const canary="private-fictional-provider-value";
  const requests=mockGemini(t,()=>({...ranking,language:"english",target:canary}));
  const stages:Timing[]=[];
  await assert.rejects(timings.run(stages,()=>planTurn("Which contact sent the most messages yesterday?",undefined,
    {preview:false,customerAccess:true},allowed)),/No verified model result/);
  assert.equal(requests.length,2);
  assert.match(requests[1].system,/validation: .*target/u);
  assert.ok(!JSON.stringify(requests).includes(canary));
  assert.deepEqual(stages.map(({reason})=>reason),["invalid_schema","invalid_schema"]);
});

test("planner will not request a repair after authorization is lost",async t=>{
  const requests=mockGemini(t,()=>({...ranking,language:"english",listSize:7}));
  let checks=0;
  await assert.rejects(planTurn("Who did we chat with most yesterday?",undefined,{preview:false,customerAccess:true},
    async()=>++checks<=3),{reason:"access"});
  assert.equal(requests.length,1);
});

test("a list follow-up cannot silently invert an inherited exclusion",async t=>{
  const selection={term:"Elm",source:"chat",absent:true} as const;
  const previous={kind:"activity",report:"count",selection,language:"simplified",filter:"all",count:true,chinese:true} as const;
  const next={action:"customers",language:"english",periodOnly:false,period:"unchanged",previous:true,
    report:"list",listSize:"all",selection:{...selection,absent:false}};
  const requests=mockGemini(t,(attempt,system)=>attempt===2 && system.includes("previous selection")
    ?{...next,selection:"previous"}:next);
  const plan=await planTurn("And who are they?",previous,{preview:true,customerAccess:true},allowed);
  assert.deepEqual(groupGoal(plan,previous).selection,selection);
  assert.equal(requests.length,2);
});

test("a deliberate reversal uses the same term and source, never a page cursor or unrelated scope",async()=>{
  const {decode}=await import("../src/intelligence/model.ts");
  const selection={term:"Elm",source:"team",absent:false} as const;
  const previous={kind:"activity",report:"count",selection,language:"english",filter:"all",count:true,chinese:false} as const;
  const plan={action:"customers",language:"english",report:"list",selection:"opposite"};
  const parse=(fields:object)=>decode({...plan,...fields},"And the ones where we didn't?","2026-12-28",previous);
  assert.deepEqual(parse({})?.selection,{...selection,absent:true});
  assert.equal(parse({})?.previous,true);
  for(const bad of [{more:true},{previous:false},{write:true},{action:"contact"},{report:"volume"}])
    assert.equal(parse(bad),undefined);
  assert.equal(decode(plan,"Who else?","2026-12-28"),undefined);
  assert.deepEqual(decode({...plan,selection:{...selection,absent:true}},"Who did we not mention Elm to?",
    "2026-12-28",previous)?.selection,{...selection,absent:true});
});

test("a continuation cannot change an existing page size without an explicit current request",async t=>{
  const focus={kind:"activity",report:"list",filter:"all",language:"english",count:false,chinese:false,
    listSize:31,shown:31,offset:0,total:120} as const;
  const page={action:"customers",report:"list",language:"simplified",previous:true,more:true,periodOnly:false,
    period:"unchanged",selection:"previous",listSize:"all"};
  const requests=mockGemini(t,(attempt,system)=>attempt===2 && system.includes("pageSizeQuote")?
    {...page,listSize:"unspecified"}:page);
  const decoded=await planTurn("继续",focus,{preview:true,customerAccess:true},allowed);
  const goal=groupGoal(decoded,focus);
  assert.deepEqual([goal.offset,goal.listSize,requests.length],[31,31,2]);
});

test("an explicitly requested new page size must be grounded in the current turn",async t=>{
  const focus={kind:"activity",report:"list",filter:"all",language:"english",count:false,chinese:false,
    listSize:3,shown:3,offset:0,total:12} as const;
  const page={action:"customers",report:"list",language:"english",previous:true,more:true,periodOnly:false,
    period:"unchanged",selection:"previous",listSize:"all",pageSizeQuote:"all remaining"};
  mockGemini(t,()=>page);
  const ask=(q:string)=>planTurn(q,focus,{preview:false,customerAccess:true},allowed);
  assert.equal(groupGoal(await ask("Show all remaining names"),focus).listSize,"all");
  await assert.rejects(ask("Next page"),/No verified model result/);
});

test("the planner describes the business lines as capabilities while keeping ordinary chat and prior wording distinct",async t=>{
  const requests=mockGemini(t,()=>({action:"capability",language:"english",topic:"question",
    report:"list",period:"unspecified",selection:"standard",listSize:"unspecified"}));
  const result=await planTurn("Do you recognize our business conversation line?",undefined,
    {preview:false,customerAccess:true},allowed);
  assert.equal(result.action,"capability");
  const schema=requests[0].schema as {properties:{action:{description?:string}}};
  const description=schema.properties.action.description??"";
  for(const term of ["capability","Number A","Number B","explain","chat"]) assert.ok(description.includes(term),term);
  assert.doesNotMatch(JSON.stringify(requests[0].input),/\+852|@s\.whatsapp\.net/);
});

test("an explicit recurring instruction proposes a schedule while a hypothetical stays read only",async t=>{
  const instruction="Send the waiting contacts every day at nine.";
  const requests=mockGemini(t,attempt=>({action:"schedule",report:"followup",filter:"waiting",language:"english",
    minute:540,period:"unspecified",topic:"question",listSize:"unspecified",selection:"standard",
    ...(attempt===1?{write:true,quote:instruction}:{write:false})}));
  const plan=await planTurn(instruction,undefined,{preview:false,customerAccess:true},allowed);
  const hypothetical=await planTurn("Could a schedule run at nine?",undefined,{preview:false,customerAccess:true},allowed);
  assert.equal(plan.write,true);
  assert.equal(hypothetical.write,false);
  assert.equal(requests.length,2);
  const schema=requests[0].schema as {properties:{write:{description?:string}}};
  assert.match(schema.properties.write.description??"",/recurring.*proposal.*confirmation/);
});

test("list transitions keep the full date range of a count unless the request supplies a date",async t=>{
  const selection={term:"Larch",source:"chat",absent:true} as const;
  const focus={kind:"activity",report:"count",selection,language:"simplified",filter:"all",count:true,chinese:true} as const;
  const next={action:"customers",report:"list",language:"english",selection:"previous",listSize:"all",
    previous:true,periodOnly:false,period:"yesterday"};
  const mock=mockGemini(t,(attempt,system)=>attempt===2 && system.includes("periodQuote")?
    {...next,period:"unchanged"}:attempt===3?{...next,periodQuote:"昨天"}:next);
  const ask=(q:string)=>planTurn(q,focus,{preview:true,customerAccess:true},allowed);
  const same=groupGoal(await ask("And who are they?"),focus);
  assert.equal(same.period,undefined);
  assert.deepEqual(same.selection,selection);
  const yesterday=groupGoal(await ask("昨天有哪些？"),focus);
  assert.equal(yesterday.period?.start,mock[2].input.now.yesterday);
  assert.deepEqual(yesterday.selection,selection);
});

test("two unsupported requests for all on continuation cannot lose the prior page size",async t=>{
  const selection={term:"Pine",source:"saved",absent:false} as const;
  const focus={kind:"activity",report:"list",selection,language:"english",filter:"all",count:false,chinese:false,
    listSize:17,shown:17,offset:17,total:90} as const;
  mockGemini(t,()=>({action:"customers",report:"list",previous:true,more:true,periodOnly:false,period:"unchanged",
    language:"cantonese",selection,listSize:"all"}));
  const plan=await planTurn("繼續",focus,{preview:false,customerAccess:true},allowed);
  const goal=groupGoal(plan,focus);
  assert.deepEqual([goal.listSize,goal.offset,goal.selection],[17,34,selection]);
});
