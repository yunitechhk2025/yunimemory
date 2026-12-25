process.env.WA_HUMAN_SOURCE = "cloud";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { runInNewContext } from "node:vm";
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
    for(const path of ["/admin/api/benchmark","/admin/assets/benchmark.js"]){
      assert.equal((await fetch(origin+path)).status,401);
      const response=await fetch(origin+path,{headers:auth});
      assert.equal(response.status,200);
      assert.equal(response.headers.get("cache-control"),"no-store");
      if(path.endsWith(".js")){
        assert.match(await response.text(),/export function showBenchmark/);
      }else{
        const report=await response.json();
        assert.equal(report.executionMode,"hybrid");
        assert.equal(report.rows.length,500);
        assert.equal(report.rows.filter((r:{paths:{disabled?:string}})=>r.paths.disabled==="Access denied").length,50);
        assert.doesNotMatch(JSON.stringify(report),/PRIVATE_CANARY|8529000|fixture-admin|api_key|access_token|password|authorization/i);
      }
    }
    const replyPath = origin + "/admin/api/conversations/1/reply";
    assert.equal((await fetch(replyPath, { method: "POST" })).status, 401);
    assert.equal((await fetch(replyPath, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json", "X-Requested-With": "yunimemory" },
      body: JSON.stringify({ text: "Ordinary staff reply." }),
    })).status, 404);
    assert.equal((await fetch(origin + "/admin/api/demo/cases", { method: "POST", headers: auth })).status, 403);

    const page = await fetch(origin + "/admin/", { headers: auth });
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    const html = await page.text();
    assert.ok(html.includes("Number A · +852 6611 6071"));
    assert.match(html, /Link phone/);
    assert.ok(html.includes('id="bossArchive" type="checkbox" checked'));
    assert.ok(html.includes('role: "switch", "aria-checked": String(r.archive_enabled)'));
    const primary = html.match(/<header>([\s\S]*?)<\/header>/)?.[1] ?? "";
    assert.deepEqual([...primary.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map(match => match[1]),
      ["Customers", "Wiki", "AI Agent", "Settings"]);
    assert.doesNotMatch(primary, /Demo cases|Cloud history|Boss &amp; Google/);
    assert.doesNotMatch(html.match(/<aside>([\s\S]*?)<\/aside>/)?.[1] ?? "", /Disconnect|Refresh names|Cloud history/);
    assert.match(html, /id="phoneDetails"/);
    assert.match(html, /id="wikiDialog"/);
    assert.match(html, /data-page="wiki">Wiki</);
    assert.match(html, /data-page="boss-wiki">Boss notes</);
    assert.match(html, /id="wikiPhotos" type="checkbox" disabled/);
    assert.match(html, /id="wikiVideos" type="checkbox" disabled/);
    assert.match(html, /<link rel="icon"[^>]+data:image\/svg\+xml/);
    assert.match(html, /moreObserver\.observe\(next\)/);
    assert.match(html, /switchView\("agent", r\)/);
    assert.doesNotMatch(html, /\{\{agentConfig\}\}|fixture-secret/);
    assert.doesNotMatch(html, /Request history|Business App coexistence/);
    assert.doesNotMatch(html, /id="reply(?:Form|Text)"|Reply as the human number/);
    const inline = /<script type="module">([\s\S]*?)<\/script>/.exec(html)?.[1];
    assert(inline && inline.includes(`from "${scriptPath}"`));

    const wikiSource = inline.slice(inline.indexOf("function source(item)"),inline.indexOf("for (const topic of"));
    assert.match(wikiSource.split("onclick:")[0], /renderMedia\(item,\s*true,\s*true\)/);
    const mediaSource = inline.slice(inline.indexOf("function renderMedia("),inline.indexOf("async function openConversation("));
    const render = runInNewContext("("+mediaSource+")", {
      location:{origin},
      el:(tag:string,attrs:object,child:unknown) => ({tag,attrs,child}),
    });
    const saved = {media_status:"stored", media_id:"123"};
    const [photo] = render({...saved,media_kind:"image"},true,true);
    assert.equal(photo.child.tag,"img");
    assert.equal(photo.child.attrs.src,origin+"/admin/api/number-a/media/123");
    const [player] = render({...saved,media_kind:"audio"},true,true);
    assert.equal(player.tag,"audio");
    assert.equal(player.attrs.src,photo.child.attrs.src);
    assert.equal(player.attrs.controls,true);
    assert.equal(player.attrs.preload,"metadata");
    let label = "";
    player.replaceWith = (node:{child:string}) => { label=node.child; };
    player.duration = 0;
    player.onloadedmetadata();
    assert.match(label,/No playable audio/);
    for (const [type,name] of [["image","Photo"],["audio","Voice note"],["video","Video"]]) {
      const [note] = render({type,media_kind:type,media_id:type==="video" ? null : "123",media_status:"failed"},true,true);
      assert.ok(note.child.startsWith(name+" unavailable"));
    }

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
