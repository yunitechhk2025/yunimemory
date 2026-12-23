import {overviewCases} from "./customer-scenarios.ts";
import { statusHistory,statusFallback } from "../src/customer/history.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { customerQuestion, customerRequest, privateRequest } from "./reference/conversation/requirements.ts";

test("customer questions and Number A source fragments stay out of model history and rules", () => {
  for (const question of [
    "可以知道我最近联系的客户的信息吗", "最近聯絡嘅客戶", "最近有哪些客户联系了我？",
    "Which customers did I contact recently?", "Show me my recent customers",
    "number a 信息", "Number A", "morgan发了什么消息给我", "Morgan 發咗咩訊息俾我？",
    "What did Morgan Lee send me?", "show me recent messages from Morgan",
    "Number A：Morgan最近給我發了什麼消息？", "Number A 信息\nMorgan发了什么消息给我",
    "What did Morgan say on WhatsApp?", "Morgan 的聊天记录", "幫我總結下 Morgan 嘅要求呀。",
  ]) assert.equal(privateRequest(question), true, question);
});

test("unrelated work and explicit email or Drive requests stay on their own routes", () => {
  for (const question of [
    "你可唔可以睇到 Number A 嘅客戶資料？", "How many days are in May?", "What is my next appointment today?", "Search Gmail for messages from Morgan", "Morgan给我发了什么邮件", "What did Morgan send me on Gmail?",
    "最近的客户文件在 Google Drive 吗", "Can you read Number A chats?", "你可以读取 Number A 的客户数据吗？",
    "Has customer support replied to me recently?", "帮我给Morgan发消息", "What did I say?",
  ]) assert.equal(privateRequest(question), false, question);
});

test("select the whole subject and reject conflicting identifiers", () => {
  assert.equal(customerQuestion("How many days are in May?"),undefined);
  assert.equal(customerQuestion("What is customer May Chan’s budget?")?.target,"May Chan");
  assert.equal(customerQuestion("What did Alex Wong agree to?")?.target,"Alex Wong");
  assert.equal(customerQuestion("王明珠預算幾多？")?.target,"王明珠");
  assert.equal(customerQuestion("What did Alex Chan agree to with +85211112222?")?.target,undefined);
  assert.equal(customerQuestion("What is customer UnknownCanary’s budget?")?.target,"UnknownCanary");
  assert.ok(privateRequest("What is customer UnknownCanary’s budget?"));
  assert.deepEqual(customerRequest("最近有哪些客户联系了我？"),{kind:"recent",chinese:true,direction:"inbound"});
  assert.deepEqual(customerRequest("可以知道我最近联系的客户的信息吗"),{kind:"recent",chinese:true,direction:"outbound"});
});

test("status questions select one customer and stay private",()=>{
  for (const input of ["Morgan status","“Morgan” status","What's Morgan’s current status?",
    "status of Morgan","Give me an update on Morgan","What is the status of Morgan?", "How is Morgan doing?", "Any updates on Morgan?",
    "Morgan 最新狀態", "Morgan的进展怎么样？","Morgan 最近點呀？","幫我睇下 Morgan 跟進情況"]) {
    const q=customerQuestion(input);
    assert.ok(q && "status" in q && q.status,input);
    assert.equal(q.target,"Morgan",input);
    assert.equal(privateRequest(input),true);
  }
  for (const input of ["Ordinary conversation after case status","What is my order status?", "Google Drive status","Update my calendar", "send Morgan a status update","What is the payment status?"]) {
    assert.equal(customerQuestion(input),undefined,input);
  }
});


test("status prioritizes the most recent readable exchange over older sales keywords and media placeholders",()=>{
  const rows=[
    {id:"5",time:"2026-12-20 13:00",speaker:"Customer",text:"[LOGIN DETAILS HIDDEN]",topic:0},
    {id:"2",time:"2026-10-07 11:00",speaker:"Customer",text:"Old budget",topic:2},
    {id:"3",time:"2026-12-20 10:10",speaker:"Staff",text:"We will update the quote",topic:1},
    {id:"4",time:"2026-12-20 10:30",speaker:"Customer",text:"Revised scope",topic:0},
    {id:"6",time:"2026-12-20 14:00",speaker:"Customer",text:"[image · no readable content]",topic:6},
  ];
  assert.deepEqual(statusHistory(rows).map(r=>r.id),["4","3","2"]);
  const summary=statusFallback("[2026-12-20 10:30 · Customer · Recent activity] Revised scope\n[Text shortened]\n[2026-12-20 10:10 · Staff · Recent activity] Update", {facts:[],coverage:"WhatsApp"},false);
  assert.match(summary,/Revised scope/);
  assert.doesNotMatch(summary,/Text shortened/);
});

test("customer overviews and name corrections preserve the complete name and source",()=>{
  for (const [input,name] of [
    ["what is info about morgan","morgan"],["I mean morgan chan","morgan chan"],
    ["What information do we have about Morgan Chan?","Morgan Chan"],
    ["Do you have any info on Morgan?","Morgan"],["Who is Morgan Chan?","Morgan Chan"],
    ["Can you give me the details on Morgan?","Morgan"],["Morgan's profile","Morgan"],
    ["What do you know about Morgan?","Morgan"],["Tell me about Morgan Chan","Morgan Chan"],
    ["WhatsApp: info for Morgan","Morgan"],["Morgan info","Morgan"],
    ["我指的是 Morgan Chan","Morgan Chan"],["關於 Morgan 的資料","Morgan"],["Morgan 的信息","Morgan"],
  ]) {
    const q=customerQuestion(input);
    assert.equal(q?.target,name,input);
    assert.equal(q?.overview,true,input);
    assert.equal(q?.whatsAppOnly,true,input);
    assert.ok(privateRequest(input),input);
  }
  for (const input of ["I mean the other one","I mean tomorrow","What is my profile?",
    "I mean Google Drive","What is info about Morgan in Gmail?", "Draft a profile for Morgan",
    "Tell me about Morgan's budget","What did Morgan send me?"]) {
    assert.ok(!customerQuestion(input)?.overview,input);
  }
});


test("a named customer gets the same WhatsApp overview as a full-name correction",()=>{
  const failures:string[]=[];
  for(const name of ["morgan","Morgan Chan","Jean-Luc Roy","Nora O’Neil","林小明"]) {
    for(const input of overviewCases(name)) {
      const q=customerQuestion(input);
      if(customerRequest(input) || q?.target!==name || !q.overview || q.status || !q.whatsAppOnly || !privateRequest(input)) {
        failures.push(input);
      }
    }
  }
  assert.equal(failures.length,0,JSON.stringify(failures.slice(0,6)));
});

test("customer labels preserve the requested action and source",()=>{
  for(const label of ["my customer","our client","the customer","我的客户","我嘅客戶","我個客"]) {
    const person=label+" Morgan Chan";
    for(const input of [person+" status",person+" 最新進展",`Any updates on ${person}?`]) {
      const q=customerQuestion(input);
      assert.equal(q?.target,"Morgan Chan",input);
      assert.ok(q.status && !q.overview && !q.whatsAppOnly,input);
      assert.equal(customerQuestion("WhatsApp: "+input)?.whatsAppOnly,true,input);
    }
    for(const input of [person+"的预算是多少？",`What is ${person}’s budget?`]) {
      const q=customerQuestion(input);
      assert.equal(q?.target,"Morgan Chan",input);
      assert.ok(!q.overview && !q.status,input);
    }
    for(const [input,kind] of [
      [`What did ${person} say?`,"messages"],[`${person}講咗咩？`,"messages"],
      [`Chat with ${person}`,"chat"],[`Summarize ${person}'s needs`,"requirements"],
      [`幫我總結下${person}嘅要求`,"requirements"]]) {
      const q=customerRequest(input);
      assert.ok(q && "target" in q && q.kind===kind && q.target==="Morgan Chan",input);
    }
  }
});

test("unrelated commands and incomplete or conflicting names cannot select a customer",()=>{
  for(const input of ["my customer","our client","my customer and","my customer Morgan and Alex",
    "my customer Morgan +85212345678","我的客户","我個客","my customer support team",
    "my customer service","my customer profile","our client list","my client meetings",
    "Draft an email to my customer Morgan","Search Drive for my customer Morgan",
    "What about lunch?","What is Number A?","I meant English","my customer Number A","our client Number B"]) {
    assert.equal(customerQuestion(input)?.target,undefined,input);
    assert.equal(customerRequest(input),undefined,input);
  }
  assert.equal(customerQuestion("my client +85212345678")?.target,"+85212345678");
  assert.equal(customerQuestion("my customer Morgan Chan")?.target,"Morgan Chan");
  assert.equal(customerRequest("Show me my recent customers")?.kind,"recent");
});
