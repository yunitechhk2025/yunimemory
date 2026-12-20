import assert from "node:assert/strict";

const url = new URL(process.env.DATABASE_URL!);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.search, "");
assert.match(url.pathname, /^\/yuni_learning_test_[a-f0-9]{12}$/);
Object.assign(process.env, { LLM_BASE_URL: "http://127.0.0.1:1", LLM_API_KEY: "fixture" });
const { pool, applySchema } = await import("../src/db.ts");
const { completeChat } = await import("../src/llm.ts");
const { bossToolSet } = await import("../src/boss-tools.ts");
const { createEvent, updateEvent, cancelEvent } = await import("../src/integrations/google/calendar.ts");
const { createDraft, updateDraft } = await import("../src/integrations/google/gmail.ts");
const originalFetch = globalThis.fetch;
let result: object = {};
const existing = "fixture123";
let writes = 0;
let rounds = 0;
let scenario = "repeat";
globalThis.fetch = async (input, init) => {
  const target = String(input);
  if (target.endsWith("/token")) return Response.json({ access_token: "mock", expires_in: 3600 });
  if (target.endsWith("/chat/completions")) {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.max_tokens, 8192 - rounds * 100);
    rounds++;
    if (scenario === "disconnect" && rounds === 2) return new Response(null, { status: 503 });
    const message = rounds > 2 ? { content: "Email sent!" } : {
      content: null, tool_calls: [{ id: String(rounds), type: "function",
        function: { name: "gmail_create_draft", arguments: JSON.stringify({ body: "fixture" }) } }],
    };
    return Response.json({ choices: [{ message, finish_reason: scenario === "truncate" ? "length" : "stop" }],
      usage: { prompt_tokens: 500, completion_tokens: 100 } });
  }
  assert.match(target, /^https:\/\/(www|gmail)\.googleapis\.com\//);
  if (!init?.method || init.method === "GET") return Response.json({ id: existing, message: {} });
  writes++;
  return Response.json(result);
};
try {
  await applySchema();
  await pool.query("INSERT INTO google_account(client_id, client_secret, refresh_token) VALUES ('test','test','test')");
  await assert.rejects(bossToolSet(false).run("todo_add", { text: "blocked" }), /Google access expired/);
  await assert.rejects(createDraft({ body: "test" }), /Missing created draft ID/);
  await assert.rejects(createEvent({ summary: "test", start: "2027-01-02", end: "2027-01-03" }), /Missing created event ID/);
  result = { id: "wrong123" };
  await assert.rejects(updateDraft({ draft_id: existing, body: "test" }), /Unexpected updated draft ID/);
  await assert.rejects(updateEvent({ event_id: existing, summary: "test" }), /Unexpected updated event ID/);
  const before = writes;
  await assert.rejects(cancelEvent({ event_id: "different" }), /Unexpected calendar event ID/);
  assert.equal(writes, before);
  result = { id: existing };
  for (scenario of ["repeat", "disconnect", "truncate"]) {
    rounds = writes = 0;
    const reply = await completeChat([{ role: "user", content: "Draft a message" }], bossToolSet(true));
    assert.equal(writes, scenario === "truncate" ? 0 : 1);
    assert.equal(rounds, scenario === "truncate" ? 1 : scenario === "disconnect" ? 2 : 3);
    assert.equal(Boolean(reply.executionError), scenario !== "repeat");
    assert.doesNotMatch(reply.text, /Email sent!/);
    if (scenario === "truncate") assert.match(reply.text, /budget/);
    else assert.match(reply.text, /Draft saved .*not sent/);
    if (scenario === "disconnect") assert.match(reply.text, /couldn't finish/);
  }
  console.log("Execution budgets, repeated calls, provider failures and write evidence passed.");
} finally {
  globalThis.fetch = originalFetch;
  await pool.end();
}
