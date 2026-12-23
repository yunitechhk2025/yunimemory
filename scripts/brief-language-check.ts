import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {applySchema,pool} from "../src/db.ts";
import {sendDueBriefs} from "../src/briefs.ts";
import {conversationLanguage} from "./reference/conversation/reply-language.ts";

const url=new URL(process.env.DATABASE_URL!);
assert.equal(url.hostname,"127.0.0.1");
assert.equal(url.search,"");
assert.match(url.pathname,/^\/yuni_brief_test_[a-f0-9]{12}$/);
const [revoked,en,zh,expired]=["88000101","88000102","88000103","88000104"];
const sent=new Map<string,string>();
let revokedAtRender=false;
globalThis.fetch=async (input,init)=>{
  if(String(input).endsWith("/chat/completions")){
    revokedAtRender=true;
    await pool.query("DELETE FROM boss_numbers WHERE wa_id=$1",[revoked]);
    const {messages}=JSON.parse(String(init?.body));
    const input=JSON.parse(messages[1].content);
    const value=messages[0].content.startsWith("Yuni role brief language") ?
      {language:input[0]?.rule==="Reply in English"?"english":"simplified"}:
      messages[0].content.startsWith("Yuni role verifier")?{valid:true}:{answer:"AI "+input.facts};
    return Response.json({choices:[{message:{content:JSON.stringify(value)},finish_reason:"stop"}]});
  }
  assert.match(String(input),/learning-test\/messages$/);
  const {to,text}=JSON.parse(String(init?.body));
  assert.ok(!sent.has(to));
  sent.set(to,text.body);
  return Response.json({messages:[{id:randomUUID()}]});
};
try {
  await applySchema();
  for(const who of [revoked,en,zh,expired]){
    await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1)",[who]);
    const {rows:[cv]}=await pool.query(
      `WITH c AS (INSERT INTO contacts(wa_id) VALUES ($1) RETURNING id)
       INSERT INTO conversations(contact_id,business_phone_number_id,channel)
       SELECT id,'learning-test','agent' FROM c RETURNING id`,[who]);
    await pool.query(`INSERT INTO messages(wa_message_id,conversation_id,direction,type,sent_at,raw,source)
      VALUES ($1,$2,'inbound','text',now()-$3::interval,'{}','webhook')`,[randomUUID(),cv.id,who===expired?"25 hours":"1 minute"]);
    if(who===en || who===zh) await pool.query("INSERT INTO boss_rules(boss_wa_id,rule) VALUES ($1,$2)",[who,who===en?"Reply in English":"用简体中文回答"]);
    await assert.rejects(conversationLanguage("999999",cv.id,true),/owner/);
  }
  const when=new Date("2026-12-23T02:00:00Z");
  await sendDueBriefs(when);
  await sendDueBriefs(when);
  assert.equal(revokedAtRender,true);
  assert.deepEqual([...sent.keys()],[en,zh]);
  assert.match(sent.get(en)!,/^AI .*Today’s schedule/s);
  assert.match(sent.get(zh)!,/^AI .*今天的日程/s);
  assert.doesNotMatch(sent.get(zh)!,/時間|未讀|Today/);
  console.log("Per-boss brief language, expired window and revocation during rendering passed.");
} finally {
  await pool.end();
}
