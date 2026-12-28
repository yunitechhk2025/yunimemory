import test from "node:test";
import {spawnSync} from "node:child_process";
import assert from "node:assert/strict";
import {mkdirSync,writeFileSync,readFileSync} from "node:fs";
import {settings,meter,base,flash,hydrogen,summary,classify,type Result} from "./online/policy.ts";
import {freeLedger} from "./online/ledger.ts";
import {scenarios} from "./intelligence/cases.ts";
import {sampleIds,compare} from "./online/pair.ts";

test("release and manual checks share a guarded Flash Lite entry point",()=>{
  const deploy=readFileSync(".github/workflows/deploy.yml","utf8");
  const flow=readFileSync(".github/workflows/online-qa.yml","utf8");
  assert.ok(deploy.includes("needs: evaluate") && deploy.includes("set_kv YUNI_FLASH_LITE_ONLY true"));
  assert.doesNotMatch(deploy,/evaluate-gemini\.sh/);
  assert.equal(flow.split("on:\n")[1].split("permissions:")[0].trim(),"workflow_dispatch:");
  assert.ok(flow.includes("GITHUB_RUN_ATTEMPT") && flow.includes("^[1-4]$"));
});

const config=settings("flash",{YUNI_GEMINI_KEY:"free-fixture"});
const url="https://generativelanguage.googleapis.com/v1beta/models/"+flash+":generateContent";
const init={method:"POST",headers:{"x-goog-api-key":"free-fixture"},body:"{}"};
const tokens=()=>({inputTokens:10,outputTokens:20});
test("Flash Lite fails closed on legacy, missing or substituted credentials and routes",async()=>{
  assert.throws(()=>settings("flash",{LLM_API_KEY:"live",YUNI_QA_RELEASE_KEY:"release"}));
  assert.throws(()=>settings("flash",{YUNI_QA_FREE_KEY:"shared",GEMINI_API_KEY:"shared"}));
  assert.throws(()=>settings("release",{YUNI_QA_FREE_KEY:"shared",YUNI_QA_RELEASE_KEY:"shared"}));
  assert.equal(settings("flash",{YUNI_GEMINI_KEY:"isolated",LLM_MODEL:hydrogen}).model,flash);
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
test("release spaces every HTTP start and lets serial fixtures wait before starting their deadlines",async()=>{
  const release=settings("release",{YUNI_GEMINI_KEY:"free-fixture"});
  let time=100;
  const starts:number[]=[],waits:number[]=[];
  const durations=[1400,7000,0,0];
  const m=meter({...release,limit:4},async()=>{
    starts.push(time);
    time+=durations[starts.length-1];
    return Response.json({});
  },tokens,undefined,async delay=>{waits.push(delay);time+=delay},()=>time);
  await Promise.all(Array.from({length:3},()=>m.guarded(url,init)));
  assert.deepEqual(starts,[100,6300,13300]);
  assert.deepEqual(waits,[4800]);
  await m.ready();
  await m.ready();
  await m.guarded(url,init);
  assert.deepEqual(starts,[100,6300,13300,19500]);
  assert.deepEqual(waits,[4800,6200]);
  assert.equal(m.stats.waitingMs,11000);
  assert.deepEqual(m.stats.responseMs,durations);
  await m.ready();
  await assert.rejects(m.guarded(url,init));
  assert.equal(m.stats.stop,"budget");
  assert.deepEqual(waits,[4800,6200]);
});
test("an aborted paced request uses no HTTP attempt or shared ledger reservation",async()=>{
  const controller=new AbortController();
  const release=settings("release",{YUNI_GEMINI_KEY:"free-fixture"});
  let time=0,reservations=0;
  const m=meter(release,async()=>Response.json({}),tokens,()=>{reservations++;return 0},
    async(delay,signal)=>{
      if(signal===controller.signal){
        controller.abort();
        signal.throwIfAborted();
      }
      time+=delay;
    },()=>time);
  await m.guarded(url,init);
  await assert.rejects(m.guarded(url,{...init,signal:controller.signal}),{name:"AbortError"});
  assert.deepEqual([m.stats.attempts,reservations,m.stats.stop,m.stats.waitingMs],[1,1,"",0]);
  await m.guarded(url,init);
  assert.deepEqual([m.stats.attempts,reservations,time],[2,2,6200]);
});
test("429 reports only bounded quota details and stops future HTTP requests",async()=>{
  const hidden="PRIVATE_QUOTA_CANARY";
  const type="type.googleapis.com/google.rpc.";
  const minute="GenerateRequestsPerMinutePerProjectPerModel-FreeTier";
  const day="GenerateRequestsPerDayPerProjectPerModel-FreeTier";
  const quota=(...ids:string[])=>({"@type":type+"QuotaFailure",violations:ids.map(quotaId=>({quotaId,description:hidden}))});
  const retry=(retryDelay:string)=>({"@type":type+"RetryInfo",retryDelay});
  const native=(...details:unknown[])=>({error:{code:429,message:hidden,status:"RESOURCE_EXHAUSTED",details}});
  const fixtures=[
    {body:native(quota(minute),retry("1.73456789s")),header:"1",kind:"rate",ms:1735},
    {body:[native(quota(minute,day))],header:"99999999999999999999",kind:"daily",ms:86400000},
    {body:{error:{code:"rate_limit_exceeded",message:hidden}},header:"12",kind:"rate",ms:12000,compat:true},
    {body:native(quota(day),retry("oversized "+hidden)),header:"Wed, 21 Oct 2015 07:28:00 GMT",kind:"daily",ms:0},
    {body:{error:{message:hidden+" "+minute}},header:hidden,kind:"unknown",ms:null},
    {body:{error:{message:hidden.repeat(1000),details:[quota(day)]}},header:"2",kind:"unknown",ms:2000},
  ];
  for(const {body,header,kind,ms,compat} of fixtures){
    const release=settings("release",{YUNI_GEMINI_KEY:"free-fixture",YUNI_QA_TRANSPORT:compat?"compat":"native"});
    const destination=compat?base+"/chat/completions":url;
    const request=compat?{...init,headers:{authorization:"Bearer free-fixture"},body:JSON.stringify({model:flash})}:init;
    let calls=0;
    const m=meter(release,async()=>{
      calls++;
      return Response.json(body,{status:429,headers:{"retry-after":header,"x-private":hidden}});
    },tokens,undefined,async()=>assert.fail("quota stop must not wait or retry"));
    const [first,second]=await Promise.allSettled([m.guarded(destination,request),m.guarded(destination,request)]);
    assert.equal(first.status,"fulfilled");
    assert.equal(second.status,"rejected");
    assert.deepEqual([calls,m.stats.stop],[1,"quota"]);
    assert.deepEqual(summary(m.stats,flash,[]).quota,{kind,retryAfterMs:ms});
    await m.ready();
    assert.doesNotMatch(JSON.stringify(m.stats),/PRIVATE_QUOTA_CANARY|free-fixture|GenerateRequests/);
  }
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

test("manual UAT only exempts the approved initial main push after offline verification",()=>{
  const workflow=readFileSync(".github/workflows/deploy.yml","utf8");
  const job=workflow.split("\n  evaluate:\n")[1].split("\n  deploy:\n")[0];
  assert.match(job,/^    needs: verify$/m);
  assert.match(workflow,/^    needs: evaluate$/m);
  assert.ok(workflow.includes('test "$(git rev-parse origin/main)" = "${{ github.sha }}"'));
  assert.match(job,/BEFORE: \$\{\{ github.event.before \}\}/);
  assert.match(job,/APPROVED_SHA: \$\{\{ vars.YUNI_UAT_SHA \}\}/);
  assert.match(job,/if: steps.policy.outputs.mode == 'evaluate'\n        run: npm run test:model:release/);
  assert.match(job,/if: always\(\) && steps.policy.outputs.mode == 'evaluate'/);
  const policy=job.split("id: policy\n")[1].split("        run: |\n")[1].split("\n      - ")[0];
  const check=readFileSync(".github/workflows/check.yml","utf8");
  assert.ok(check.includes("github.event.before == 'bdb37041a9d63d12262f45e6ed04931803235349'"));
  assert.ok(check.includes("github.event_name == 'push' && github.ref == 'refs/heads/main'"));
  assert.ok(check.includes('[[ "$GITHUB_RUN_ATTEMPT" == 1 && "$GITHUB_SHA" == "$APPROVED_SHA" ]] || exit 1'));
  assert.ok(check.includes("node --test scripts/directory-test.ts"));
  assert.ok(check.includes("if: steps.uat.outputs.scoped != 'true'\n        run: npm run check"));
  assert.ok(workflow.includes("set_kv YUNI_V2_ALL 1"));
  assert.ok(workflow.includes("directoryEnabled()") && workflow.includes("directoryEnabled(row.wa_id)"));
  const sha="a".repeat(40);
  const env={GITHUB_REF:"refs/heads/main",GITHUB_EVENT_NAME:"push",GITHUB_RUN_ATTEMPT:"1",
    BEFORE:"bdb37041a9d63d12262f45e6ed04931803235349",APPROVED_SHA:sha,GITHUB_SHA:sha,
    GITHUB_STEP_SUMMARY:"/dev/null"};
  const mode=(patch:Partial<typeof env>)=>{
    const r=spawnSync("bash",["-ec",`GITHUB_OUTPUT=$(mktemp)
trap 'rm "$GITHUB_OUTPUT"' EXIT
${policy}
cat "$GITHUB_OUTPUT"`],{env:{...env,...patch},encoding:"utf8"});
    return r.status===0?r.stdout.trim():"blocked";
  };
  assert.equal(mode({}),"mode=uat");
  for(const patch of [{APPROVED_SHA:""},{APPROVED_SHA:"b".repeat(40)},{GITHUB_RUN_ATTEMPT:"2"},
    {GITHUB_REF:"refs/tags/main"},{GITHUB_REF:"refs/heads/feature"}]){
    assert.equal(mode(patch),"blocked");
  }
  assert.equal(mode({BEFORE:sha,APPROVED_SHA:""}),"mode=evaluate");
  assert.equal(mode({GITHUB_EVENT_NAME:"workflow_dispatch"}),"mode=evaluate");
});

test("manual UAT keeps the Singapore credential on the verified provider only",()=>{
  const workflow=readFileSync(".github/workflows/deploy.yml","utf8");
  const script=workflow.split("            run_root() {")[0].split('            if [[ "$RELEASE_MODE" == uat ]]; then').at(-1);
  assert.ok(script?.includes("SG_KEY"));
  const validate=(key:string,url="https://dashscope-intl.aliyuncs.com/compatible-mode/v1")=>
    spawnSync("bash",["-eu","-c",'if [[ "$RELEASE_MODE" == uat ]]; then'+script],{env:{RELEASE_MODE:"uat",
      SG_KEY:key,SG_BASE:url,YUNI_GEMINI_KEY:"fixture-shared-credential"}}).status;
  for(const n of [16,512]) assert.equal(validate("x".repeat(n)),0);
  for(const bad of ["x".repeat(15),"x".repeat(513),"fixture-shared-credential","x".repeat(16)+"$","AIza"+"x".repeat(16)])
    assert.equal(validate(bad),1);
  assert.equal(validate("x".repeat(16),"https://dashscope-intl.aliyuncs.com.invalid/compatible-mode/v1"),1);
});
