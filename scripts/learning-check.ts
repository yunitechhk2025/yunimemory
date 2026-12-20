import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";
import { once } from "node:events";

const testUrl = new URL(process.env.DATABASE_URL!);
assert.equal(testUrl.hostname,"127.0.0.1");
assert.equal(testUrl.search,"");
assert.match(testUrl.pathname,/^\/yuni_learning_test_[a-f0-9]{12}$/);
Object.assign(process.env, {WA_AGENT_PHONE_NUMBER_ID:"learning-"+randomUUID(), WA_AGENT_VERIFY_TOKEN:"test",
  WA_AGENT_APP_SECRET:"test",WA_AGENT_ACCESS_TOKEN:"test",ADMIN_PASSWORD:"test",LLM_BASE_URL:"http://127.0.0.1:1",LLM_API_KEY:"test"});
const {pool,applySchema} = await import("../src/db.ts");
const {config} = await import("../src/config.ts");
const {replyPreferences} = await import("../src/reply-preferences.ts");
const {processFeedback,learningReport,setDefault,reviewFeedback} = await import("../src/learning.ts");
await applySchema();
await applySchema();
const {routeKey}=await import("../src/llm.ts");
const key=routeKey(config.agent);
const phone = config.channels.agent!.phoneNumberId;
async function chat(boss=false) {
  const waId = String(Date.now()) + Math.floor(Math.random()*10000);
  if (boss) await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1)",[waId]);
  const {rows:[cv]} = await pool.query(`WITH c AS (INSERT INTO contacts(wa_id) VALUES ($1) RETURNING id)
    INSERT INTO conversations(contact_id,business_phone_number_id,channel) SELECT id,$2,'agent' FROM c RETURNING id`,[waId,phone]);
  let last="0";
  async function msg(text:string, incoming:boolean) {
    const {rows:[m]} = await pool.query(`INSERT INTO messages(wa_message_id,conversation_id,direction,type,text_body,sent_at,raw,source)
      VALUES ($1,$2,$3,'text',$4,now(),'{}',$5) RETURNING id`,[randomUUID(),cv.id,incoming?"inbound":"outbound",text,
        incoming ? "api" : boss ? "boss-api" : "api"]);
    return m.id;
  }
  return async (text:string) => {
    const id = await msg(text,true);
    await pool.query("INSERT INTO agent_runs(conversation_id,trigger_message_id,status) VALUES ($1,$2,'running')",[cv.id,id]);
    const result = await replyPreferences({conversationId:cv.id,waId,triggerMessageId:id,afterId:last},boss);
    await pool.query(`UPDATE agent_runs SET status='replied',model=$2,reply_message_id=$3,reply_personalized=$4,team_defaults=$5,feedback_route=$6
      WHERE trigger_message_id=$1`,[id,result.reply?null:"mock",await msg("private prior output",false),result.personalized,result.team,key]);
    last=id;
    return result;
  };
}
const original = globalThis.fetch;
let data = {outcome:"negative",issue:"verbose",style:"short"};
globalThis.fetch = async (url,opts) => {
  assert.equal(String(url),"http://127.0.0.1:1/chat/completions");
  const body = JSON.parse(String(opts?.body));
  assert.equal(body.tools,undefined);
  assert.equal(body.messages.length,2);
  assert.ok(!JSON.stringify(body).includes("private prior output"));
  return Response.json({choices:[{message:{content:JSON.stringify(data)},finish_reason:"stop"}]});
};
const critique = "The main point got lost in all those paragraphs. Can you trim it down?";
for (let i=0;i<3;i++) {
  const turn = await chat();
  await turn("Question");
  await processFeedback(async () => ({outcome:"neutral",issue:null,style:"none"}));
  await turn(critique);
  await processFeedback();
  if (!i) {
    await turn(critique);
    await processFeedback();
    assert.equal((await turn("/style")).reply,"Enabled · concise");
    assert.equal(await setDefault(false,"verbose",true),false);
  }
}
const report = await learningReport();
assert.equal(report.metrics[0].negative,4);
assert.equal(report.suggestions[0].people,3);
assert.equal(report.comparison[0].negative,4);
assert.equal(await setDefault(true,"verbose",true),false);
assert.equal(await setDefault(false,"arbitrary",true),false);
assert.equal(await setDefault(false,"verbose",true),true);
const turn = await chat();
assert.match((await turn(critique)).instructions,/omit unnecessary/);
await processFeedback(async text => {
  await turn("/style reset\n");
  return reviewFeedback(text,key);
});
assert.match((await turn("/style")).reply!,/No preferences/);
const boss = await chat(true);
assert.doesNotMatch((await boss("test")).instructions,/omit unnecessary/);
await processFeedback();
await boss("Thank you, that's exactly what I needed");
data={outcome:"positive",issue:"none",style:"none"};
await processFeedback();
assert.equal((await learningReport()).metrics.find(r=>r.boss).positive,1);
await assert.rejects(reviewFeedback("test","retired-route"),/unavailable/);
data.style="send_email";
await assert.rejects(reviewFeedback("hello",key),/Invalid classification/);
// Exercise the real agent prompt and send path with both transports intercepted.
const {replyToAgentConversations} = await import("../src/conversation/agent.ts");
const {rows:[owner]} = await pool.query(`SELECT cv.id FROM conversations cv JOIN contacts c ON cv.contact_id=c.id
  WHERE cv.business_phone_number_id=$1 AND c.wa_id NOT IN (SELECT wa_id FROM boss_numbers) ORDER BY cv.id LIMIT 1`,[phone]);
let sends=0;
let modelCalls=0;
globalThis.fetch = async (url,opts) => {
  const payload=JSON.parse(String(opts?.body));
  if (String(url).endsWith("/messages")) {
    if (payload.type==="text") sends++;
    return Response.json({messages:[{id:randomUUID()}]});
  }
  assert.equal(String(url),"http://127.0.0.1:1/chat/completions");
  assert.match(JSON.stringify(payload.messages),/active: concise/);
  assert.match(JSON.stringify(payload.messages),/omit unnecessary repetition/);
  modelCalls++;
  return Response.json({choices:[{message:{role:"assistant",content:"Test answer"},finish_reason:"stop"}]});
};
await pool.query(`INSERT INTO messages(wa_message_id,conversation_id,direction,type,text_body,sent_at,raw,source)
  VALUES ($1,$2,'inbound','text','What services do you provide?',now(),'{}','api')`,[randomUUID(),owner.id]);
await replyToAgentConversations();
assert.equal(modelCalls,1);
assert.equal(sends,1);
const {rows:[run]}=await pool.query("SELECT status,reply_personalized,team_defaults FROM agent_runs WHERE conversation_id=$1 ORDER BY id DESC LIMIT 1",[owner.id]);
assert.deepEqual(run,{status:"replied",reply_personalized:true,team_defaults:["verbose"]});
await processFeedback(async () => ({outcome:"neutral",style:"none",issue:null}));
await boss("Your answer was much too long");
await pool.query(`DELETE FROM boss_numbers WHERE wa_id IN (SELECT c.wa_id FROM contacts c
 JOIN conversations cv ON cv.contact_id=c.id WHERE cv.business_phone_number_id=$1)`,[phone]);
let leaked=false;
await processFeedback(async () => { leaked=true; return {outcome:"negative",issue:"verbose",style:"short"}; });
assert.equal(leaked,false);
globalThis.fetch=original;
const {createAdminRouter}=await import("../src/admin.ts");
const admin=createAdminRouter(()=>{});
const app=express();
app.use("/admin",admin);
const server=app.listen(0,"127.0.0.1");
await once(server,"listening");
const address=server.address();
assert.ok(address && typeof address==="object");
const url="http://127.0.0.1:"+address.port+"/admin/api/learning";
const headers={authorization:"Basic "+Buffer.from("admin:test").toString("base64"),"content-type":"application/json"};
assert.equal((await fetch(url)).status,401);
assert.equal((await fetch(url,{headers,method:"POST"})).status,403);
const body=JSON.stringify({boss:false,issue:"verbose",enabled:false});
assert.equal((await fetch(url,{headers:{...headers,"X-Requested-With":"yunimemory"},method:"POST",body})).status,200);
assert.equal((await learningReport()).suggestions[0].enabled,false);
assert.doesNotMatch(JSON.stringify(await (await fetch(url,{headers})).json()),/private prior output|paragraphs|wa_id/);
server.close();
await pool.end();
console.log("Learning pipeline checks passed");
