import test, {type TestContext} from "node:test";
import assert from "node:assert/strict";

Object.assign(process.env,{
  DATABASE_URL:"postgresql://127.0.0.1:1/test",YUNI_FLASH_LITE_ONLY:"true",
  YUNI_GEMINI_KEY:"fixture",GEMINI_TRANSPORT:"native"
});
const {pool}=await import("../src/db.ts");
const {writeAnswer,planTurn}=await import("../src/intelligence/model.ts");
const allowed=async()=>true;

function fixture(t:TestContext,outputs:object[]){
  const calls:{system:string;schema:{required:string[]};input:{issue?:string}}[]=[];
  t.mock.method(pool,"query",async()=>({rows:[]}));
  t.mock.method(globalThis,"fetch",async(_url:string,init:RequestInit)=>{
    const {systemInstruction,contents,generationConfig}=JSON.parse(String(init.body));
    calls.push({system:systemInstruction.parts[0].text,schema:generationConfig.responseJsonSchema,
      input:JSON.parse(contents[0].parts[0].text)});
    return Response.json({candidates:[{finishReason:"STOP",content:{role:"model",parts:[{text:JSON.stringify(outputs.shift())}]}}]});
  });
  return calls;
}

const facts={topic:"question",contact:"{C1}",requestedContact:"{C1}",contactMatch:"matched",whatsApp:"Please send a quote."};
const request={question:"Do you know Morgan?",language:"english" as const,purpose:"Answer from permitted business records",facts};
const good={answer:"I found {C1} in the synced contacts."};
const pass={valid:true,identityClaim:"matched",recognitionRequested:true};
for(const [answer,claim] of [
  ["Morgan is not mentioned in the records for {C1}, so I cannot confirm them.","denied"],
  ["No verified membership roster is available.","unrelated"],
  ["There was a quote request.","omitted"],
  ["I know Morgan.","matched"],
  ["I found {C1} and {C1}.","matched"]
]){
  test("reject a conflicting or unbound recognition answer even with a positive verdict: "+claim+" "+answer.length,async t=>{
    const calls=fixture(t,[{answer},{...pass,identityClaim:claim},good,pass]);
    assert.equal(await writeAnswer(request,allowed,true),good.answer);
    assert.equal(calls.length,4);
    assert.ok(calls[1].schema.required.includes("identityClaim"));
    assert.ok(calls[2].input.issue);
  });
}

test("a bare approval cannot authorize a contact denial",async t=>{
  fixture(t,[{answer:"I cannot identify {C1}."},{valid:true},{valid:true}]);
  await assert.rejects(writeAnswer(request,allowed,true));
});

test("a genuine question about message contents need not restate an identity",async t=>{
  const answer="The contact asked for a quote.";
  const calls=fixture(t,[{answer},{valid:true,identityClaim:"omitted",recognitionRequested:false}]);
  assert.equal(await writeAnswer({...request,question:"What did Morgan ask for?"},allowed,true),answer);
  assert.equal(calls.length,2);
});

test("individual, explanation and ordinary writer prompts exclude unrelated limitations",async t=>{
  const calls=fixture(t,[good,good,good,good,good]);
  for(const scope of [facts,{history:[]},{unsupportedSelection:"groups"},{unsupportedSelection:"unsupported"},{unsupportedSelection:"membership"}]){
    await writeAnswer({...request,facts:scope},allowed);
  }
  for(const c of calls.slice(0,4)) assert.doesNotMatch(c.system,/membership roster|verified membership|WhatsApp groups are outside/iu);
  assert.match(calls[4].system,/membership/iu);
});

test("an unexplained switch from an individual to membership requires planner repair",async t=>{
  const base={periodOnly:false,period:"unchanged",language:"english",listSize:"unspecified"};
  const calls=fixture(t,[{...base,action:"customers",selection:"membership"},{...base,action:"explain",selection:"standard"}]);
  const plan=await planTurn("why can not confirm",{phone:"12025550100",label:""}, {},allowed);
  assert.equal(plan.action,"explain");
  assert.equal(calls.length,2);
});

test("unknown and ambiguous identifiers cannot be upgraded to a confirmed customer",async t=>{
  const correction={answer:"Can you give me the full saved name?"};
  const clarify={valid:true,identityClaim:"denied",recognitionRequested:true};
  fixture(t,[good,pass,correction,clarify,{answer:"There is no verified membership roster."},
    {...pass,identityClaim:"unrelated"},correction,clarify]);
  for(const contactMatch of ["noMatch","unverified"]){
    assert.equal(await writeAnswer({...request,facts:{contactMatch,unresolvedIndividual:true}},allowed,true),correction.answer);
  }
});

test("a new business question after a failed identification does not inherit recognition",async t=>{
  const next={action:"contact",language:"english",periodOnly:false,period:"yesterday",target:"Emery",
    topic:"question",selection:"standard",listSize:"unspecified"};
  fixture(t,[next,{...next,period:"unchanged",topic:"recognition",resolvesPending:true}]);
  const pending={pending:"overview" as const,requested:"recognition" as const,chinese:false,whatsAppOnly:true};
  const fresh=await planTurn("Did Emery confirm yesterday?",pending,{},allowed);
  assert.equal(fresh.resolvesPending,undefined);
  assert.equal(fresh.topic,"question");
  assert.equal((await planTurn("I mean Emery",pending,{},allowed)).resolvesPending,true);
});
