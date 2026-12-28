import {flashLite} from "../../src/flash-lite.ts";
import assert from "node:assert/strict";
import {readFile,writeFile,stat} from "node:fs/promises";
import {scenarios} from "./cases.ts";
import {evaluationVersion} from "./version.ts";

type Outcome={id:string;ms:number;errors:string[];failed:boolean};
type Result={id:string;paths:Record<string,string>;passed:boolean};
type Flow={mode:string;actual:number;expected:number;ms:number};
const read=async(path:string)=>JSON.parse(await readFile(path,"utf8"));
const prefix="data/qa/customer-qa.intelligence";
const baseline=await read("scripts/fixtures/intelligence-b126d9e.json") as
  {version:string;model:string;results:Outcome[];failedHandlers:string[]};
const handlers="data/qa/intelligence-handlers.json";
const checked=(await stat(handlers)).mtime.toISOString();
const offline:Result[]=await read(handlers);
const cases=scenarios();
assert.deepEqual(offline.map(r=>r.id),cases.map(s=>s.id));
const flow:Flow[]=await read("data/qa/customer-qa.workflows.json");
const workflows=["Native","LangGraph","Hybrid"].map(mode=>{
  const rows=flow.filter(r=>r.mode===mode).sort((a,b)=>a.ms-b.ms);
  assert.equal(rows.length,50);
  return {mode,passed:rows.filter(r=>r.expected===r.actual).length,total:rows.length,median:((rows[24].ms+rows[25].ms)/2).toFixed(2)};
});
const version=await evaluationVersion();
const publish=process.argv.includes("--snapshot");
const measured=process.argv.includes("--measured");
const saved=await read("src/admin/intelligence.json").catch(()=>null);
let interruptions:Outcome[]=[],results:Outcome[]=[],model:{name:string;started:string}|undefined;
if(measured){
  const live=await read("data/qa/intelligence-model.json");
  assert.equal(live.version,version);
  assert.equal(live.model,flashLite);
  interruptions=live.interruptions;
  for(const r of interruptions){
    assert.ok(r.failed && ["network","timeout","provider"].includes(r.errors[0]) && r.errors.length===1);
    assert.deepEqual(Object.keys(r).sort(),["errors","failed","id","ms"]);
  }
  assert.deepEqual(live.results.map((r:Outcome)=>r.id),cases.map(s=>s.id));
  model={name:live.model,started:new Date(live.started).toISOString()};
  results=live.results;
}else if(saved?.version===version){
  model=saved.model;
  interruptions=saved.rows.flatMap((r:{attempts?:Outcome[]})=>r.attempts??[]);
  results=saved.rows.flatMap((r:{plan?:Outcome})=>r.plan?[r.plan]:[]);
}
const rows=cases.map(({id,category,expected,question,focus},i)=>{
  const context=focus && ("kind" in focus?focus.report+" / "+focus.filter:"label" in focus?focus.label+" · WhatsApp messages":undefined);
  const plan=results.find(r=>r.id===id);
  const before=baseline.results.find(r=>r.id===id);
  const {paths,passed}=offline[i];
  assert.ok(paths.admin && paths.boss && (category!=="Permissions" || paths.disabled));
  if(plan){
    assert.ok(Number.isSafeInteger(plan.ms) && plan.ms>=0);
    assert.deepEqual(Object.keys(plan).sort(),["errors","failed","id","ms"]);
    for(const issue of plan.errors) assert.match(issue,/^[a-zA-Z0-9=_ .…-]{1,100}$/u);
  }
  const attempts=interruptions.filter(r=>r.id===id);
  return {id,category,question,context,expected,paths,passed,before,plan,...(attempts.length && {attempts})};
});
const report={version,checked,model,baseline:{version:baseline.version,failedHandlers:baseline.failedHandlers},rows,workflows};
const text=JSON.stringify(report);
assert.doesNotMatch(text,/PRIVATE_CANARY|FORBIDDEN|8529000|Bearer |fixture-admin|api_key|access_token|password/i);
await writeFile(prefix+".json",text);
if(publish){
  assert.ok(measured && rows.every(r=>r.passed && r.plan));
  await writeFile("src/admin/intelligence.json",text+"\n");
}
const csv=[["ID","Category","Question","Prior context","Expected plan","Admin","Boss","Disabled","Planner mismatches","Planner ms","Baseline mismatches","Earlier attempts"],
  ...rows.map(r=>[r.id,r.category,r.question,r.context,JSON.stringify(r.expected),r.paths.admin,r.paths.boss,r.paths.disabled,
    r.plan?r.plan.errors.join(", ")||"Matched":"Unmeasured",r.plan?.ms,r.before?r.before.errors.join(", ")||"Matched":"Unmeasured",r.attempts?.map(a=>a.errors[0]+" "+a.ms+" ms").join(", ")])];
await writeFile(prefix+".csv","\ufeff"+csv.map(line=>line.map(value=>'"'+String(value??"").replaceAll('"','""')+'"').join(",")).join("\r\n"));
const script=await readFile("src/admin/benchmark.js","utf8");
await writeFile(prefix+".html",`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Yuni · Intelligence benchmark</title><body style="background:#f4f6f8"><main></main><script type="module">${script}
showBenchmark(document.querySelector("main"),${text.replaceAll("<","\\u003c")});</script></body></html>`);
console.log("Benchmark",rows.length,"cases,",results.length,"provider measurements",version);
