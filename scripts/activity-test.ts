import test from "node:test";
import assert from "node:assert/strict";
import {customerRequest,privateRequest} from "./reference/conversation/requirements.ts";
import {activityScenarios} from "./activity-scenarios.ts";

test("counts, typo and spoken activity questions use the private archive",()=>{
  for(const text of ["how many custom do i have","How many customers do we have?","How many clients do I have on WhatsApp?",
      "我有幾多個客？","一共有多少客户？","我今天 WhatsApp 跟谁沟通？","我今日WhatsApp同邊個傾過？",
      "今天我主动联系了谁？","今日邊個 WhatsApp 我？","今个月有几个新客户？","Which customers haven't received a reply?"]) {
    assert.equal(customerRequest(text)?.kind,"activity",text);
    assert.ok(privateRequest(text),text);
  }
});

test("generated activity requests distinguish speaker, period and filter",()=>{
  const seen=new Set<string>();
  for(const {text,filter} of activityScenarios()){
    const req=customerRequest(text);
    assert.ok(req?.kind==="activity" && req.filter===filter,text);
    assert.ok(!seen.has(text),text);
    seen.add(text);
  }
  assert.ok(seen.size>=2000);
});

test("activity questions cannot swallow other sources, names or instructions",()=>{
  for(const text of ["how many custom orders do I have","How many customers in Google Drive?",
    "Who did I meet today?","Who called me today?","Who did I email today?","What did Alex say today?",
    "Who messaged me on Slack today?", "Text all customers today","我今天和谁开会？","我今天和小明沟通了什么？",
    "昨天我跟谁聊过微信？","昨天我通过 WhatsApp Business 跟小明聊过什么？",
    "我跟哪些客户交流过报价？","昨天通过电话和谁聊过？","昨天我在微信上跟谁聊过？","昨天我跟谁对话过？发给经理",
    "我都跟哪些客户交流过，明天帮我提醒他们","昨天我跟谁聊过，今天呢？","今天有多少订单？","昨天谁给我发邮件？","我有几个客户需要退款？","my customer Alex","今天没有收到客户回复"]) {
    assert.notEqual(customerRequest(text)?.kind,"activity",text);
  }
});

test("period boundaries and alternative wording",()=>{
  for(const text of ["How many active customers in the last 30 days?","Who have I talked to today?",
    "Who sent a message to us yesterday?", "今天谁给我发了消息？","How many customers did we contact today?"]) {
    assert.equal(customerRequest(text)?.kind,"activity",text);
  }
});

test("follow-ups preserve language and clarify equally sized groups",async()=>{
  const {activityFollowUp}=await import("./reference/conversation/activity.ts");
  const req=customerRequest("我今天 WhatsApp 跟谁沟通？");
  assert.ok(req?.kind==="activity");
  const yesterday=activityFollowUp("那昨天呢？",req);
  assert.equal(yesterday?.language,"simplified");
  const prior={...req,total:3,both:2,waiting:2};
  assert.equal(activityFollowUp("哪两个？",prior)?.ambiguous,true);
  assert.equal(activityFollowUp("which two?",prior)?.ambiguous,true);
  assert.equal(activityFollowUp("哪兩個？",{...prior,waiting:1})?.filter,"both");
  assert.equal(activityFollowUp("哪些未回复？",prior)?.filter,"waiting");
  assert.equal(activityFollowUp("What about yesterday?",req)?.language,"english");
});


test("spoken questions select the requested script, date scope and list versus count",()=>{
  for(const [text,lang,count] of [
    ["我都跟哪些客户交流过？","simplified",false],
    ["昨天我跟谁对话过通过 WhatsApp Business？","simplified",false],
    ["昨天有谁跟我聊过天？","simplified",false],
    ["我昨天和哪几个客户有过交流？","simplified",false],
    ["我昨天和几个客户有过交流？","simplified",true],
    ["昨日我跟哪些客戶交流過？","traditional",false],
    ["尋日我喺 WhatsApp Business 同邊啲客傾過偈？","cantonese",false],
    ["who did I chat with yesterday?","english",false],
  ] as const){
    const req=customerRequest(text);
    assert.ok(req?.kind==="activity",text);
    assert.equal(req.language,lang,text);
    assert.equal(req.count,count,text);
    assert.equal(Boolean(req.period),/昨天|昨日|尋日|yesterday/u.test(text),text);
  }
});
