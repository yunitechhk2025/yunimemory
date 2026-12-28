import test from "node:test";
import assert from "node:assert/strict";
process.env.DATABASE_URL="postgresql://127.0.0.1:1/test";
const {decode,countMatches}=await import("../src/intelligence/model.ts");

test("source choices narrow the authorized contact lookup, survive date changes and cannot authorize another action",()=>{
  const ask=(fields:object)=>decode({action:"contact",topic:"status",target:"Rin",language:"english",sources:["Calendar"],...fields},
    "Rin status via WhatsApp and Calendar alone","2026-12-28");
  assert.deepEqual(ask({})?.sources,["Calendar"]);
  assert.deepEqual(ask({topic:"documents",sources:["Drive"]})?.sources,["Drive"]);
  for(const bad of [{sources:[]},{sources:["Calendar","Calendar"]},{sources:["External"]},{topic:"documents"},{action:"workspace"},
    {action:"customers"},{write:true},{whatsappOnly:true},{sources:"Gmail"}]) assert.equal(ask(bad),undefined);
  const focus={phone:"12025550101",label:"Rin",requested:"status" as const,sources:["Calendar" as const]};
  const follow=decode({action:"contact",periodOnly:true,period:"yesterday",language:"english"},"yesterday?","2026-12-28",focus);
  assert.equal(follow?.periodOnly,true);
  assert.deepEqual(follow?.sources,["Calendar"]);
});

test("verifier cannot rubber stamp swapped contact and message counts in a rendered answer",()=>{
  const facts={totalContacts:1,matchingMessages:2,messagesInSelectedChats:8};
  const reported=[{unit:"totalContacts",value:1},{unit:"matchingMessages",value:2}];
  const review={reported,requestedUnits:reported.map(r=>r.unit)};
  for(const sentence of ["2 contacts and 1 matching message","2 位联系人，1 条匹配消息","2位聯絡人共1則訊息"])
    assert.equal(countMatches(review,facts,sentence),false,sentence);
  for(const sentence of ["1 contact and 2 matching messages","1 位联系人，2 条匹配消息","1位聯絡人共2則訊息"])
    assert.ok(countMatches(review,facts,sentence),sentence);
});
