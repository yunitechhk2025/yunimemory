process.env.WA_HUMAN_SOURCE = "cloud";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const url = new URL(process.env.DATABASE_URL!);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.search, "");
assert.match(url.pathname, /^\/yuni_learning_test_[a-f0-9]{12}$/);
Object.assign(process.env, {WA_HUMAN_PHONE_NUMBER_ID:"archive-test", WA_HUMAN_APP_SECRET:"test", WA_HUMAN_VERIFY_TOKEN:"test"});
const { pool, applySchema } = await import("../src/db.ts");
const { resumePrepared, deliverPrepared } = await import("../src/conversation/delivery.ts");
const phone = process.env.WA_AGENT_PHONE_NUMBER_ID!;
const boss = "85200000101";
const customer = "85200000102";
const sends: string[] = [];
async function send(_: unknown, to: string, body: string) {
  sends.push(to + "/" + body);
  if (body === "timeout") throw new Error("Timeout after dispatch");
  return { waMessageId: randomUUID(), request: {} };
}

async function chat(owner: string): Promise<string> {
  const { rows: [row] } = await pool.query(
    `WITH c AS (INSERT INTO contacts(wa_id) VALUES ($1) RETURNING id)
     INSERT INTO conversations(contact_id, business_phone_number_id, channel)
     SELECT id, $2, 'agent' FROM c RETURNING id`, [owner, phone]);
  return row.id;
}

async function prepare(cv: string, owner: string, body: string, source = "api", triggerCv = cv): Promise<string> {
  const { rows: [row] } = await pool.query(
    `WITH m AS (
       INSERT INTO messages(wa_message_id, conversation_id, direction, type, sent_at, raw)
       VALUES ($1, $2, 'inbound', 'text', now(), '{}') RETURNING id
     )
     INSERT INTO agent_runs(conversation_id, trigger_message_id, status, output, delivery_state,
       delivery_recipient, delivery_phone, delivery_source, delivery_deadline)
     SELECT $3, id, 'running', $4, 'ready', $5, $6, $7, now() + interval '1 hour' FROM m RETURNING id`,
    [randomUUID(), triggerCv, cv, body, owner, phone, source]);
  return row.id;
}

try {
  await applySchema();
  const a = await chat(boss);
  const b = await chat(customer);
  await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1)", [boss]);
  const token = async () => (await pool.query("SELECT archive_grant FROM boss_numbers WHERE wa_id=$1",[boss])).rows[0].archive_grant;
  const initial = await token();
  assert.ok(initial, "New bosses should have Number A search access by default");
  await applySchema();
  assert.ok(await token() === initial, "Schema replay must preserve active grants");
  await pool.query("UPDATE boss_numbers SET archive_grant=NULL WHERE wa_id=$1",[boss]);
  await applySchema();
  await applySchema();
  assert.ok(await token() === null, "Schema replay must preserve revoked grants");
  await prepare(a, boss, "private", "boss-api");
  await resumePrepared(send, [a]);
  assert.equal(sends.length, 0);
  await Promise.all([resumePrepared(send), resumePrepared(send)]);
  assert.deepEqual(sends, [boss + "/private"]);
  await prepare(a, boss, "revoked", "demo-api");
  await pool.query("DELETE FROM boss_numbers WHERE wa_id = $1", [boss]);
  await prepare(b, boss, "wrong recipient");
  await prepare(b, customer, "wrong trigger", "api", a);
  await prepare(b, customer, "timeout");
  const expired = await prepare(b, customer, "expired");
  const other = await prepare(b, customer, "wrong phone");
  const uncertain = await prepare(b, customer, "interrupted");
  const legacy = await prepare(b, customer, "legacy");
  await pool.query("UPDATE agent_runs SET delivery_deadline = now() WHERE id = $1", [expired]);
  await pool.query("UPDATE agent_runs SET delivery_phone = 'other' WHERE id = $1", [other]);
  await pool.query("UPDATE agent_runs SET delivery_state = 'sending' WHERE id = $1", [uncertain]);
  await pool.query("UPDATE agent_runs SET delivery_state = NULL WHERE id = $1", [legacy]);
  await resumePrepared(send);
  await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1)", [boss]);
  assert.ok(await token() && await token() !== initial, "New membership needs a fresh grant");
  await prepare(b, customer, "normal");
  await resumePrepared(send);
  await resumePrepared(send);
  assert.deepEqual(sends, [boss + "/private", customer + "/timeout", customer + "/normal"]);
  const { rows } = await pool.query(
    "SELECT delivery_state,stage_timings FROM agent_runs WHERE conversation_id IN ($1,$2) ORDER BY id", [a, b]);
  assert.deepEqual(rows.map(row => row.delivery_state),
    ["sent", "skipped", "skipped", "skipped", "unknown", "skipped", "skipped", "sending", null, "sent"]);
  assert.equal(rows[4].stage_timings.at(-1).stage,"delivery");
  assert.ok(rows[4].stage_timings.at(-1).reason);
  assert.equal(rows[5].stage_timings.at(-1).reason,"window");
  assert.equal(rows[6].stage_timings.at(-1).reason,"access");
  for (const change of ["revoke", "regrant", "restart", "remove"]) {
    const grant = randomUUID();
    await pool.query("UPDATE boss_numbers SET archive_grant=$2 WHERE wa_id=$1",[boss,grant]);
    const id = await prepare(a,boss,"private placeholder","boss-api");
    await pool.query("UPDATE agent_runs SET archive_grant=$2 WHERE id=$1",[id,grant]);
    if (change === "remove") await pool.query("DELETE FROM boss_numbers WHERE wa_id=$1",[boss]);
    if (change === "revoke" || change === "regrant") {
      await pool.query("UPDATE boss_numbers SET archive_grant=$2 WHERE wa_id=$1",[boss,change === "revoke" ? null : randomUUID()]);
    }
    if (change === "restart") await resumePrepared(send);
    else await deliverPrepared(id,send,{runId:id,phone:"archive-test",grant,text:"private result"});
    assert.equal((await pool.query("SELECT delivery_state FROM agent_runs WHERE id=$1",[id])).rows[0].delivery_state,"skipped");
    assert.equal(sends.length,3);
  }
  for(const scenario of ["restart","removed","replaced"]){
    await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1) ON CONFLICT DO NOTHING",[boss]);
    const id=await prepare(a,boss,"[Private rule reply]","boss-api");
    const {rows:[row]}=await pool.query("UPDATE agent_runs SET rule_owner_since=(SELECT created_at FROM boss_numbers WHERE wa_id=$1) WHERE id=$2 RETURNING rule_owner_since::text AS since",[boss,id]);
    if(scenario==="restart") await resumePrepared(send);
    else {
      await pool.query("DELETE FROM boss_numbers WHERE wa_id=$1",[boss]);
      if(scenario==="replaced") await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1)",[boss]);
      await deliverPrepared(id,send,{runId:id,ownerSince:row.since,text:"Private rule canary"});
    }
    assert.equal(sends.length,3);
    assert.equal((await pool.query("SELECT delivery_state FROM agent_runs WHERE id=$1",[id])).rows[0].delivery_state,"skipped");
  }
  const noCopies = async () => assert.equal((await pool.query("SELECT 1 FROM admin_agent_replies")).rowCount,0);
  await noCopies();
  const unconfirmed = await prepare(a,boss,"[Number A private lookup]","boss-api");
  const grant = await token();
  await pool.query("UPDATE agent_runs SET archive_grant=$2 WHERE id=$1",[unconfirmed,grant]);
  await deliverPrepared(unconfirmed,send,{runId:unconfirmed,phone:"archive-test",grant,text:"timeout"});
  assert.equal(sends.at(-1),boss+"/timeout");
  await noCopies();
  console.log("Delivery recovery, isolation, concurrency and uncertain sends passed.");
} finally {
  await pool.end();
}
