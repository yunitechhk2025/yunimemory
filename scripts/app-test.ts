import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import test from "node:test";

test("HTTP routes can run without a worker or database and protect admin assets", async () => {
  process.env.DATABASE_URL = "postgresql://fixture@127.0.0.1/unused";
  process.env.ADMIN_PASSWORD = "fixture-admin";
  for (const role of ["HUMAN", "AGENT"]) {
    process.env[`WA_${role}_VERIFY_TOKEN`] = `fixture-${role.toLowerCase()}`;
    process.env[`WA_${role}_APP_SECRET`] = "fixture-secret";
  }

  const { createApp } = await import("../src/app.ts");
  let wakeups = 0;
  const server = createApp(() => { wakeups++; }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    const auth = { Authorization: `Basic ${Buffer.from("fixture:fixture-admin").toString("base64")}` };
    const scriptPath = "/admin/assets/cases.js";

    assert.equal((await fetch(origin + "/admin/")).status, 401);
    assert.equal((await fetch(origin + scriptPath)).status, 401);
    assert.equal((await fetch(origin + "/admin/api/models", { method: "POST", headers: auth })).status, 403);
    assert.equal((await fetch(origin + "/admin/api/conversations/1/reply", { method: "POST", headers: auth })).status, 403);
    assert.equal((await fetch(origin + "/admin/api/demo/cases", { method: "POST", headers: auth })).status, 403);

    const page = await fetch(origin + "/admin/", { headers: auth });
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    const inline = /<script type="module">([\s\S]*?)<\/script>/.exec(await page.text())?.[1];
    assert(inline?.includes(`from "${scriptPath}"`));

    const script = await fetch(origin + scriptPath, { headers: auth });
    assert.equal(script.status, 200);
    assert.equal(script.headers.get("cache-control"), "no-store");
    assert.match(script.headers.get("content-type") ?? "", /^text\/javascript/);
    const module = await script.text();
    assert.match(module, /export function setupCases/);
    for (const source of [inline, module]) {
      const syntax = spawnSync(process.execPath, ["--check", "--input-type=module"], { input: source, encoding: "utf8" });
      assert.equal(syntax.status, 0, syntax.stderr);
    }

    for (const channel of ["human", "agent"]) {
      const handshake = await fetch(origin + `/webhook/${channel}?hub.mode=subscribe&hub.verify_token=fixture-${channel}&hub.challenge=yes`);
      assert.equal(handshake.status, 200);
      assert.equal(await handshake.text(), "yes");
      assert.equal((await fetch(origin + `/webhook/${channel}`, { method: "POST", body: "{}" })).status, 401);
    }
    assert.equal(wakeups, 0);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
