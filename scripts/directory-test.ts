import assert from "node:assert/strict";
import test from "node:test";
process.env.DATABASE_URL="postgresql://127.0.0.1:1/test";
const {directoryDecision,directoryEnabled,volumeTable}=await import("../src/intelligence/directory.ts");
import {bindSources,sourceLead} from "../src/intelligence/sources.ts";
import type {Evidence} from "../src/intelligence/evidence.ts";

test("directory opt-in never grants access by default",()=>{
  const original=process.env;
  try{
    process.env={};
    assert.equal(directoryEnabled(),false);
    assert.equal(directoryEnabled("1"),false);
    process.env.YUNI_V2_BOSSES="1, 2";
    assert.equal(directoryEnabled("2"),true);
    assert.equal(directoryEnabled("12"),false);
    assert.equal(directoryEnabled(),false);
    process.env.YUNI_V2_PREVIEW="1";
    assert.equal(directoryEnabled(),true);
    assert.equal(directoryEnabled("12"),false);
  }finally{process.env=original}
});

test("all-user rollout covers future owners and preview without relaxing identifier checks",()=>{
  const original=process.env;
  try{
    process.env={YUNI_V2_ALL:"true"};
    assert.equal(directoryEnabled("1"),false);
    process.env.YUNI_V2_ALL="1";
    assert.equal(directoryEnabled(),true);
    for(const sender of ["85290007111","85290007222","85290007333"]) assert.equal(directoryEnabled(sender),true);
    for(const sender of [""," ", "*","abc"]) assert.equal(directoryEnabled(sender),false);
    process.env.YUNI_V2_ALL="0";
    assert.equal(directoryEnabled(),false);
    assert.equal(directoryEnabled("85290007333"),false);
  }finally{process.env=original}
});

test("typed reads require grounded terms, caller rules and explicit sizes",()=>{
  const decision={tool:"list",language:"cantonese",filter:"all",size:"all",period:2,
    selection:{term:"BNI",absent:false,source:"saved"}};
  const parse=(changes:object)=>directoryDecision({...decision,...changes},"BNI","2026-12-28",[]);
  const result=parse({});
  assert.ok(result && "goal" in result);
  assert.deepEqual(result.goal.period,{start:"2026-12-27",end:"2026-12-28"});
  for(const changes of [{selection:{...decision.selection,term:"other"}},{size:3,sizeQuote:"3"},
    {numberRule:"1"},{period:0},{subjects:["1"]},{write:true},{tool:"send"}]) assert.equal(parse(changes),undefined);
});

test("an evidence reference stays bound to contact, speaker and message after reordering",()=>{
  const a={ref:"{C1}",messages:[{source:"M1",speaker:"inbound",body:"BNI"}]};
  const b={ref:"{C2}",messages:[{source:"M2",speaker:"outbound",body:"BNI"}]};
  for(const people of [[a,b],[b,a]]){
    assert.equal(bindSources("{C1}[M1] {C2}[M2]",people),"{C1} {C2}");
    for(const answer of ["{C1}[M2]","{C2}[M1]","{C1}[M3]","{C3}[M1]","{C1}","[M1]"]) assert.equal(bindSources(answer,people),undefined);
    assert.equal(sourceLead({ref:"{C1}",source:"M1",term:"BNI"},people),"BNI");
    assert.equal(sourceLead({ref:"{C1}",source:"M2",term:"BNI"},people),undefined);
    assert.equal(sourceLead({ref:"{C1}",source:"M1",term:"other"},people),undefined);
  }
});

test("computed rows preserve equal positions and reject reordered references",()=>{
  const people=[{ref:"{C1}",messages:2},{ref:"{C2}",messages:2},{ref:"{C3}",messages:1}];
  const e:Evidence={facts:{report:"volume",people,tiedAtTop:2},candidates:["1","2","3"],
    scope:{kind:"activity",report:"volume",language:"cantonese",period:{start:"2026-12-28",end:"2026-12-28"},chinese:true,filter:"all",count:false},
    names:new Map([["{C1}","F01"],["{C2}","F02"],["{C3}","F03"]]),authorize:async()=>true,required:[]};
  assert.deepEqual(volumeTable(e,"cantonese")?.split("\n").slice(1),["1. F01 · 2 則","1. F02 · 2 則","3. F03 · 1 則"]);
  assert.deepEqual(e.positions,["1","2","3"]);
  people.reverse();
  assert.equal(volumeTable(e,"cantonese"),undefined);
});

test("spoken character counts disambiguate a saved acronym without changing other filters",()=>{
  const parse=(input:string,source:string,absent=false)=>{
    const choice=directoryDecision({tool:"list",language:"cantonese",filter:"all",size:"all",period:2,
      selection:{term:"BNI E",source,absent}},input,"2026-12-28",[]);
    assert.ok(choice && "goal" in choice);
    return choice.goal.selection;
  };
  assert.deepEqual(parse("BNI E三個字","saved",true),{term:"BNI",source:"saved",absent:true});
  assert.equal(parse("BNI E三個字","chat")?.term,"BNI E");
  assert.equal(parse("BNI E四個字","saved")?.term,"BNI E");
  assert.equal(parse("BNI E","saved")?.term,"BNI E");
  assert.equal(parse("「BNI E三個字」","saved")?.term,"BNI E");
  assert.equal(parse("BNI E三個字，BNI E","saved")?.term,"BNI E");
});
