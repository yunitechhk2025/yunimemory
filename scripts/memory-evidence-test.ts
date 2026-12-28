import test from "node:test";
import assert from "node:assert/strict";
import {memorySuite,verifyMemory} from "./business/memory.ts";
import {msg} from "./business/evidence.ts";

test("a complete memory check cannot pass with a swapped author, role assumption, inflated coverage or a missing correction",()=>{
  const hkt="2026-06-09 09:10";
  const old={hkt,body:"Draft",speaker:"outbound"},current={hkt,body:"Cancelled",speaker:"inbound"};
  const log=[msg(hkt+":01","Draft",true),msg(hkt+":02","Cancelled")];
  const facts={inbound:"contact",outbound:"team",coverage:{complete:true,reviewed:2,total:2},messages:[current,old]};
  const check=(f:typeof facts)=>verifyMemory(f,[log],[{index:0,row:current}],false);
  check(facts);
  for(const change of [{inbound:"customer"},{messages:[old,current]},{messages:[current,current]},
    {messages:[{...current,speaker:"outbound"},old]},{messages:[old],coverage:{complete:false,reviewed:1,total:2}},
    {messages:[current],coverage:{complete:true,reviewed:1,total:2}}]) assert.throws(()=>check({...facts,...change}));
});

test("memory fixtures keep answer keys out of replay inputs",()=>{
  for(const mode of ["memory","memory-chat","memory-analysis"]){
    const suite=memorySuite(mode);
    assert.equal(suite.tasks.length,21);
    assert.equal(suite.archive.length,25);
    assert.equal(suite.tasks.flat().length,48);
    assert.doesNotMatch(JSON.stringify(suite),/"(?:answer|need|role|log)":/u);
  }
});

test("an earlier topic requires an answered archive turn for the same contact",async t=>{
  process.env.DATABASE_URL="postgresql://127.0.0.1:1/test";
  const {pool}=await import("../src/db.ts");
  const {loadThread}=await import("../src/intelligence/turn-memory.ts");
  const {activeBackground}=await import("../src/conversation/follow-up.ts");
  const focus={phone:"12025550100",label:""};
  const owner={conversationId:"7",waId:"12025550122",afterId:"24",triggerMessageId:"26",id:"30",
    epoch:"2026-03-11",grant:"fixture",mutable:true,preceding:"reply",quote:null};
  const follow={trigger_message_id:"24",source:"archive-api",status:"replied",late:false,
    question:"What was it?",expires_at:new Date(Date.now()+60000),subject:{focus,rootId:"20",origin:"24"},
    conversation:owner.conversationId,sender:owner.waId,grant:owner.grant,reply:owner.preceding};
  const root={...follow,trigger_message_id:"20",question:"Initial terms",subject:{focus,rootId:"20",origin:"20"}};
  let change:object={};
  t.mock.method(pool,"query",async()=>({rows:[follow,{...root,...change}]}));
  const read=async()=>activeBackground((await loadThread(owner)).tasks[0],Date.now())?.request;
  assert.equal(await read(),"Initial terms");
  for(change of [{late:true},{status:"failed"},{source:"boss-api"},{expires_at:new Date(0)},
    {subject:{rootId:"20",focus:{...focus,phone:"12025550123"}}},{subject:{rootId:"18",focus}}])
    assert.equal(await read(),undefined);
});
