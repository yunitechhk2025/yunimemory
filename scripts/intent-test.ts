import {languageRequest,ruleLanguage,savedLanguage} from "./reference/language.ts";
import {businessNote} from "./reference/conversation/system-knowledge.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {customerQuestion, customerRequest, privateRequest} from "./reference/conversation/requirements.ts";
import {feedback} from "./reference/feedback-styles.ts";

test("channel explanations and corrections never become customer names or history",()=>{
  for (const text of [
    "你唔知number A係邊個？\nnumber A就係，呃，綁定咗一個WhatsApp Business，用嚟傾生意。\n我哋將對話上傳到雲端，跟住由你搵資料覆我。",
    "Number A 是我們的 WhatsApp Business 客服號碼。", "号码 A 是谁？", "Number A 係咩？",
    "What is Number A?", "Who is Number A?", "I mean Number A", "What is Number B?",
    "Number A is our WhatsApp Business account.", "What is the difference between Number A and Number B?",
    "Number A 係我哋公司嘅 WhatsApp", "How does Number A work?", "Number A is not a customer.",
    "你知道 Number A 是什么吗？", "What is the status of Number A?"
  ]) {
    assert.equal(customerQuestion(text),undefined,text);
    assert.equal(customerRequest(text),undefined,text);
    assert.equal(privateRequest(text),true,text);
  }
  assert.equal(customerRequest("What did Morgan say on Number A?")?.kind,"messages");
  assert.equal(customerRequest("幫我睇下 Number A 最近有咩客戶對話")?.kind,"recent");
  assert.equal(customerQuestion("Number A: Morgan's budget")?.target,"Morgan");
  assert.equal(customerQuestion("I mean Morgan Chan")?.target,"Morgan Chan");
  assert.equal(customerRequest("Number A")?.kind,"source");
});

test("explicit Chinese script preferences are distinct from temporary requests and quotes",()=>{
  for(const text of ["以后用简体中文回答","以後用簡體中文回覆我","Always reply in Simplified Chinese"]) {
    assert.equal(feedback(text)?.style,"simplified",text);
  }
  assert.equal(feedback("以后用繁体中文回答")?.style,"traditional");
  for (const text of ["今次用英文回答", "她说以后用简体中文回答","Can you reply in Simplified Chinese?"]) assert.equal(feedback(text),undefined);
});


test("a clear language correction is different from retargeting or teaching a fact",()=>{
  for (const message of ["我係講廣東話","I meant English","今次用英文回答"]) {
    assert.equal(customerQuestion(message),undefined);
    assert.equal(languageRequest(message)?.save,false);
  }
  assert.equal(customerQuestion("我係講 Rex")?.target,"Rex");
  assert.equal(customerQuestion("I meant Alex")?.target,"Alex");
  assert.equal(customerRequest("幫我睇下 Number A 最近有咩客")?.kind,"recent");
  assert.equal(businessNote("我哋公司主要做升學"),undefined);
  assert.equal(businessNote("記住，我哋公司主要做升學"),"我哋公司主要做升學");
  assert.equal(businessNote("They said remember our company offers advice"),undefined);
  assert.equal(privateRequest("记住，我们公司主要做咨询",false),true);
  assert.equal(languageRequest("我哋公司主要做升學"),undefined);
  assert.equal(languageRequest("以后用简体中文回答并发邮件"),undefined);
  assert.equal(ruleLanguage("Always reply in Simplified Chinese unless I states otherwise"),"simplified");
  const correction="无论我用什么语言写或讲，都用简体中文回复，除非我明说例外，且该例外只限当次对话，下次对话自动恢复用简体中文。";
  assert.equal(languageRequest(correction)?.save,true);
  assert.equal(ruleLanguage(correction),"simplified");
  assert.equal(ruleLanguage(correction.replace("恢复用简体中文","恢复用英文")),undefined);
  assert.equal(savedLanguage(["用简体中文回复"],{language:{active:"english"}},true),"simplified");
  assert.equal(savedLanguage([],{language:{active:"english"}},true),undefined);
  assert.equal(savedLanguage([],{language:{pending:"english"}}),undefined);
});
