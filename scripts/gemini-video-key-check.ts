import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { config } from "../src/config.ts";
import { applySchema, pool } from "../src/db.ts";
import { GEMINI_OPENAI_BASE } from "../src/llm.ts";
import { analyzeVideo, videoApiKey } from "../src/integrations/gemini-video.ts";

const database = new URL(config.databaseUrl);
assert.equal(database.hostname, "127.0.0.1");
assert.match(database.pathname, /^\/yuni_learning_test_[a-f0-9]{12}$/);

const mock = createServer(async (req, res) => {
  assert.equal(req.url, "/v1beta/interactions");
  assert.equal(req.headers["x-goog-api-key"], "fixture-official-enabled");
  for await (const _chunk of req) { /* Drain the fixture request. */ }
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ status: "completed", steps: [
    { type: "model_output", content: [{ type: "text", text: "Fixture video analysis." }] },
  ] }));
});

try {
  await applySchema();
  await pool.query(
    `INSERT INTO llm_routes (provider, model, base_url, api_key, priority, enabled) VALUES
     ('gemini', 'fixture-disabled', $1, 'fixture-disabled', 0, false),
     ('gemini', 'fixture-proxy', 'https://example.invalid/v1beta/openai', 'fixture-proxy', 1, true),
     ('openai', 'fixture-wrong-provider', $1, 'fixture-wrong-provider', 1, true),
     ('gemini', 'fixture-other-model', $1, 'fixture-other-model', 2, true),
     ('gemini', 'gemini-4-hydrogen', $1, 'fixture-official-enabled', 3, true)`,
    [GEMINI_OPENAI_BASE],
  );

  config.geminiVideoReuseKey = false;
  assert.equal(await videoApiKey(), null, "Reusing a key requires explicit opt-in");
  config.geminiVideoReuseKey = true;
  config.geminiVideoApiKey = "fixture-dedicated";
  assert.equal(await videoApiKey(), "fixture-dedicated");
  config.geminiVideoApiKey = "";
  assert.equal(await videoApiKey(), "fixture-official-enabled");

  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  const address = mock.address();
  assert(address && typeof address !== "string");
  process.env.GEMINI_VIDEO_TEST_ORIGIN = `http://127.0.0.1:${address.port}`;
  const sharedKey = await videoApiKey();
  assert(sharedKey);
  assert.equal(await analyzeVideo(sharedKey, Buffer.from("mock MP4"), "Summarize the clip."), "Fixture video analysis.");

  await pool.query("UPDATE llm_routes SET enabled=false WHERE model='gemini-4-hydrogen'");
  assert.equal(await videoApiKey(), "fixture-other-model");
  await pool.query("UPDATE llm_routes SET enabled=false WHERE model='fixture-other-model'");
  assert.equal(await videoApiKey(), null, "A Gemini label on a proxy is insufficient");
  config.agent.apiKey = "fixture-env";
  config.agent.baseUrl = GEMINI_OPENAI_BASE;
  assert.equal(await videoApiKey(), "fixture-env");
  config.agent.baseUrl = GEMINI_OPENAI_BASE + "?unexpected=1";
  assert.equal(await videoApiKey(), null);
  console.log("Video key reuse verified for opt-in, dedicated/disabled routes, proxies, official routes, and native transport.");
} finally {
  if (mock.listening) await new Promise<void>(resolve => mock.close(() => resolve()));
  await pool.query("DELETE FROM llm_routes WHERE api_key IN ('fixture-disabled','fixture-proxy','fixture-wrong-provider','fixture-other-model','fixture-official-enabled')");
  await pool.end();
}
