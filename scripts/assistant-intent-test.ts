import test from "node:test";
import assert from "node:assert/strict";
import {customerQuestion,customerRequest} from "./reference/conversation/requirements.ts";

test("spoken questions about personal settings and prior replies have no customer target",()=>{
  for(const text of ["看看现在有什么规则，都记下什么了？","看看现在有什么规则什么了？","未确认说什么你未确认？","你为什么说未确认是哪一位客户？","查看有什么信息？","而家有咩規則？"]){
    assert.equal(customerQuestion(text),undefined,text);
    assert.equal(customerRequest(text),undefined,text);
  }
  assert.equal(customerQuestion("小林确认了什么？")?.target,"小林");
  assert.equal(customerQuestion("小林有什么要求？")?.target,"小林");
  assert.equal(customerRequest("小林说了什么？")?.kind,"messages");
});

test("unanswered messages keep the speaker and the direction",()=>{
  for(const text of ["谁的消息我还没回过？","我没回过谁信息","我还没有回复哪些客户的消息","邊個嘅訊息我仲未覆？"]){
    const request=customerRequest(text);
    assert.ok(request?.kind==="activity" && request.filter==="waiting",text);
  }
  for(const text of ["谁还没回我消息？","哪些客户没有回复我们？","记住每天早上发给我没回过谁信息","我还没回小林的消息"]){
    assert.notEqual(customerRequest(text)?.kind,"activity",text);
  }
});

import {assistantIntent,falseDenial} from "./reference/conversation/assistant-intent.ts";
import {insightRequest} from "./reference/conversation/metric.ts";
test("an ambiguous write is not an ambiguous customer, and the source and speaker stay fixed",()=>{
  assert.equal(assistantIntent("你剛才說未能確認上一步操作是什麼意思？"),"uncertain");
  assert.equal(assistantIntent("你为什么说未确认是哪一位客户？"),"explain");
  assert.equal(assistantIntent("现在有什么规则？"),"rules");
  assert.equal(assistantIntent("小林说过什么规则？"),undefined);
  assert.ok(falseDenial("I can’t access WhatsApp. Please send me an export."));
  assert.ok(falseDenial("我这边只能看谷歌，看不了 WhatsApp 或客户库。"));
  assert.ok(!falseDenial("我不能发送 WhatsApp 消息。"));
  for(const q of ["客户小林有流失风险吗","Who was most active on Slack this week?","Which customers sent me the most messages today?","谁给我付了最多的款？","客户小林的最新情况"]) assert.equal(insightRequest(q),undefined,q);
});

test("speech variations distinguish rules, corrections, named requests and general planning",()=>{
  for(const text of ["我頭先同你講過咩規則？","你之前保存了哪些規則？","你記得我有幾多條規則嗎","你能列出我之前保存的WhatsApp规则吗？"]) assert.equal(assistantIntent(text),"rules",text);
  assert.equal(assistantIntent("Why can’t you access WhatsApp?"),"access");
  assert.equal(assistantIntent("你能看下Taylor的WhatsApp消息吗？"),undefined);
  assert.equal(assistantIntent("太笨了，听不明白我说话吗？"),"retry");
  assert.equal(assistantIntent("Try again for yesterday"),undefined);
  assert.equal(assistantIntent("重新查一下昨天的订单"),undefined);
  assert.equal(insightRequest("Who is most important to this project?"),undefined);
});
