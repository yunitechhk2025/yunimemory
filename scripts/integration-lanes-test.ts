import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {setTimeout as delay} from "node:timers/promises";
import test from "node:test";
import {integrationLanes,runLanes} from "./integration-lanes.ts";

const names=Array.from({length:9},(_,i)=>"postgresql://127.0.0.1/test"+i);
const lanes=integrationLanes("postgresql://127.0.0.1/postgres",names,"/fixture");
test("all offline launch arguments survive, only independent databases overlap",()=>{
  const [agent,other]=lanes;
  const manifest=lanes.flat().map(({script,args})=>[script,...args].join(" "));
  assert.deepEqual(manifest,[
    "scripts/orchestrator-check.ts","scripts/challenge.ts --offline",
    ...["original","unseen"].map(s=>"scripts/challenge.ts --offline --business="+s+" --rounds=100"),
    ...["history","holdout","memory","memory-chat","memory-analysis","memory-transfer"].map(s=>"scripts/challenge.ts --offline --evidence="+s),
    ...["online-check","intelligence/workflow","speed-check","activity-check","brief-language-check",
      "gemini-video-key-check","reply-preferences-check","learning-check","delivery-check","execution-check","number-a-check",
      "boss-wiki-check","customer-status-check","demo-cases-smoke","simulate","simulate"].map(s=>"scripts/"+s+".ts")
  ]);
  assert.equal(agent.length,1);
  assert.equal(agent[0].env.DATABASE_URL,names[5]);
  assert.ok(other.every(t=>!Object.values(t.env).includes(names[5])));
  assert.equal(other.filter(t=>t.env.DATABASE_URL===names[2]).length,8);
  assert.deepEqual(other.slice(-2).map(t=>t.env.YUNI_SIM_REFERENCE),["0","1"]);
  assert.equal(new Set(other.slice(-2).map(t=>t.env.MEDIA_DIR)).size,2);
  assert.ok(lanes.flat().every(t=>t.env.LINKED_AUTH_DIR?.startsWith("/fixture/")));
  assert.match(readFileSync("scripts/demo-cases-smoke.ts","utf8"),/LINKED_AUTH_DIR: path.join\(runDir,/);
});
test("lanes overlap, stop on failure and drain running checks before cleanup",async()=>{
  const events:string[]=[];
  await assert.rejects(runLanes([[1],[2,3]],async id=>{
    events.push("start"+id);
    if(id===2)throw Error("fixture failure");
    await delay(15);
    events.push("end"+id);
  }),/fixture failure/);
  assert.deepEqual(events,["start1","start2","end1"]);
});
test("cancellation stops new launches and waits for the active fixture",async()=>{
  const abort=new AbortController();
  const events:number[]=[];
  await assert.rejects(runLanes([[1,2],[3,4]],async id=>{
    events.push(id);
    await delay(5);
    abort.abort(Error("cancelled"));
    events.push(-id);
  },abort.signal),/cancelled/);
  assert.deepEqual(events,[1,3,-1,-3]);
});
