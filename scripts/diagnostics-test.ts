import assert from "node:assert/strict";
import {test} from "node:test";
import {mark,measure,safeTimings,StageError,timings,type Timing} from "../src/diagnostics.ts";

test("concurrent voice and model stages stay separate and contain no provider bodies", async()=>{
  const voice:Timing[]=[], model:Timing[]=[];
  await Promise.all([
    timings.run(voice,()=>assert.rejects(measure("speech",async()=>{
      await new Promise(resolve=>setImmediate(resolve));
      throw new StageError("provider","PRIVATE_CANARY",429);
    }))),
    timings.run(model,()=>assert.rejects(measure("planner",async()=>{
      throw new DOMException("PRIVATE_CANARY","TimeoutError");
    }))),
  ]);
  assert.deepEqual(safeTimings(voice),[{stage:"speech",ms:voice[0].ms,reason:"provider",http:429}]);
  assert.deepEqual(safeTimings(model),[{stage:"planner",ms:model[0].ms,reason:"timeout"}]);
  assert.doesNotMatch(JSON.stringify([voice,model]),/PRIVATE_CANARY/);
  assert.equal(timings.getStore(),undefined);
});

test("admin stages reject unrecognized fields, payloads and invalid durations",()=>{
  assert.deepEqual(safeTimings([null,{stage:"PRIVATE",ms:0},{stage:"writer",ms:-1},
    {stage:"verifier",ms:2,reason:"PRIVATE",raw:"PRIVATE",http:999,attempt:1}]),
    [{stage:"verifier",ms:2,attempt:1}]);
  assert.deepEqual(safeTimings({}),[]);
});

test("a long run keeps the last failure within the stage budget",()=>{
  const list:Timing[]=[];
  timings.run(list,()=>{
    for(let i=0;i<70;i++)mark("tool",performance.now());
    mark("writer",performance.now(),"invalid_schema",2);
  });
  assert.equal(list.length,64);
  assert.equal(list.at(-1)?.reason,"invalid_schema");
});
