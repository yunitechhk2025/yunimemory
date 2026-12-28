import test from "node:test";
import assert from "node:assert/strict";
import {resume,seal,sequence,stableRun} from "./online/release.ts";
import type {Result} from "./online/policy.ts";
import {spawnSync} from "node:child_process";
import {mkdirSync,writeFileSync} from "node:fs";

const identity={day:"2026-12-28",model:"gemini-3.5-flash-lite",transport:"native",version:"fixture"};
const row=(id:string,outcome:Result["outcome"]):Result=>({id,outcome,ms:10,stages:[]});
const prior={...identity,unchanged:true,mode:"release",stop:"quota",totalAttempts:90,
  checks:Array.from({length:51},(_,i)=>row("case"+i,i<18?"pass":"blocked"))};
const key="fake-release-key";

test("release resume binds a stopped run to the same model, day, transport, code and remaining budget",()=>{
  const report=JSON.stringify(prior);
  const signature=seal(report,key);
  assert.equal(resume(report,signature,identity,key,200).totalAttempts,90);
  for(const patch of [{version:"other"},{transport:"compat"},{model:"another"},{day:"2026-12-29"}])
    assert.throws(()=>resume(report,signature,{...identity,...patch},key,200));
  assert.throws(()=>resume(report+" ",signature,identity,key,200));
  assert.throws(()=>resume(report,signature,identity,"another",200));
  for(const patch of [{unchanged:false},{totalAttempts:200},{totalAttempts:-1},{stop:"billing"},{stop:""},{mode:"planner"},
    {checks:prior.checks.slice(1)},{checks:prior.checks.map(()=>prior.checks[0])}]){
    const bad=JSON.stringify({...prior,...patch});
    assert.throws(()=>resume(bad,seal(bad,key),identity,key,200));
  }
});

test("resume restores whole chains, preserves scored failures and replays partial memory with its context",async()=>{
  const cases=[
    ["What changed for River?",3,"pass","restore"],
    ["What was my last question?",1,"pass","restore"],
    ["Continue on that order.",1,"pass","restore"],
    ["List the last three suppliers.",2,"pass","call"],
    ["What did the second one promise?",1,"quota","call"],
    ["Who spoke first?",1,"mismatch","restore"],
    ["列出所有客户，一行一个",1,"blocked","blocked"]
  ] as const;
  const rows:Result[]=[];
  let calls=0;
  const next=sequence(rows,cases.map(([id,,outcome])=>row(id,outcome)),()=>calls===2,async()=>{calls++});
  const dataset=[];
  for(const [id,size,outcome,expected] of cases){
    const previous=await next(id,size);
    const actual=previous?.restored?"restore":previous?"blocked":"call";
    if(!previous) rows.push(row(id,"pass"));
    else if(previous.restored) assert.equal(previous.outcome,outcome);
    dataset.push({id,expected,actual});
    assert.equal(actual,expected);
  }
  assert.equal(calls,2);
  assert.equal(rows.length,cases.length);
  await assert.rejects(next("extra"));
  mkdirSync("data/qa",{recursive:true});
  writeFileSync("data/qa/customer-qa.release-resume.json",JSON.stringify(dataset,null,2));
});

test("CI release tests always require a fresh provider run",()=>{
  const run=spawnSync(process.execPath,["scripts/online/run.ts","release","--resume"],{encoding:"utf8",
    env:{GITHUB_ACTIONS:"true",YUNI_GEMINI_KEY:"fixture",YUNI_TEST_DATABASE_URL:"postgresql://127.0.0.1:1/postgres"}});
  assert.notEqual(run.status,0);
  assert.match(run.stderr,/CI requires a fresh release evaluation/);
});

test("a release spanning different code or Hong Kong dates cannot certify either version",()=>{
  assert.equal(stableRun(identity,{...identity}),true);
  assert.equal(stableRun(identity,{...identity,version:"edited"}),false);
  assert.equal(stableRun(identity,{...identity,day:"2026-12-29"}),false);
});
