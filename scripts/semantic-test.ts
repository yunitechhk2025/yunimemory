import test from "node:test";
import assert from "node:assert/strict";
process.env.DATABASE_URL="postgresql://127.0.0.1:1/test";
const {semanticCandidate,validatePlan}=await import("./reference/conversation/planner.ts");
import {activityRequest} from "./reference/conversation/activity.ts";

test("read-only planning stays separate from other sources, writes and ordinary work",()=>{
  for(const question of ["昨天咱们的生意号上都有哪些人找过来？","最近有什么生意是我应该特别注意的？",
    "Which clients popped into our inbox yesterday?","上周哪些客人只发消息没等到答复？"]) assert.ok(semanticCandidate(question),question);
  for(const question of ["Read my linked chat","Plan my day","What can you do?","Give me a writing exercise","What is WhatsApp?",
    "你可以讀取 WhatsApp 對話嗎？","Find clients in Gmail","Send a message to every customer",
    "提醒我联系客户","记住我的客户","/demo add case","昨天我在微信跟哪些客户聊天？"]) assert.ok(!semanticCandidate(question),question);
});

test("an inferred plan cannot invent names, action, date or source scope",()=>{
  const a={action:"list",filter:"inbound",when:"yesterday"};
  const q="Which clients popped into our inbox yesterday?";
  assert.ok(validatePlan(a,q));
  for(const bad of [null,[],{}, {...a,filter:"everything"},{...a,action:"send"},{...a,when:"today"},
    {...a,when:"all"},{...a,when:"last week"},{...a,source:"drive"},{...a,offset:1},{...a,grant:"other"}]){
    assert.equal(validatePlan(bad,q),undefined);
  }
  const named={action:"question",name:"Alex"};
  assert.ok(validatePlan(named,"What was our client Alex worried about?"));
  for(const text of ["How about Alexa?", "I meant Alex Lee", "Client Drew and Alex", "Any customer?", "Alex and Drew"]){
    assert.equal(validatePlan(named,text),undefined,text);
  }
  assert.equal(validatePlan({...named,name:"+85299999999"},"client +85299999999"),undefined);
  assert.equal(validatePlan({...named,name:"@previous"},"Which client?"),undefined);
  assert.equal(validatePlan(a,"Which customers yesterday and today?"),undefined);
  assert.equal(validatePlan({...a,when:"all"},"Who messaged us last year?"),undefined);
  const active={phone:"fictional",label:"Avery"};
  assert.equal(validatePlan({action:"draft",name:"@previous"},"Draft a message to Alex",active),undefined);
  assert.equal(validatePlan(named,"Which client Alex lee made the request?"),undefined);
  assert.equal(validatePlan({action:"draft",name:"@previous"},"Draft a short reply for him",active)?.customer,active);
  const focus=activityRequest("Who messaged me today?")!;
  assert.equal(validatePlan({...a,when:"previous"},q,focus),undefined);
  assert.equal(validatePlan({...a,when:"previous"},"Among these customers?"),undefined);
  assert.equal(validatePlan({...a,when:"all"},"Among these customers?",focus),undefined);
});

test("a follow-up narrows the verified cohort even when the model proposes a broader filter",async()=>{
  const {activityFollowUp}=await import("./reference/conversation/activity.ts");
  const fresh=activityRequest("Show new customers today")!;
  assert.deepEqual(activityFollowUp("哪些还没回复？",fresh)?.within,["new"]);
  const scoped=validatePlan({action:"list",filter:"waiting",when:"previous"},"Which of these clients are still waiting?",fresh);
  assert.deepEqual(scoped?.activity?.within,["new"]);
  const broad=validatePlan({action:"priority",filter:"all",when:"previous"},"Which of these clients comes first?",fresh);
  assert.deepEqual(broad?.activity?.within,["new"]);
});

test("unverified ranking and output claims are rejected",async()=>{
  const {checkedAnswer}=await import("./reference/conversation/compose.ts");
  const plan={action:"analyze",metric:"volume",when:"all"};
  assert.equal(validatePlan(plan,"Which customers paid the most?"),undefined);
  assert.equal(validatePlan(plan,"Which customers are most active on Slack?"),undefined);
  assert.equal(validatePlan(plan,"Which clients dominated our chats?")?.activity?.metric,"volume");
  const facts={metric:"volume",messagesForFirst:17};
  for(const answer of ["{C1}和你聊了17条，有1个并列。","{C1}有17条消息，已经付款。","{C1}有999条消息","{C1}有17条消息，存在并列。","I can’t access WhatsApp."]) {
    assert.equal(checkedAnswer({answer},"simplified",facts,["Avery"]),undefined,answer);
  }
});
