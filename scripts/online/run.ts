import {setTimeout as wait} from "node:timers/promises";
import {mkdir,writeFile,appendFile,rm} from "node:fs/promises";
import {hongKongNow} from "../../src/hk-time.ts";
import {evaluationVersion} from "../intelligence/version.ts";
import {base,checks,meter,settings,summary,type Mode} from "./policy.ts";
import {freeLedger} from "./ledger.ts";

const mode=process.argv[2] as Mode;
if(!["flash","control","release","planner","benchmark"].includes(mode)) throw Error("Choose a QA suite");
const folder="data/qa/online";
const sample=mode==="flash" || mode==="control";
await rm(folder+"/"+mode+".json",{force:true});
if(sample){
  await rm(folder+"/comparison.json",{force:true});
  await rm(folder+"/"+mode+"-progress.json",{force:true});
}
const config=settings(mode,process.env);
const {model,key,transport,limit}=config;
if(!process.env.YUNI_TEST_DATABASE_URL) throw Error("Missing isolated test database");
if(sample && process.argv.includes("--resume")) throw Error("Paired samples require fresh results");
await mkdir(folder,{recursive:true});
const ledger=mode==="flash"?freeLedger(folder+"/free.sqlite"):undefined;
Object.assign(process.env,{LLM_BASE_URL:base,LLM_MODEL:model,LLM_API_KEY:key,GEMINI_TRANSPORT:transport});
delete process.env.YUNI_QA_FREE_KEY;
delete process.env.YUNI_QA_RELEASE_KEY;
const version=await evaluationVersion();
const started=new Date(),day=hongKongNow().date;
const send=globalThis.fetch;
const observed=meter(config,send,body=>parseUsage(body,transport==="compat"),ledger?.reserve);
let parseUsage:typeof import("../../src/usage.ts").readModelUsage;
globalThis.fetch=async(...args)=>{
  parseUsage??=(await import("../../src/usage.ts")).readModelUsage;
  return observed.guarded(...args);
};
let completed=false;
try{
  if(mode==="release" || mode==="planner"){
    const {evaluate}=await import("../model-fixture.ts");
    await evaluate(mode==="release");
  }else{
    const {benchmark}=await import("../intelligence/provider.ts");
    await benchmark(sample?mode:undefined,async()=>{
      if(observed.stats.stop) throw Error("QA stopped");
      const delay=ledger?.reserve(true)??0;
      if(delay>0){
        observed.stats.waitingMs+=delay;
        await wait(delay);
      }
    });
  }
  completed=true;
}catch{
  console.error("Evaluation interrupted. Inspect the sanitized QA report.");
  process.exitCode=1;
}finally{
  globalThis.fetch=send;
  ledger?.close();
  const planned=sample?50:mode==="release"?51:mode==="planner"?19:undefined;
  const result=summary(observed.stats,model,checks);
  const ran=result.attempts>0 || mode==="benchmark" && process.argv.includes("--resume");
  const complete=completed && ran && !result.stop && (!planned || planned===checks.length) &&
    (!sample || hongKongNow().date===day);
  if(!complete || checks.some(c=>c.outcome!=="pass")) process.exitCode=1;
  const report={mode,model,transport,limit,version,day,started,elapsedMs:Date.now()-started.getTime(),
    complete,passed:complete && !process.exitCode,...result};
  await writeFile(folder+"/"+mode+".json",JSON.stringify(report,null,2));
  const line=[mode,model,transport,report.passed?"PASS":"FAIL",JSON.stringify(result.counts),
    result.attempts+" HTTP attempts",result.unknownUsage+" unmetered",
    "known list USD "+(result.measuredListUsd?.toFixed(6)??"unknown"),
    report.elapsedMs+" ms",result.stop].join(" · ");
  console.log(line);
  if(process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,line+"\n\n");
}
