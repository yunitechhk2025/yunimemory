import assert from "node:assert/strict";
import test from "node:test";

Object.assign(process.env,{
  DATABASE_URL:"postgresql://127.0.0.1:1/test",ADMIN_PASSWORD:"fixture",WA_HUMAN_SOURCE:"linked",
  LLM_API_KEY:"fixture",LLM_BASE_URL:"https://planner.invalid",LLM_MODEL:"gemini-fixture",
});
const {pool}=await import("../src/db.ts");
const {customerEvidence}=await import("../src/conversation/customer-chats.ts");
const access=await import("../src/customer/access.ts");
const {config}=await import("../src/config.ts");
const {discussionEvidence,groupEvidence,individual}=await import("../src/intelligence/evidence.ts");
const {decode,writeAnswer}=await import("../src/intelligence/model.ts");

const phone="12025550122";
const rows=[
  {speaker:"inbound",position:1,total:2,type:"text",hkt:"2026-11-13 08:12",body:"I sent the supplier sample."},
  {speaker:"outbound",position:2,total:2,type:"text",hkt:"2026-11-13 08:11",body:"Rin will confirm the order."},
];

test("individual chat and formatted evidence preserve direction without assigning the contact a role",async t=>{
  const boss={phone:config.archiveId!,runId:"synthetic-run",sender:"12025550133",grant:"synthetic-grant"};
  t.mock.method(pool,"query",async(sql:string,args:unknown[])=>{
    if(sql.includes("boss_numbers"))
      assert.deepEqual(args.slice(-4),[boss.runId,config.channels.agent?.phoneNumberId,boss.sender,boss.grant]);
    return sql.includes("WITH eligible")?{rows}:{rowCount:1};
  });
  const plan=decode({action:"contact",language:"english",topic:"chat",target:"+"+phone},"Read chat with +"+phone,"2026-11-14")!;
  const result=await individual(access.consoleReader,plan,"Read chat");
  const bossResult=await individual(boss,plan,"Read chat with my colleague");
  assert.deepEqual(bossResult.facts,result.facts);
  assert.deepEqual((result.facts as {inbound:string;outbound:string}).inbound,"contact");
  assert.deepEqual((result.facts as {inbound:string;outbound:string}).outbound,"team");
  assert.deepEqual((result.facts as {messages:{speaker:string}[]}).messages.map(row=>row.speaker),["inbound","outbound"]);
  for(const [lang,labels] of [
    ["english",["Contact","Team"]],["simplified",["联系人","团队"]],["cantonese",["聯絡人","團隊"]],
  ] as const){
    const formatted=await customerEvidence(access.consoleReader,phone,
      {text:"Read chat",chinese:lang!=="english",overview:false,status:false,whatsAppOnly:true},undefined,lang);
    assert.deepEqual(formatted.evidence.split("\n").map(line=>line.match(/ · (.+?)\]/u)?.[1]),labels);
  }
});

test("aggregate samples, investigation and displayed chats expose the same neutral direction",async t=>{
  const messages=rows.map(({speaker,hkt,body})=>({speaker,hkt,body,day:"2026-11-13"}));
  const entry={id:phone,n:2,received:1,days:1,prev:0,waiting:true,last:"2026-11-13",
    saved_name:"Rin",verified_name:null,notify_name:null,reply_minutes:null,samples:messages};
  function check(value:unknown) {
    const facts=value as {inbound:string;outbound:string;people:{messages?:typeof messages;samples?:typeof messages}[]};
    assert.equal(facts.inbound,"contact");
    assert.equal(facts.outbound,"team");
    const [person]=facts.people;
    assert.deepEqual((person.samples??person.messages??[]).map(row=>row.speaker),["inbound","outbound"]);
  }
  t.mock.method(pool,"query",async(sql:string)=>{
    if(sql.includes("WITH gate")) {
      assert.match(sql,/'speaker',CASE WHEN incoming THEN 'inbound' ELSE 'outbound' END/u);
      assert.match(sql,/CASE WHEN incoming THEN 'inbound' ELSE 'outbound' END AS speaker/u);
      return {rows:[{allowed:true,total:1,both:1,hits:0,messages:2,people:[entry]}]};
    }
    if(sql.includes("WITH ORDINALITY")){
      assert.match(sql,/\bdirection AS speaker\b/u);
      return {rows:[{available:true,messages}]};
    }
    return {rowCount:1,rows:[]};
  });
  t.mock.method(pool,"connect",async()=>({
    query:async(sql:string)=>sql.includes("WITH gate")?pool.query(sql):{rows:[]},
    release(){},
  }));
  t.mock.method(globalThis,"fetch",async(_url:RequestInfo|URL,init?:RequestInit)=>{
    const instruction=JSON.parse(String(init?.body)).messages[0].content as string;
    assert.match(instruction,/Never infer a business relationship from message direction/u);
    return Response.json({choices:[{finish_reason:"stop",message:{content:JSON.stringify({analysis:"Contact sent a sample."})}}]});
  });
  const goal={kind:"activity",report:"needs",count:false,filter:"all",language:"english",chinese:false} as const;
  check((await groupEvidence(access.consoleReader,goal,"Which team and contact requests are recorded?")).facts);
  check((await groupEvidence(access.consoleReader,{...goal,report:"investigate"},"Who sent the samples?")).facts);
  check((await discussionEvidence(access.consoleReader,[phone],{offset:0})).facts);
});

test("both model stages require role provenance on an authorized Number A answer",async t=>{
  const stages:string[]=[];
  t.mock.method(pool,"query",async()=>({rows:[]}));
  t.mock.method(globalThis,"fetch",async(_url:RequestInfo|URL,init?:RequestInit)=>{
    const instruction=JSON.parse(String(init?.body)).messages[0].content as string;
    assert.match(instruction,/Never infer a business relationship from message direction/u);
    assert.match(instruction,/explicit boss context or dated evidence/u);
    const writer=instruction.startsWith("Yuni role writer");
    stages.push(writer?"writer":"verifier");
    return Response.json({choices:[{finish_reason:"stop",message:{content:JSON.stringify(writer?
      {answer:"The contact sent the sample. Their role is unclear."}:{valid:true})}}]});
  });
  const result=await writeAnswer({language:"english",question:"Was this contact a supplier?",purpose:"Records",
    facts:{contact:"{C1}",inbound:"contact",outbound:"team",messages:rows}},async()=>true,true);
  assert.equal(result,"The contact sent the sample. Their role is unclear.");
  assert.deepEqual(stages,["writer","verifier"]);
});

test("role context cannot grant access to individual or displayed records",async t=>{
  let reads=0;
  t.mock.method(pool,"query",async()=>{reads++;return {rowCount:0,rows:[]}});
  const scope={phone:"unrelated-archive",runId:"synthetic-run",sender:"12025550133",grant:"synthetic-grant"};
  const plan=decode({action:"contact",language:"english",topic:"chat",target:"+"+phone},"My supplier +"+phone,"2026-11-14")!;
  await assert.rejects(individual(scope,plan,"They are my supplier"),/Customer scope expired/u);
  await assert.rejects(discussionEvidence(scope,[phone],{offset:0}),/Discussion unavailable/u);
  assert.equal(reads,0);
});
