import assert from "node:assert/strict";
import test, {type TestContext} from "node:test";

Object.assign(process.env,{
  DATABASE_URL:"postgresql://127.0.0.1:1/test", ADMIN_PASSWORD:"fixture", WA_HUMAN_SOURCE:"linked",
  WA_AGENT_VERIFY_TOKEN:"fixture", WA_AGENT_APP_SECRET:"fixture", WA_AGENT_PHONE_NUMBER_ID:"fixture-agent",
  AGENT_HUMAN_HISTORY_LIMIT:"30", YUNI_FLASH_LITE_ONLY:"false",
  LLM_API_KEY:"fixture", LLM_BASE_URL:"https://planner.invalid", LLM_MODEL:"gemini-fixture",
});
const {config}=await import("../src/config.ts");
const {pool}=await import("../src/db.ts");
const accessModule=await import("../src/customer/access.ts");
const consoleReader:typeof accessModule.consoleReader=accessModule.consoleReader;
const {decode}=await import("../src/intelligence/model.ts");
const {groupEvidence,groupGoal}=await import("../src/intelligence/evidence.ts");
const {renderEvidence}=await import("../src/intelligence/orchestrator.ts");

const boss={phone:config.archiveId!,runId:"fixture-run",sender:"12025550100",grant:"fixture-grant"};
const people=["Ada","Wren","Luz","Jun","Jun Ho","Cam","Kit","Dara","Bea"].map((saved_name,i)=>({
  id:String(12025550101+i),saved_name,notify_name:null,verified_name:null,
}));
const expectedNames=people.map((row,i)=>`${row.saved_name} …01${String(i+1).padStart(2,"0")}`);
const overview="可以概括一下我有哪些联系过的客户吗？";
const allNames="请明确列出所有联系过的客户。";
const howMany="How many customers are in the synced conversations?";
const listDraft=["同步的 WhatsApp 客户对话里有 ",{field:"total"}," 位客户，本页显示 ",{field:"shown"}," 位：",{field:"people"}];
const countDraft=["The synced WhatsApp conversations contain ",{field:"total"}," distinct contacts."];

function evidenceFixture(t:TestContext){
  let granted=true;
  t.mock.method(pool,"query",async(sql:string,args:unknown[])=>{
    if(sql.includes("WITH gate")){
      if(args.includes(boss.grant))
        assert.deepEqual(args.slice(-4),[boss.runId,"fixture-agent",boss.sender,boss.grant]);
      const allowed=!sql.includes("SELECT FALSE AS ok") && (granted || !args.includes(boss.grant));
      const limit=Number(args[6]);
      return {rows:[{allowed,total:people.length,both:0,waiting:0,messages:12,people:people.slice(0,limit)}]};
    }
    return {rows:[],rowCount:granted || !args?.includes(boss.grant)?1:0};
  });
  return {revoke:()=>{granted=false}};
}

function modelFixture(t:TestContext,review:(answer:string)=>boolean=()=>true){
  const stages:string[]=[];
  t.mock.method(globalThis,"fetch",async(url:RequestInfo|URL,init?:RequestInit)=>{
    assert.equal(String(url),"https://planner.invalid/chat/completions");
    const {messages}=JSON.parse(String(init?.body));
    const stage=messages[0].content.split(" ")[2].split(".")[0];
    const {facts,answer}=JSON.parse(messages[1].content);
    assert.doesNotMatch(messages[1].content,/\b(?:Ada|Wren|Bea)\b|1202555/u);
    stages.push(stage);
    let output:object;
    if(stage==="writer"){
      output={answer:facts.report==="list"?`客户对话同步记录共有 ${facts.totalContacts} 位客户，显示 ${facts.shown} 位。\n{CONTACTS}`:
        `There are ${facts.totalContacts} distinct contacts in the synced WhatsApp conversations.`};
    }else{
      assert.equal(stage,"verifier");
      output={valid:review(answer),requested:"standard"};
    }
    return Response.json({choices:[{finish_reason:"stop",message:{content:JSON.stringify(output)}}]});
  });
  return stages;
}

test("authorized preview and boss lists show every fitting row by default and honor an explicit limit",async t=>{
  evidenceFixture(t);
  const stages=modelFixture(t);
  for(const [question,listSize,shown] of [[overview,"unspecified",9],[allNames,"all",9],["只列前八位",8,8]] as const){
    const plan=decode({action:"customers",language:"simplified",period:"unspecified",selection:"standard",
      report:"list",listSize,draft:listDraft},question,"2026-12-28")!;
    for(const access of [consoleReader,boss] as const){
      const e=await groupEvidence(access,groupGoal(plan),question);
      assert.deepEqual(e.positions,people.slice(0,shown).map(row=>row.id));
      const reply=await renderEvidence(question,plan.language,e,async()=>true,[],plan.draft);
      assert.deepEqual(reply.split("\n").slice(1),expectedNames.slice(0,shown));
      assert.match(reply,new RegExp(`有 9 位客户，本页显示 ${shown} 位`));
    }
  }
  assert.deepEqual(stages,Array(6).fill("verifier"));
});

test("valid simple drafts stay eligible with explicit false flags that leave the plan unchanged",async t=>{
  evidenceFixture(t);
  const stages=modelFixture(t);
  for(const [question,report,language,draft] of [[overview,"list","simplified",listDraft],[howMany,"count","english",countDraft]] as const){
    const plan=decode({action:"customers",report,language,selection:"standard",period:"unspecified",listSize:"unspecified",
      draft,whatsappOnly:false,event:false},question,"2026-12-28")!;
    for(const access of [consoleReader,boss] as const){
      const e=await groupEvidence(access,groupGoal(plan),question);
      const reply=await renderEvidence(question,plan.language,e,async()=>true,[],plan.draft);
      if(report==="list") assert.deepEqual(reply.split("\n").slice(1),expectedNames);
      else assert.match(reply,/\b9 distinct contacts\b/u);
    }
  }
  assert.deepEqual(stages,["verifier","verifier","verifier","verifier"]);
});

test("a rejected draft uses the verified writer fallback and a revoked grant stops substitution",async t=>{
  const fixture=evidenceFixture(t);
  let revoke=false;
  const stages=modelFixture(t,answer=>{
    if(revoke) fixture.revoke();
    return !answer.includes("本页显示");
  });
  const plan=decode({action:"customers",report:"list",language:"simplified",period:"unspecified",listSize:"unspecified",
    selection:"standard",draft:listDraft},overview,"2026-12-28")!;
  const e=await groupEvidence(boss,groupGoal(plan),overview);
  const render=()=>renderEvidence(overview,plan.language,e,async()=>true,[],plan.draft);
  assert.deepEqual((await render()).split("\n").slice(1),expectedNames);
  assert.deepEqual(stages,["verifier","writer","verifier"]);
  revoke=true;
  await assert.rejects(render(),{reason:"access"});
  assert.deepEqual(stages,["verifier","writer","verifier","verifier"]);
  await assert.rejects(groupEvidence({...boss,phone:"different-archive"},groupGoal(plan),overview),/Read unavailable/u);
});

test("paging shares the last visible range with the planner and validates the next range before rendering",async t=>{
  const {planTurn}=await import("../src/intelligence/model.ts");
  const {writeAnswer}=await import("../src/intelligence/model.ts");
  const prior={kind:"activity",report:"list",filter:"all",offset:3,shown:3,total:8,listSize:3,listThrough:"987654321",
    count:false,chinese:false,language:"english"} as const;
  t.mock.method(pool,"query",async()=>({rows:[],rowCount:1}));
  const calls:{system:string;input:Record<string,unknown>}[]=[];
  t.mock.method(globalThis,"fetch",async(_url:RequestInfo|URL,init?:RequestInit)=>{
    const {messages}=JSON.parse(String(init?.body));
    const system=messages[0].content as string;
    calls.push({system,input:JSON.parse(messages[1].content)});
    const result=system.includes("role planner")?{action:"customers",report:"list",language:"english",previous:true,more:true,
      periodOnly:false,period:"unchanged",selection:"previous",listSize:2,pageSizeQuote:"two"}:
      system.includes("role writer")?{answer:"Showing the next 2 of 8 synced contacts.\n{CONTACTS}"}:{valid:true,requested:"standard"};
    return Response.json({choices:[{finish_reason:"stop",message:{content:JSON.stringify(result)}}]});
  });
  const question="The next two please.";
  for(const preview of [true,false]){
    calls.length=0;
    const plan=await planTurn(question,prior,{preview,customerAccess:true},async()=>true);
    const goal=groupGoal(plan,prior);
    assert.deepEqual([goal.offset,goal.listSize,goal.listThrough],[6,2,prior.listThrough]);
    const facts={report:"list",totalContacts:8,shown:2,offset:goal.offset,requested:goal.listSize,more:false,
      remaining:0,contactBlock:"{CONTACTS}",introLimit:300};
    await writeAnswer({question,language:"english",facts,purpose:"list"},async()=>true,true,["8","2","{CONTACTS}"]);
    const [planner,writer,review]=calls;
    const previous=planner.input.previous as Record<string,unknown>;
    assert.deepEqual([previous.listSize,previous.offset,previous.shown,previous.total],[3,3,3,8]);
    assert.doesNotMatch(JSON.stringify(calls),/987654321/u);
    for(const call of [writer,review]){
      assert.match(call.system,/offset counts contacts already displayed/);
      assert.deepEqual(call.input.required,["8","2","{CONTACTS}"]);
    }
  }
});

test("missing list facts trigger a structured repair, with counts and contact block bound before independent review",async t=>{
  const {writeAnswer}=await import("../src/intelligence/model.ts");
  const calls:string[]=[];
  let reviewed="";
  t.mock.method(pool,"query",async()=>({rows:[]}));
  t.mock.method(globalThis,"fetch",async(_url:RequestInfo|URL,init?:RequestInit)=>{
    const {messages}=JSON.parse(String(init?.body));
    const system=messages[0].content;
    const writer=system.includes("role writer");
    calls.push(writer?"writer":"verifier");
    const data=JSON.parse(messages[1].content);
    if(!writer) reviewed=data.answer;
    const result=!writer?{valid:true,requested:"standard"}:
      system.includes("beforeTotal")?{beforeTotal:"Synced WhatsApp has ",betweenCounts:" contacts. This page shows the next ",afterShown:"."}:
        {answer:"Here is the next page."};
    return Response.json({choices:[{finish_reason:"stop",message:{content:JSON.stringify(result)}}]});
  });
  const facts={report:"list",totalContacts:86,shown:17,offset:17,requested:17,more:true,remaining:52,
    contactBlock:"{CONTACTS}",introLimit:300};
  const answer=await writeAnswer({question:"Continue",language:"english",facts,purpose:"list"},async()=>true,true,["86","17","{CONTACTS}"]);
  assert.deepEqual(calls,["writer","writer","verifier"]);
  assert.equal(answer,"Synced WhatsApp has 86 contacts. This page shows the next 17.\n{CONTACTS}");
  assert.equal(reviewed,answer);
});

test("a repair cannot introduce its own digits, internal references or an empty separator",async t=>{
  const {writeAnswer}=await import("../src/intelligence/model.ts");
  t.mock.method(pool,"query",async()=>({rows:[]}));
  let separator="",reviews=0;
  t.mock.method(globalThis,"fetch",async(_url:RequestInfo|URL,init?:RequestInit)=>{
    const {messages}=JSON.parse(String(init?.body));
    const system=messages[0].content;
    if(!system.includes("role writer")) reviews++;
    const result=system.includes("beforeTotal")?{beforeTotal:"There are ",betweenCounts:separator,afterShown:"."}:{answer:"Missing facts"};
    return Response.json({choices:[{finish_reason:"stop",message:{content:JSON.stringify(result)}}]});
  });
  const facts={report:"list",totalContacts:87,shown:17,offset:17,more:true,contactBlock:"{CONTACTS}",introLimit:300};
  for(separator of [" contacts. Also synced 88. "," {C2} ","   ","{CONTACTS}"]){
    await assert.rejects(writeAnswer({question:"Next",language:"english",facts,purpose:"list"},async()=>true,true,["87","17","{CONTACTS}"]));
  }
  assert.equal(reviews,0);
});

test("an unnumbered list uses the complete authorized selection and respects smaller configured limits",async t=>{
  evidenceFixture(t);
  const plan=decode({action:"customers",report:"list",language:"english",selection:"standard"},
    "Which contacts have we spoken to?","2026-12-28")!;
  const original=config.agent.humanHistoryLimit;
  t.after(()=>{config.agent.humanHistoryLimit=original;});
  for(const access of [consoleReader,boss] as const){
    for(const limit of [5,30,100]){
      config.agent.humanHistoryLimit=limit;
      const e=await groupEvidence(access,groupGoal(plan),"Which contacts have we spoken to?");
      assert.deepEqual(e.positions,people.slice(0,limit).map(person=>person.id));
      assert.ok(e.scope && "kind" in e.scope);
      const next=groupGoal({...plan,more:true},e.scope);
      assert.equal(next.offset,Math.min(limit,people.length));
      assert.equal(next.listThrough,e.scope.listThrough);
    }
  }
});
