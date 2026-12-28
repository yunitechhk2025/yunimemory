import test from "node:test";
import assert from "node:assert/strict";
import {counts,scenarios} from "./intelligence/cases.ts";
import {grade,range} from "./intelligence/score.ts";
import type {Plan} from "../src/intelligence/model.ts";

test("500 independent prompt and focus pairs retain the agreed distribution and date regressions",()=>{
  const rows=scenarios();
  assert.equal(rows.length,500);
  assert.equal(new Set(rows.map(r=>r.id)).size,500);
  assert.equal(new Set(rows.map(r=>JSON.stringify([r.focus,r.question]))).size,500);
  for(const [name,n] of Object.entries(counts)) assert.equal(rows.filter(r=>r.category===name).length,n);
  const before=rows.find(r=>r.question==="List the customers we spoke to two days ago.")!;
  const tied=rows.find(r=>r.question==="今日我同邊個客戶傾得最多？")!;
  assert.equal(before.expected.day,"dayBeforeYesterday");
  assert.equal(tied.expected.report,"volume");
  const today="2024-03-02";
  assert.deepEqual(range(before.expected.day!,today),["2024-02-29","2024-02-29"]);
  const plan={action:"customers",report:"volume",filter:"all",write:false,period:{start:today,end:today}} as Plan;
  assert.deepEqual(grade(tied,plan,today),[]);
  assert.deepEqual(grade(tied,{...plan,period:undefined},today),["period=missing"]);
  assert.deepEqual(grade(tied,{...plan,filter:"both",write:true},today),["write=true","filter=both"]);
  assert.equal(grade(before,{...plan,report:"list"},today).length,1);
});
test("a scheduled report cannot pass with a missing time, audience or quoted instruction",()=>{
  const job=scenarios().find(r=>r.expected.minute===480)!;
  assert.deepEqual(grade(job,{action:"schedule",write:true,filter:"all"} as Plan,"2024-03-02"),
    ["minute=missing","filter=all","no quote"]);
});

test("a limited source set is compared independently of order and rejects a wider scope",()=>{
  const task=scenarios().find(r=>r.expected.sources?.length===2)!;
  const plan={...task.expected,sources:["Calendar","Gmail"]} as Plan;
  assert.deepEqual(grade(task,plan,"2026-12-28"),[]);
  for(const sources of [["Drive","Calendar","Gmail"],["Gmail"],undefined] as const){
    assert.deepEqual(grade(task,{...plan,sources:sources && [...sources]},"2026-12-28"),["sources=mismatch"]);
  }
});
