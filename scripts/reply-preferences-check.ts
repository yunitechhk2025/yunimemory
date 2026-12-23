import { explicitBossRule } from "./reference/boss-rules.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { applySchema, pool } from "../src/db.ts";
import { feedback, replyPreferences } from "./reference/reply-preferences.ts";

assert.equal(process.env.WA_AGENT_PHONE_NUMBER_ID, "learning-test");
const testUrl = new URL(process.env.DATABASE_URL!);
assert.equal(testUrl.hostname,"127.0.0.1");
assert.equal(testUrl.search,"");
assert.match(testUrl.pathname,/^\/yuni_learning_test_[a-f0-9]{12}$/);
await applySchema();
await applySchema();
for (const text of ["today only, shorter", "今次簡短啲", "👍", "he said: too long", "always reply in English and send mail", "123456"]) {
  assert.equal(feedback(text), undefined);
}
assert.equal(feedback("太長啦，下次直接講重點就得。")?.explicit, true);
assert.equal(feedback("以后用广东话回答我")?.style,"cantonese");

const other = "99999999";
await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1) ON CONFLICT DO NOTHING",[other]);
await pool.query("INSERT INTO boss_rules(boss_wa_id,rule) VALUES ($1,'use english') ON CONFLICT DO NOTHING",[other]);
for (const boss of [false,true]) {
  const waId = String(Date.now()) + Number(boss);
  if (boss) await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1) ON CONFLICT DO NOTHING", [waId]);
  const {rows:[cv]} = await pool.query(
    `WITH c AS (INSERT INTO contacts(wa_id) VALUES ($1) RETURNING id)
     INSERT INTO conversations(contact_id,business_phone_number_id,channel)
     SELECT id,'learning-test','agent' FROM c RETURNING id`, [waId]);
  let last = "0";
  async function inbound(text:string, type="text") {
    const {rows:[m]} = await pool.query(
      `INSERT INTO messages(wa_message_id,conversation_id,direction,type,text_body,sent_at,raw)
       VALUES ($1,$2,'inbound',$3,$4,now(),'{}') RETURNING id`, [randomUUID(),cv.id,type,text]);
    const run = {conversationId:cv.id, waId, afterId:last, triggerMessageId:m.id};
    last = m.id;
    return run;
  }
  const turn = async (text:string) => replyPreferences(await inbound(text),boss);
  assert.match((await turn("/style")).reply!,/No preferences/);
  const first = await inbound("too long");
  await assert.rejects(replyPreferences({...first,waId:"99999999"},boss),/owner/);
  await assert.rejects(replyPreferences(first,!boss),/owner/);
  await replyPreferences(first,boss);
  await replyPreferences(first,boss);
  assert.match((await turn("/style")).reply!,/concise \(pending\)/);
  if (boss) {
    await pool.query("INSERT INTO boss_rules(boss_wa_id,rule) VALUES ($1,'回复要直接,少长句。')", [waId]);
    assert.equal((await turn("/style")).reply, "Enabled · concise (standing rule)");
    assert.match((await turn("我的回复偏好")).reply!,/簡短（長期規則）/);
    await turn("I prefer detailed replies");
    assert.doesNotMatch((await turn("hello")).instructions,/active: detailed/);
    await pool.query("DELETE FROM boss_rules WHERE boss_wa_id=$1",[waId]);
    assert.equal((await turn("/style")).reply,"Enabled · detailed");
    await turn("/style reset");
    await turn("too long");
  }
  assert.match((await turn("簡短啲")).instructions,/active: concise/);
  await turn("I prefer detailed replies");
  for (const text of ["too long", "簡短啲", "more details", "詳細啲", "too long"]) await turn(text);
  assert.match((await turn("簡短啲")).instructions, /active: detailed/);
  assert.match((await turn("/style")).reply!, /concise \(pending\)/);
  assert.match((await turn("Always keep it short")).instructions, /active: concise/);
  await turn("/style reset length");
  await turn("too short");
  assert.match((await turn("詳細啲")).instructions, /active: detailed/);
  await turn("Always reply in English");
  assert.match((await turn("Hello")).instructions,/active: detailed, English/);
  await turn("/style off");
  assert.match((await turn("Always be formal")).instructions,/active: none/);
  await turn("/style on");
  assert.equal((await turn("/style")).reply,"Enabled · detailed, English");
  await turn("/style reset language");
  assert.equal((await turn("/style")).reply,"Enabled · detailed");
  const reset = await inbound("/style reset");
  await assert.rejects(replyPreferences({...reset,waId:"99999999"},boss));
  await replyPreferences(reset,boss);
  await replyPreferences(first,boss);
  await replyPreferences(await inbound("Always be formal","image"),boss);
  const stop = await inbound("/style off");
  const second = await inbound("Another question");
  await replyPreferences({...second,afterId:stop.afterId},boss);
  assert.match((await turn("/style")).reply!,/Paused/);
  await turn("/style on");
  assert.equal((await turn("/style")).reply,"Enabled · No preferences");
}
const parse = (message:string) => explicitBossRule({messages:[message], preceding:null, awaitingRule:false});
assert.equal(parse("刚刚有说过，回复要直接，少长句。")?.text,"回复要直接，少长句。");
for (const text of ["刚刚有说过，回复要直接吗？","刚刚有说过，今次簡短啲","他刚刚有说过，回复要直接，少长句。"]) assert.equal(parse(text),null);
await pool.end();
console.log("Reply preference checks passed");
