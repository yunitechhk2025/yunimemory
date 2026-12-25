import { mock } from "node:test";
import { readBossWiki } from "./reference/boss-wiki.ts";
import { completeChat } from "../src/llm.ts";
import { buildConversationPrompt } from "../src/conversation/history.ts";
import { deliverPrepared } from "../src/conversation/delivery.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createApp } from "./reference/app.ts";
import { config } from "../src/config.ts";
import { applySchema, pool } from "../src/db.ts";

const db = new URL(config.databaseUrl);
assert.equal(db.hostname, "127.0.0.1");
assert.match(db.pathname, /^\/yuni_learning_test_[a-f0-9]{12}$/);
assert.equal(config.channels.agent?.phoneNumberId, "learning-test");
const server = createApp(() => assert.fail("Viewing a wiki must not start agent work")).listen(0,"127.0.0.1");
try {
  if (!server.listening) await once(server,"listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const admin = "http://127.0.0.1:" + address.port + "/admin";
  const headers = { Authorization:"Basic " + Buffer.from("admin:fixture-admin").toString("base64") };
  const get = (path = "") => fetch(admin + "/api/wiki" + path, { headers });
  const pages = async (query = "") => {
    const response = await get(query);
    assert.equal(response.status,200);
    return response.json();
  };
  assert.equal((await fetch(admin + "/?view=boss-wiki")).status,401);
  assert.equal((await fetch(admin + "/api/wiki")).status,401);
  await applySchema();
  assert.deepEqual(await pages(),[]);
  const a = "85291111231", b = "85291111232";
  await pool.query("INSERT INTO boss_numbers(wa_id,label) VALUES ($1,'Owner A'),($2,'Owner B')",[a,b]);
  async function note(owner:string, phone:string, body:string) {
    const { rows:[row] } = await pool.query(`
      WITH person AS (INSERT INTO contacts(wa_id) VALUES ($1)
        ON CONFLICT (wa_id) DO UPDATE SET wa_id=$1 RETURNING id),
      chat AS (INSERT INTO conversations(contact_id,business_phone_number_id,channel)
        SELECT id,$2,'agent' FROM person RETURNING id),
      msg AS (INSERT INTO messages(wa_message_id,conversation_id,direction,type,text_body,sent_at,raw,source)
        SELECT $3,id,'inbound','text','Wiki Prices: '||$4,now(),'{}','webhook' FROM chat RETURNING id),
      page AS (INSERT INTO wiki_pages(conversation_id,granted_at,title)
        SELECT chat.id,b.created_at,'Prices' FROM chat,boss_numbers b WHERE b.wa_id=$1 RETURNING id)
      INSERT INTO wiki_versions(page_id,source_id,body,state,author)
        SELECT page.id,msg.id,$4,'published','boss' FROM page,msg RETURNING page_id,source_id`,
      [owner,phone,randomUUID(),body]);
    return row;
  }
  const first = await note(a,"learning-test","Alpha");
  const second = await note(b,"learning-test","Beta");
  const retired = await note(a,"retired","Retired");
  await pool.query(`INSERT INTO wiki_versions(page_id,source_id,body,state,author) VALUES
    ($1,$2,'Pending change','draft','admin'),($1,$3,'Wrong conversation','published','admin')`,
    [first.page_id,first.source_id,second.source_id]);
  assert.equal((await fetch(admin + "/api/wiki/" + first.page_id)).status,401);
  assert.equal((await get("/"+retired.page_id)).status,404);
  assert.equal((await get("/bad")).status,404);
  const list = await pages();
  assert.deepEqual(list.map((p:{body:string}) => p.body),["Pending change","Beta"]);
  assert.equal(list[0].published_body,"Alpha");
  assert.equal((await pages("?limit=1&offset=1"))[0].wa_id,b);
  assert.equal((await pages("?q=Alpha")).length,1);
  assert.equal((await pages("?q=%25")).length,0);
  const versions = await pages("/"+first.page_id);
  assert.equal(versions.length,2);
  assert.equal(versions[0].source,"Wiki Prices: Alpha");
  assert.doesNotMatch(JSON.stringify(versions),/Beta|Wrong conversation|Retired/);
  await pool.query(`INSERT INTO wiki_versions(page_id,source_id,body,state,author)
    VALUES ($1,$2,'Rejected change','rejected','admin')`,[first.page_id,first.source_id]);
  const [rejected] = await pages();
  assert.equal(rejected.state,"rejected");
  assert.equal(rejected.published_body,"Alpha");
  await pool.query("UPDATE messages SET source='api' WHERE id=$1",[second.source_id]);
  assert.equal((await get("/"+second.page_id)).status,404);
  const prepare = async () => {
    const {rows:[run]} = await pool.query(`
      WITH t AS (
        INSERT INTO messages(wa_message_id,conversation_id,direction,type,text_body,sent_at,raw,source)
        SELECT $1,conversation_id,'inbound','text','What are the prices?',now(),'{}','webhook'
        FROM wiki_pages WHERE id=$2 RETURNING id,conversation_id
      )
      INSERT INTO agent_runs(conversation_id,trigger_message_id,status)
        SELECT conversation_id,id,'running' FROM t RETURNING id,conversation_id,trigger_message_id`,
      [randomUUID(),first.page_id]);
    const notes = await readBossWiki(run.id,a,["What are the prices?"]);
    assert.ok(notes);
    assert.match(notes.context,/Alpha/);
    assert.doesNotMatch(notes.context,/Wrong conversation|Beta|Rejected change|Pending change|Retired/);
    assert.equal(await readBossWiki(run.id,b,["What are the prices?"]),null);
    assert.equal(await readBossWiki(run.id,a,["Send the prices by email?"]),null);
    assert.equal(await notes.authorize(),true);
    await pool.query(`UPDATE agent_runs SET delivery_source='boss-api',output='[Private wiki answer]',
      boss_wiki_versions=$2,delivery_deadline=now()+interval '1 hour',delivery_state='ready',
      delivery_recipient=$3,delivery_phone='learning-test' WHERE id=$1`,[run.id,notes.versions,a]);
    return {run,notes};
  };
  const published = await prepare();
  const body = "Alpha · first line\n第二行 <b>text</b>";
  await deliverPrepared(published.run.id,async (_,to,text)=>{
    assert.equal(to,a);
    assert.equal(text,body);
    return {waMessageId:randomUUID(),request:{}};
  },{runId:published.run.id,versions:published.notes.versions,text:body});
  const thread=admin+"/api/conversations/"+published.run.conversation_id+"/messages?limit=1";
  const [answer]=await (await fetch(thread,{headers})).json();
  assert.equal(answer.source,"wiki-api");
  assert.equal(answer.content,body);
  const restarted = await prepare();
  const neverSend = async () => assert.fail("A private reply must not survive a restart or grant replacement");
  await deliverPrepared(restarted.run.id,neverSend);
  const state = async (id:string) => (await pool.query("SELECT delivery_state FROM agent_runs WHERE id=$1",[id])).rows[0].delivery_state;
  assert.equal(await state(restarted.run.id),"skipped");
  const {run,notes}=await prepare();
  await pool.query(`INSERT INTO conversation_summaries(conversation_id,audience,through_message_id,summary)
    VALUES ($1,'boss',$2,'OLD_SUMMARY_CANARY')`,[run.conversation_id,first.source_id]);
  const history = await buildConversationPrompt({conversationId:run.conversation_id,triggerMessageId:run.trigger_message_id,
    boss:true,instructions:[]});
  assert.doesNotMatch(JSON.stringify(history.prompt),/OLD_SUMMARY_CANARY|Alpha/);
  await pool.query(`INSERT INTO llm_routes(provider,model,base_url,api_key,priority)
    VALUES ('openai','wiki-check','https://wiki.invalid','fixture',-200),
           ('openai','wiki-second','https://second.invalid','fixture',-199)`);
  const provider = mock.method(globalThis,"fetch",async (_url:string, options:RequestInit) => {
    assert.match(String(options.body),/Alpha/);
    await pool.query("DELETE FROM boss_numbers WHERE wa_id=$1",[a]);
    await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1)",[a]);
    return new Response("private provider failure",{status:503});
  });
  try {
    await assert.rejects(completeChat([{role:"user",content:notes.context}],undefined,undefined,undefined,
      {authorize:notes.authorize}),/Private wiki access expired/);
    assert.equal(provider.mock.callCount(),1);
  } finally {
    provider.mock.restore();
    await pool.query("DELETE FROM llm_routes WHERE model IN ('wiki-check','wiki-second')");
  }
  assert.equal(await notes.authorize(),false);
  await deliverPrepared(run.id,neverSend,{runId:run.id,versions:notes.versions,text:"Private reply"});
  assert.equal(await state(run.id),"skipped");
  await pool.query("DELETE FROM boss_numbers WHERE wa_id=$1",[a]);
  assert.deepEqual(await pages(),[]);
  await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1)",[a]);
  assert.equal((await get("/"+first.page_id)).status,404);
  assert.deepEqual(await pages(),[]);
  console.log("Boss wiki access, source scope, search, history and grant replacement passed.");
} finally {
  server.close();
  await pool.end();
}
