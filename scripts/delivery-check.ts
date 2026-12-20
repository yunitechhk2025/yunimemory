import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const url = new URL(process.env.DATABASE_URL!);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.search, "");
assert.match(url.pathname, /^\/yuni_learning_test_[a-f0-9]{12}$/);
const { pool, applySchema } = await import("../src/db.ts");
const { resumePrepared } = await import("../src/conversation/delivery.ts");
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
  await prepare(b, customer, "normal");
  await resumePrepared(send);
  await resumePrepared(send);
  assert.deepEqual(sends, [boss + "/private", customer + "/timeout", customer + "/normal"]);
  const { rows } = await pool.query(
    "SELECT delivery_state FROM agent_runs WHERE conversation_id IN ($1,$2) ORDER BY id", [a, b]);
  assert.deepEqual(rows.map(row => row.delivery_state),
    ["sent", "skipped", "skipped", "skipped", "unknown", "skipped", "skipped", "sending", null, "sent"]);
  console.log("Delivery recovery, isolation, concurrency and uncertain sends passed.");
} finally {
  await pool.end();
}
