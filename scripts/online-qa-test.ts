import test from "node:test";
import assert from "node:assert/strict";
import {mkdirSync,writeFileSync,readFileSync} from "node:fs";
import {settings,meter,base,flash,hydrogen,summary,classify,type Result} from "./online/policy.ts";
import {freeLedger} from "./online/ledger.ts";
import {scenarios} from "./intelligence/cases.ts";
import {sampleIds,compare} from "./online/pair.ts";

test("release uses an isolated credential and never reads the live route",()=>{
  const deploy=readFileSync(".github/workflows/deploy.yml","utf8");
  const gate=deploy.slice(deploy.indexOf("  evaluate:"),deploy.indexOf("  deploy:"));
  assert.ok(gate.includes("secrets.YUNI_QA_RELEASE_KEY"));
  assert.doesNotMatch(gate,/LLM_API_KEY:|on_host/);
  assert.match(gate,/secrets.YUNI_QA_RELEASE_KEY != secrets.GEMINI_API_KEY/);
  assert.ok(deploy.includes("needs: evaluate"));
  assert.doesNotMatch(deploy,/evaluate-gemini\.sh/);
});

test("only manual opt-in enables the matched control after a complete free sample",()=>{
  const flow=readFileSync(".github/workflows/online-qa.yml","utf8");
  assert.match(flow,/cron: '17 20 \* \* \*'/);
  const control=flow.slice(flow.indexOf("- name: Explicitly requested"),flow.indexOf("- name: Compare paired"));
  assert.ok(control.includes("if: github.event_name == 'workflow_dispatch' && inputs.compare"));
  assert.ok(control.includes("flash.json") && control.includes(".complete"));
  assert.equal(flow.split("npm run qa:control").length,2);
  assert.ok(control.includes("npm run qa:control"));
  assert.ok(flow.includes("secrets.YUNI_QA_FREE_KEY != secrets.YUNI_QA_RELEASE_KEY"));
  assert.ok(flow.includes("GITHUB_RUN_ATTEMPT") && flow.includes("^[1-4]$"));
});

const config=settings("flash",{YUNI_QA_FREE_KEY:"free-fixture"});
const url="https://generativelanguage.googleapis.com/v1beta/models/"+flash+":generateContent";
const init={method:"POST",headers:{"x-goog-api-key":"free-fixture"},body:"{}"};
const tokens=()=>({inputTokens:10,outputTokens:20});
test("free runner fails closed on shared, missing or substituted credentials and routes",async()=>{
  assert.throws(()=>settings("flash",{LLM_API_KEY:"live",YUNI_QA_RELEASE_KEY:"release"}));
  assert.throws(()=>settings("flash",{YUNI_QA_FREE_KEY:"shared",GEMINI_API_KEY:"shared"}));
  assert.throws(()=>settings("control",{YUNI_QA_FREE_KEY:"shared",YUNI_QA_RELEASE_KEY:"shared"}));
  assert.equal(settings("flash",{YUNI_QA_FREE_KEY:"isolated",LLM_MODEL:hydrogen}).model,flash);
  for(const [endpoint,headers] of [[url.replace(flash,hydrogen),init.headers],[url,{"x-goog-api-key":"live"}],
    [url+"?key=forbidden",init.headers]] as const){
    const m=meter(config,async()=>Response.json({}),tokens);
    await assert.rejects(m.guarded(endpoint,{...init,headers}));
    assert.equal(m.stats.attempts,0);
  }
  const compat=meter({...config,transport:"compat"},async()=>Response.json({}),tokens);
  const post={method:"POST",headers:{authorization:"Bearer free-fixture"},body:JSON.stringify({model:flash})};
  await compat.guarded(base+"/chat/completions",post);
  await assert.rejects(compat.guarded(base+"/chat/completions",{...post,body:JSON.stringify({model:hydrogen})}));
  assert.equal(compat.stats.attempts,1);
});
test("Pacific day rollover, shared ledger, pacing and quota stop",async()=>{
  let t=Date.parse("2026-12-28T07:00:00Z");
  const ledger=freeLedger(":memory:",()=>t);
  try{
    for(let i=0;i<450;i++){
      assert.equal(ledger.reserve(),0);
      if(i<449) assert.equal(ledger.reserve(),5001);
      t+=5001;
    }
    assert.equal(ledger.reserve(),-1);
    t=Date.parse("2026-12-28T08:00:00Z");
    assert.equal(ledger.reserve(),0);
    let calls=0;
    const m=meter(config,async()=>new Response("PRIVATE_CANARY",{status:++calls===1?429:200}),tokens,
      ledger.reserve,async ms=>{t+=ms});
    await m.guarded(url,init);
    await assert.rejects(m.guarded(url,init));
    assert.deepEqual([calls,m.stats.waitingMs,m.stats.stop],[1,5001,"quota"]);
    assert.doesNotMatch(JSON.stringify(m.stats),/PRIVATE_CANARY|fixture/);
  }finally{ledger.close()}
});
test("HTTP attempts include network failures and retries, preserving unknown usage",async()=>{
  let attempts=0;
  const m=meter({...config,limit:2},async()=>{
    if(!attempts++) throw new TypeError("PRIVATE_CANARY");
    return Response.json({});
  },tokens);
  await assert.rejects(m.guarded(url,init));
  await m.guarded(url,init);
  await assert.rejects(m.guarded(url,init));
  const result=summary(m.stats,flash,[]);
  assert.deepEqual([attempts,result.attempts,result.network,result.successes,result.unknownUsage,result.stop,result.measuredListUsd],
    [2,2,1,1,1,"budget",0.000053]);
});
test("paired sample rejects an incomplete or incompatible baseline",()=>{
  const ids=sampleIds();
  assert.equal(new Set(ids).size,50);
  const dataset=scenarios().filter(s=>ids.includes(s.id));
  assert.equal(new Set(dataset.map(s=>s.category)).size,9);
  assert.ok(dataset.some(s=>s.category==="Permissions"));
  assert.deepEqual(dataset.map(s=>s.id),ids);
  mkdirSync("data/qa",{recursive:true});
  writeFileSync("data/qa/customer-qa.online-sample.json",JSON.stringify(dataset,null,2));
  const checks:Result[]=ids.map(id=>({id,outcome:"pass",ms:1,stages:[]}));
  const a={version:"fixture",day:"2026-12-28",model:flash,complete:true,transport:"native",checks,
    responseMs:[23,25,27],attempts:50,unknownUsage:0,measuredListUsd:0.1,waitingMs:0,elapsedMs:100};
  const b={...a,model:hydrogen,checks:structuredClone(checks)};
  b.checks[0].outcome="provider";
  b.checks[1].outcome="mismatch";
  const pair=compare(a,b);
  assert.deepEqual([pair.flash.matched,pair.hydrogen.matched,pair.hydrogen.unverified,pair.hydrogen.different],[50,48,1,1]);
  for(const patch of [{day:"other"},{version:"changed"},{complete:false},{transport:"compat"},{checks:checks.slice(1)}])
    assert.throws(()=>compare(a,{...b,...patch}));
});
test("fictional online failure classifications regenerate without customer data",()=>{
  const rows=[
    ["River 最新确认的席位需求是多少？","provider",classify(false,[{stage:"verifier",ms:100,reason:"truncated"},{stage:"verifier",ms:100,reason:"timeout"}])],
    ["我上一条问了你什么？","mismatch",classify(false,[{stage:"writer",ms:1}])],
    ["Who replied yesterday?","quota",classify(false,[{stage:"planner",ms:1,http:429,reason:"provider"}])],
    ["只查 Avery 的聊天","internal",classify(false,[{stage:"authorize",ms:1,reason:"access"}])],
    ["What about River?","invalid_output",classify(false,[{stage:"writer",ms:1,reason:"invalid_schema"}])],
    ["上次分别聊了什么？","pass",classify(true,[{stage:"verifier",ms:1}])]
  ].map(([question,expected,actual])=>({question,expected,actual,passed:actual===expected}));
  mkdirSync("data/qa",{recursive:true});
  writeFileSync("data/qa/customer-qa.online.json",JSON.stringify(rows,null,2));
  assert.ok(rows.every(r=>r.passed));
});
