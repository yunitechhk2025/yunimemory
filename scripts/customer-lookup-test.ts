import assert from "node:assert/strict";
import test from "node:test";
import { customerQuestion, customerRequest, privateRequest } from "../src/conversation/requirements.ts";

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
