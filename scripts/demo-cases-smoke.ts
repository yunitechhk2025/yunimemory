import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { exportXlsx, inspectOffice, officeMime } from "../src/cases/formats.ts";
import { startTestServer } from "./start-test-server.ts";

const databaseUrl = new URL(process.env.YUNI_DEMO_TEST_DATABASE_URL ?? "postgres://127.0.0.1/no-test-database");
assert.equal(databaseUrl.hostname, "127.0.0.1");
assert.match(databaseUrl.pathname, /^\/yuni_demo_test_[a-z0-9_]+$/, "Use a newly created disposable PostgreSQL database.");
process.env.DATABASE_URL = databaseUrl.toString();
const { pool, applySchema } = await import("../src/db.ts");
const { caseView, editCase } = await import("../src/cases/service.ts");
const { getFile, getSource } = await import("../src/cases/store.ts");

const runDir = await mkdtemp(path.join(tmpdir(), "yuni-demo-smoke-"));
const boss = "85291112222";
const secondBoss = "85290000001";
const customer = "85290000002";
const auth = "Basic " + Buffer.from("local:demo-test").toString("base64");
const imageBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==", "base64");
const sends: { to?: string; type: string; text?: { body: string } }[] = [];
let imageSeen = false;
let speechCalls = 0;
const llmInputs: string[] = [];
const mock = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const body = Buffer.concat(chunks).toString();
  res.setHeader("content-type", "application/json");
  if (req.url?.endsWith("/chat/completions")) {
    llmInputs.push(body);
    const request = JSON.parse(body);
    const system = request.messages[0]?.content;
    let content = "Customer reply";
    if (typeof system === "string" && system.startsWith("Extract observations")) {
      imageSeen ||= body.includes("data:image/png;base64,");
      content = JSON.stringify({ facts: [{ field: "scope", value: "Inspection" }], questions: ["Confirm the number of units."] });
    } else if (typeof system === "string" && system.startsWith("Translate these")) {
      content = JSON.stringify([{ id: "R1", text: "নিয়ম" }]);
    } else if (typeof system === "string" && system.startsWith("Translate meals")) {
      content = JSON.stringify({ menu: [{ id: "M1", meal: "Kanin" }], shopping: [{ id: "S1", name: "Bigas" }] });
    }
    if(typeof system==="string" && system.startsWith("Yuni role ")){
      const task=system.split(" ")[2];
      const input=JSON.parse(request.messages[1].content);
      content=JSON.stringify(task==="planner." ? {action:"chat",language:"english"} :
        task==="verifier." ? {valid:true} : {answer:input.purpose==="Demo case receipt"?input.facts:"Fixture general reply"});
    }
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  } else if (req.url?.endsWith("/audio/transcriptions")) {
    speechCalls++;
    res.end(JSON.stringify({ text: "Fixture transcript" }));
  } else if (req.url?.endsWith("/messages")) {
    const sent = JSON.parse(body);
    sends.push(sent);
    res.end(JSON.stringify({ messages: [{ id: `wamid.fixture.sent.${sends.length}` }] }));
  } else {
    res.writeHead(404).end("{}");
  }
});
await new Promise<void>(resolve => mock.listen(0, "127.0.0.1", resolve));
function port(server: ReturnType<typeof createServer>): number {
  const address = server.address();
  assert(address && typeof address !== "string");
  return address.port;
}
const mockUrl = `http://127.0.0.1:${port(mock)}`;
await applySchema();
const app = await startTestServer({
  DATABASE_URL: databaseUrl.toString(), ADMIN_PASSWORD: "demo-test",
  MEDIA_DIR: path.join(runDir, "media"), LINKED_AUTH_DIR: path.join(runDir, "auth"),
  GRAPH_BASE_URL: mockUrl, LLM_BASE_URL: mockUrl, LLM_API_KEY: "mock-chat", LLM_MODEL: "gemini-fixture",
  TRANSCRIBE_BASE_URL: mockUrl, TRANSCRIBE_API_KEY: "mock-voice",
  WA_AGENT_PHONE_NUMBER_ID: "fixture-agent", WA_AGENT_APP_SECRET: "fixture-signature",
  WA_AGENT_VERIFY_TOKEN: "fixture-verify", WA_AGENT_ACCESS_TOKEN: "fixture-token",
}).catch(async (error: unknown) => {
  mock.close();
  await pool.end();
  await rm(runDir, { recursive: true, force: true });
  throw error;
});
const origin = app.origin;
const api = (tail: string) => origin + "/admin/api/demo/cases" + tail;

async function response(res: Response, status = 200): Promise<any> {
  assert.equal(res.status, status, await res.clone().text());
  return await res.json();
}
async function poll(check: () => boolean | Promise<boolean>, name: string) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await wait(50);
  }
  throw new Error("Timeout waiting for " + name);
}
async function post(url: string, data: object, status = 200) {
  return await response(await fetch(url, { method: "POST", headers: { Authorization: auth,
    "X-Requested-With": "yunimemory", "Content-Type": "application/json" }, body: JSON.stringify(data) }), status);
}
async function upload(project: any, filename: string, data: Buffer) {
  const res = await response(await fetch(api("/" + project.id + "/sources?revision=" + project.revision), {
    method: "POST", headers: { Authorization: auth, "X-Requested-With": "yunimemory", "Content-Type": "application/octet-stream",
      "X-Yuni-Filename": encodeURIComponent(filename) },
    body: new Uint8Array(data),
  }), 201);
  project.revision = res.revision;
  return res.id as string;
}
async function action(project: any, data: object, status = 200) {
  const result = await post(api("/" + project.id + "/actions"), { expectedRevision: project.revision, ...data }, status);
  if (status === 200) project.revision = result.revision;
  return result;
}
async function wa(sender: string, id: string, text: string, quoted?: string) {
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ value: {
    metadata: { phone_number_id: "fixture-agent" }, messages: [{ from: sender, id, type: "text",
      timestamp: String(Math.floor(Date.now() / 1000)), text: { body: text }, context: quoted ? { id: quoted } : undefined }],
  } }] }] });
  const signature = "sha256=" + createHmac("sha256", "fixture-signature").update(body).digest("hex");
  const res = await fetch(origin + "/webhook/agent", { method: "POST", headers: {
    "Content-Type": "application/json", "X-Hub-Signature-256": signature }, body });
  assert.equal(res.status, 200);
}

try {
  await poll(() => fetch(origin + "/health").then(res => res.ok).catch(() => false), "app startup");
  assert.deepEqual(await post(origin + "/admin/api/briefs", { morning: false, friday: false }),
    { ok: true, morning: false, friday: false });
  await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1), ($2)", [boss, secondBoss]);
  assert.equal((await fetch(api(""))).status, 401);
  assert.equal((await fetch(api(""), { method: "POST", headers: { Authorization: auth } })).status, 403);
  const engineering = await post(api(""), { title: "Inspection fixture", kind: "engineering", owner: boss }, 201);
  const other = await post(api(""), { title: "Another case", kind: "engineering", owner: secondBoss }, 201);
  for (const [extra, expected] of [[0, 415], [1, 413]]) {
    const res = await fetch(api("/" + engineering.id + "/sources?revision=" + engineering.revision), {
      method: "POST", headers: { Authorization: auth, "X-Requested-With": "yunimemory", "Content-Type": "application/octet-stream",
        "X-Yuni-Filename": "unsupported.bin" }, body: new Uint8Array(6 * 1024 * 1024 + extra),
    });
    assert.equal(res.status, expected);
  }
  const priceId = await upload(engineering, "rates.xlsx", exportXlsx([{ name: "Rates", rows: [["price", 12.50]] }]));
  const imageId = await upload(engineering, "site.png", imageBytes);
  const voiceId = await upload(engineering, "voice.wav", Buffer.from("RIFF\0\0\0\0WAVE synthetic"));
  const otherSource = await upload(other, "notes.txt", Buffer.from("Foreign case"));
  await assert.rejects(caseView(engineering.id, { role: "boss", waId: secondBoss }), { status: 404 });
  await assert.rejects(getSource(engineering.id, imageId, { role: "boss", waId: secondBoss }, true), { status: 404 });
  await assert.rejects(editCase(engineering.id, { role: "boss", waId: secondBoss },
    { action: "report", expectedRevision: engineering.revision }), { status: 404 });
  assert.equal((await fetch(api("/" + engineering.id + "/sources/" + imageId + "/download"))).status, 401);
  assert.equal((await fetch(api("/" + engineering.id + "/sources/" + otherSource), { headers: { Authorization: auth } })).status, 404);
  const ownImage = await getSource(engineering.id, imageId, { role: "boss", waId: boss }, true);
  assert.deepEqual(ownImage.data, imageBytes);
  assert.equal(ownImage.sha256, createHash("sha256").update(imageBytes).digest("hex"));
  const draft = await action(engineering, { action: "interpret", sourceId: imageId });
  assert.equal(draft.data.fields[0].confirmed, false);
  assert(imageSeen);
  await action(engineering, { action: "transcribe", sourceId: voiceId });
  assert.equal(speechCalls, 1);
  await action(engineering, { action: "confirm_transcript", sourceId: voiceId, transcript: "Confirmed observation" });
  await action(engineering, { action: "intake", fields: [{ key: "scope", value: "Other", sourceId: otherSource, confirmed: true }] }, 404);
  const required = ["scope", "location", "quantity"];
  const fields = required.map((key, index) => ({ key, value: ["Check units", "Kowloon", "2"][index],
    sourceId: index === 0 ? voiceId : imageId, confirmed: true }));
  const settled = await action(engineering, { action: "intake", fields });
  assert.deepEqual(settled.data.questions, []);
  await action(engineering, { action: "intake", fields: [], expectedRevision: 0 }, 409);
  const rule = { item: "visit", label: "Site visit", sourceId: priceId, sheet: "Rates", cell: "B1", quantityField: "quantity" };
  const blocked = await action(engineering, { action: "quote", rules: [rule, rule] });
  assert.equal(blocked.data.scenarios[0].total, null);
  await action(engineering, { action: "review", version: blocked.revision, decision: "approved", note: "fixture" }, 409);
  const quote = await action(engineering, { action: "quote", rules: [rule] });
  assert.equal(quote.data.scenarios[0].total, "25.00");
  assert.equal(quote.data.lines[0].price.sourceId, priceId);
  const download = api(`/${engineering.id}/files/${quote.revision}/quote.xlsx`);
  const book = await fetch(download, { headers: { Authorization: auth } });
  assert.equal(book.headers.get("content-type"), officeMime.xlsx);
  assert.match(inspectOffice("xlsx", Buffer.from(await book.arrayBuffer())).text, /25\.00|12\.50/);
  await assert.rejects(getFile(engineering.id, quote.revision, "quote.xlsx", { role: "boss", waId: secondBoss }), { status: 404 });
  await action(engineering, { action: "review", version: quote.revision, decision: "approved", note: "Checked source and range." });
  const input = { action: "report", reportType: "survey", body: "Site scope", photos: [{ sourceId: imageId, caption: "Uncropped" }] };
  const report = await action(engineering, input);
  const reportPath = api(`/${engineering.id}/files/${report.revision}/survey.html`);
  const html = await fetch(reportPath, { headers: { Authorization: auth } }).then(res => res.text());
  assert.match(html, /Uncropped/);
  assert(html.includes(imageBytes.toString("base64")));
  assert.equal((await fetch(reportPath + "?view=print")).status, 401);
  const print = await fetch(reportPath + "?view=print", { headers: { Authorization: auth } });
  assert.equal(print.status, 200);
  assert.match(print.headers.get("content-security-policy") ?? "", /sandbox/);
  await action(engineering, { ...input, pdf: true }, 409);
  await action(engineering, { action: "site", recordType: "door_inspection", reference: "D-01",
    observations: "Door at level 2", sourceIds: [imageId] });
  await action(engineering, { action: "delivery", fileVersion: report.revision, filename: "survey.html",
    recipient: "Fixture recipient", channel: "WhatsApp", status: "reported_received" }, 400);
  const delivery = await action(engineering, { action: "delivery", fileVersion: report.revision, filename: "survey.html",
    recipient: "Fixture recipient", channel: "WhatsApp", status: "reported_received", sourceId: imageId });
  assert.equal(delivery.data.evidenceType, "manual");
  assert.equal(sends.length, 0, "Admin operations cannot send.");
  const family = await post(api(""), { title: "Household fixture", kind: "household" }, 201);
  const rules = await action(family, { action: "household", rules: [
    { id: "R1", text: "Wash cups", private: false }, { id: "P1", text: "PRIVATE-ONLY", private: true },
  ], menu: [{ meal: "Rice", date: "2026-12-16" }], shopping: [{ name: "Rice", budget: "10" }] });
  const downloaded = await fetch(api(`/${family.id}/files/${rules.revision}/staff-rules.html`), { headers: { Authorization: auth } });
  assert.doesNotMatch(await downloaded.text(), /PRIVATE-ONLY/);
  await action(family, { action: "translate", language: "bn" });
  assert.doesNotMatch(llmInputs.at(-1) ?? "", /PRIVATE-ONLY/);
  const translation = await action(family, { action: "translate", purpose: "menu", language: "tl" });
  assert.equal(translation.data.menu[0].meal, "Kanin");
  assert.doesNotMatch(llmInputs.at(-1) ?? "", /PRIVATE-ONLY/);
  const summary = await post(api(""), { title: "Meeting fixture", kind: "meeting" }, 201);
  await action(summary, { action: "meeting", notes: "Fixture meeting", actions: [{ id: "F1", action: "Review pricing" }] });
  const followUp = await action(summary, { action: "follow_up", actionId: "F1", status: "closed" });
  assert.equal(followUp.data.actions[0].status, "closed");
  await wa(boss, "wamid.demo.source", "Verified fixture source");
  await poll(() => llmInputs.some(text => text.includes("Verified fixture source")), "archived WhatsApp source");
  await poll(async () => (await pool.query(
    "SELECT 1 FROM agent_runs r JOIN messages m ON m.id=r.trigger_message_id WHERE m.wa_message_id=$1 AND r.status='replied' AND r.delivery_state='sent'",
    ["wamid.demo.source"])).rowCount===1, "confirmed source turn");
  await wa(boss, "wamid.demo.attach", "/demo add " + engineering.id, "wamid.demo.source");
  await poll(() => sends.some(item => item.to === boss && item.text?.body.startsWith("Saved source")), "quoted WhatsApp attachment");
  const attached = await caseView(engineering.id, { role: "boss", waId: boss });
  assert(attached.sources.some(item => item.message_id && item.name.endsWith(".txt")));
  await wa(boss, "wamid.demo.attach.again", "/demo add " + engineering.id, "wamid.demo.source");
  await poll(() => sends.some(item => item.to === boss && item.text?.body === "That message is already in this case."), "duplicate case attachment");
  assert.equal((await caseView(engineering.id, { role: "boss", waId: boss })).sources.length, attached.sources.length);
  await wa(boss, "wamid.demo.status", "/demo status " + engineering.id);
  await poll(() => sends.some(item => item.to === boss && item.text?.body.includes("Inspection fixture")), "authorized WhatsApp case command");
  await wa(boss, "wamid.demo.general", "Ordinary conversation after case status");
  await poll(() => llmInputs.some(text => text.includes("Ordinary conversation after case status")), "generic context");
  const normalPrompt = llmInputs.find(text => text.includes("Ordinary conversation after case status")) ?? "";
  assert.doesNotMatch(normalPrompt, /Inspection fixture|\/demo status/);
  await wa(customer, "wamid.demo.denied", "/demo status " + engineering.id);
  await poll(() => sends.some(item => item.to === customer && item.type === "text"), "ordinary WhatsApp turn");
  assert(!sends.some(item => item.to === customer && item.text?.body.includes("Inspection fixture")));
  await pool.query("DELETE FROM boss_numbers WHERE wa_id = $1", [boss]);
  await assert.rejects(caseView(engineering.id, { role: "boss", waId: boss }), { status: 404 });
  console.log("Demo smoke passed: cases, uploads, authorization, media drafts, Excel provenance, report files, review, household privacy, meeting, delivery evidence, and WhatsApp case routing.");
} finally {
  await app.close();
  mock.close();
  await pool.end();
  await rm(runDir, { recursive: true, force: true });
}
