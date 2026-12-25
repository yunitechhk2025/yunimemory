import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {executionMode,reportWorkflow,scheduleWorkflow} from "../src/intelligence/workflow.ts";

test("Hybrid is the default and its graph dependency ships in production",()=>{
  assert.equal(executionMode,"hybrid");
  const pkg=JSON.parse(readFileSync("package.json","utf8"));
  assert.ok(pkg.dependencies["@langchain/langgraph"]);
  assert.match(readFileSync("src/intelligence/owner.ts","utf8"),/await scheduleWorkflow/);
  assert.match(readFileSync("src/intelligence/monitor.ts","utf8"),/await reportWorkflow/);
  assert.doesNotMatch(readFileSync("src/intelligence/orchestrator.ts","utf8"),/langgraph/);
});

test("Approval and cancellation proposals use only the selected operation and current authorization",async()=>{
  const turns=await Promise.all(Array.from({length:24},async(_,i)=>{
    const allowed=i%3!==0,confirm=i%2===0;
    const calls:string[]=[];
    const submit=async(name:string)=>{calls.push(name);return i};
    const value=await scheduleWorkflow(confirm,async()=>allowed,()=>submit("proposal"),()=>submit("change"));
    assert.deepEqual(calls,allowed?[confirm?"change":"proposal"]:[]);
    assert.equal(value,allowed?i:undefined);
    return value;
  }));
  assert.equal(turns.filter(x=>x!==undefined).length,16);
});

test("Report execution stops at a denial, empty evidence or unverified draft and never repeats a send",async()=>{
  for(const stop of ["denied","empty","unverified","uncertain","success"]){
    const seen:string[]=[];
    const run=()=>reportWorkflow(async()=>{seen.push("check");return stop!=="denied"},
      async()=>{seen.push("read");return stop!=="empty"},
      async()=>{seen.push("verify");if(stop==="unverified") throw Error("unverified")},
      async()=>{seen.push("send");if(stop==="uncertain") throw Error("uncertain");return true});
    if(stop==="uncertain" || stop==="unverified") await assert.rejects(run,new RegExp(stop));
    else assert.equal(await run(),stop==="success");
    const length=stop==="denied"?1:stop==="empty"?2:stop==="unverified"?3:4;
    assert.deepEqual(seen,["check","read","verify","send"].slice(0,length));
  }
});

test("Explicit native mode preserves the same denial and single-send boundary",()=>{
  const run=spawnSync(process.execPath,["--input-type=module","-e",`
    import assert from "node:assert/strict";
    import {executionMode,reportWorkflow,scheduleWorkflow} from "./src/intelligence/workflow.ts";
    assert.equal(executionMode,"native");
    let sent=0;
    await scheduleWorkflow(true,async()=>false,async()=>assert.fail(),async()=>assert.fail());
    await assert.rejects(()=>reportWorkflow(async()=>true,async()=>true,async()=>{},async()=>{sent++;throw Error("unknown")}));
    assert.equal(sent,1);
  `],{encoding:"utf8",env:{PATH:process.env.PATH,YUNI_EXECUTION_MODE:"native"}});
  assert.equal(run.status,0,run.stderr);
});
