import assert from "node:assert/strict";
import test from "node:test";
import {plainWhatsApp} from "../src/plain-whatsapp.ts";
import {customerQuestion, customerRequest, privateRequest} from "./reference/conversation/requirements.ts";

import {followUp, previousFocus, rememberDelivered, startFocus, takeFocus} from "./reference/conversation/follow-up.ts";
import {readOnlyTools} from "../src/tool-turn.ts";
import {reviewOnly} from "./reference/executive.ts";

test("business replies hide internal line names without rewriting order numbers or links",()=>{
  for (const text of ["Number A and Number B", "NUMBER-A and number_b", "**Number A**", "在Number A查閱，B號碼", "号码 A 和號碼B"]) {
    assert.doesNotMatch(plainWhatsApp(text), /number[ _-]*[ab]|[AB]號碼|[号號][码碼]\s*[AB]/iu);
  }
  const literal="Order number AB123, account number B123. https://example.com/Number-A#report";
  assert.equal(plainWhatsApp(literal),literal);
});

test("person updates and executive work take different routes",()=>{
  for (const q of ["How is Morgan?", "How’s Morgan?", "How is Morgan recently?", "Any updates from Morgan?"]) {
    const result=customerQuestion(q);
    assert.equal(result?.target,"Morgan",q);
    assert.equal(result?.status,true,q);
  }
  for (const q of ["How is my day looking?", "Who is attending tomorrow's meeting?", "What should I focus on today?",
    "Did I promise anyone anything last week?", "Prepare me for tomorrow’s customer meeting.", "What have I forgotten?",
    "Summarize this proposal", "How is inflation calculated?", "How is the weather?", "Who is on my calendar?", "帮我准备明天的客户会议", "今天有咩要做？"]) {
    assert.equal(privateRequest(q),false,q);
  }
  assert.equal(customerRequest("What did Morgan send me yesterday?")?.kind,"messages");
});

test("review turns keep authorized reads, block writes and leave explicit actions alone", async()=>{
  const tools=readOnlyTools({definitions:["calendar_list_events","todo_add"].map(name=>({function:{name}})),async run(name){return name}});
  assert.equal(reviewOnly(["Prepare me for tomorrow's meeting."]),true);
  assert.equal(reviewOnly(["What should I focus on today?", "Add a task"]),false);
  assert.equal(reviewOnly(["Create a meeting at 4pm"]),false);
  assert.equal(tools.definitions.length,1);
  assert.equal(await tools.run("calendar_list_events",{}),"calendar_list_events");
  await assert.rejects(tools.run("todo_add",{}),/read-only/);
});

test("follow-ups stay with one confirmed turn and expire",t=>{
  t.mock.timers.enable({apis:["Date"],now:10});
  const run={waId:"boss",conversationId:"one",afterId:"2"};
  const customer={phone:"12345678",label:"Taylor"};
  rememberDelivered("one","boss","grant","2","sent",customer);
  const read=()=>previousFocus(run,"grant","sent",null);
  assert.deepEqual(read(),customer);
  for(const other of [{waId:"other"},{conversationId:"two"},{afterId:"1"}]) {
    assert.equal(previousFocus({...run,...other},"grant","sent",null),undefined);
  }
  assert.equal(previousFocus(run,"grant","sent","old-reply"),undefined);
  assert.equal(previousFocus(run,"grant","brief",null),undefined);
  assert.equal(previousFocus(run,"replacement","sent",null),undefined);
  const token=startFocus(customer);
  t.mock.timers.tick(900001);
  assert.equal(takeFocus(token),undefined);
  assert.equal(read(),undefined);
});

test("pronouns are references, never a second name or a request to send",()=>{
  for (const text of ["What did he send me yesterday?", "messages from them", "佢上次講咩？", "他发了什么消息给我"]) assert.equal(followUp(text),"messages",text);
  for (const text of ["What's her budget?", "她的預算呢？","What did we promise them?"]) assert.equal(followUp(text),"question",text);
  assert.equal(followUp("請幫我覆佢"),"draft");
  for (const text of ["Send him an email", "What did Taylor send me?", "Draft a reply and send it", "What did she send me about Jordan?"]) assert.equal(followUp(text),undefined,text);
});
