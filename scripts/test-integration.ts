import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";

const id = randomBytes(6).toString("hex");
const databaseNames = [`yuni_demo_test_${id}`, `yuni_simulate_test_${id}`, `yuni_learning_test_${id}`, `yuni_brief_test_${id}`, `yuni_activity_test_${id}`, `yuni_ai_test_${id}`, `yuni_simulate_test_live_${id}`, `yuni_speed_test_${id}`, `yuni_workflow_test_${id}`] as const;
const databases: string[] = [];
const work = await mkdtemp(join(tmpdir(), "yuni-integration-"));
const localDatabase = process.env.YUNI_TEST_DATABASE_URL;
const container = `yuni-integration-${id}`;
let dockerStarted = false;
let client: pg.Client | undefined;

function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

async function connect(url: URL): Promise<pg.Client> {
  for (let i = 0; ; i++) {
    const candidate = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 1000 });
    try {
      await candidate.connect();
      return candidate;
    } catch (error) {
      await candidate.end();
      if (i >= 59) throw error;
      await delay(500);
    }
  }
}

async function run(script: string, variables: NodeJS.ProcessEnv, args: string[] = []): Promise<void> {
  const child = spawn(process.execPath, [script, ...args], {
    env: { PATH: process.env.PATH, LLM_MODEL:"gemini-fixture", ...variables },
    stdio: "inherit",
  });
  const [code, signal] = await once(child, "exit");
  assert.equal(code, 0, `${script} exited with ${signal ?? code}`);
}

try {
  let database: URL;
  if (localDatabase) {
    database = new URL(localDatabase);
    assert.equal(database.protocol, "postgresql:", "Use a postgresql:// URL for a disposable local test server");
    assert.equal(database.hostname, "127.0.0.1", "Only a loopback test database is supported");
    assert.equal(database.search, "", "The test database URL cannot override connection parameters");
  } else {
    docker("run", "--detach", "--rm", "--name", container, "--publish", "127.0.0.1::5432",
      "--env", "POSTGRES_USER=yuni_test", "--env", "POSTGRES_PASSWORD=yuni_test", "postgres:17");
    dockerStarted = true;
    const hostPort = docker("port", container, "5432/tcp");
    database = new URL(`postgresql://yuni_test:yuni_test@${hostPort}/postgres`);
  }

  client = await connect(database);
  for (const name of databaseNames) {
    await client.query(`CREATE DATABASE "${name}"`);
    databases.push(name);
  }
  const urlFor = (name: string) => new URL("/" + name, database).toString();

  await run("scripts/challenge.ts",{YUNI_TEST_DATABASE_URL:database.href},["--offline"]);
  for(const suite of ["original","unseen"])
    await run("scripts/challenge.ts",{YUNI_TEST_DATABASE_URL:database.href},["--offline","--business="+suite,"--rounds=100"]);
  for(const suite of ["history","holdout","memory","memory-chat","memory-analysis","memory-transfer"])
    await run("scripts/challenge.ts",{YUNI_TEST_DATABASE_URL:database.href},["--offline","--evidence="+suite]);
  await run("scripts/online-check.ts",{YUNI_TEST_DATABASE_URL:database.toString()});
  await run("scripts/intelligence/workflow.ts",{DATABASE_URL:urlFor(databaseNames[8])});
  const learning = { DATABASE_URL:urlFor(databaseNames[2]), WA_AGENT_PHONE_NUMBER_ID:"learning-test",
    WA_AGENT_VERIFY_TOKEN:"fixture", WA_AGENT_APP_SECRET:"fixture" };
  await run("scripts/speed-check.ts",{...learning,DATABASE_URL:urlFor(databaseNames[7]),WA_AGENT_ACCESS_TOKEN:"fixture",ADMIN_PASSWORD:"fixture-admin"});
  await run("scripts/orchestrator-check.ts",{...learning,DATABASE_URL:urlFor(databaseNames[5]),WA_AGENT_ACCESS_TOKEN:"fixture",ADMIN_PASSWORD:"fixture-admin"});
  await run("scripts/activity-check.ts",{...learning,DATABASE_URL:urlFor(databaseNames[4]),WA_AGENT_ACCESS_TOKEN:"fixture",ADMIN_PASSWORD:"fixture-admin"});
  await run("scripts/brief-language-check.ts",{...learning,DATABASE_URL:urlFor(databaseNames[3]),WA_AGENT_ACCESS_TOKEN:"fixture",LLM_API_KEY:"fixture",LLM_BASE_URL:"http://127.0.0.1:1"});
  await run("scripts/gemini-video-key-check.ts", { ...learning, NODE_ENV: "test", GEMINI_VIDEO_REUSE_KEY: "true" });
  await run("scripts/reply-preferences-check.ts", learning);
  await run("scripts/learning-check.ts", learning);
  await run("scripts/delivery-check.ts", learning);
  await run("scripts/execution-check.ts", learning);
  await run("scripts/number-a-check.ts", { ...learning, ADMIN_PASSWORD:"fixture-admin",
    MEDIA_DIR:join(work,"linked-media"), LINKED_AUTH_DIR:join(work,"linked-auth"), WA_HUMAN_PHONE_NUMBER_ID:"former", WA_HUMAN_VERIFY_TOKEN:"fixture", WA_HUMAN_APP_SECRET:"fixture" });
  await run("scripts/boss-wiki-check.ts", { ...learning, ADMIN_PASSWORD:"fixture-admin" });
  await run("scripts/customer-status-check.ts", { ...learning, ADMIN_PASSWORD:"fixture-admin" });
  await run("scripts/demo-cases-smoke.ts", { YUNI_DEMO_TEST_DATABASE_URL: urlFor(databaseNames[0]) });
  for(const reference of [false,true]){
    console.log(reference?"Historical comparison using frozen handlers":"Current two-number simulation");
    await run("scripts/simulate.ts", {
    YUNI_SIM_REFERENCE:reference?"1":"0",
    DATABASE_URL: urlFor(databaseNames[reference?1:6]), YUNI_SIM_START_APP: "1",
    MEDIA_DIR: join(work, "media"), ADMIN_PASSWORD: "fixture-admin",
    LLM_API_KEY: "fixture-model", TRANSCRIBE_API_KEY: "fixture-speech", GEMINI_VIDEO_API_KEY: "fixture-video",
    WA_HUMAN_SOURCE: "cloud", WA_HUMAN_PHONE_NUMBER_ID: "fixture-human", WA_HUMAN_APP_SECRET: reference?"fixture-agent-secret":"fixture-human-secret",
    WA_HUMAN_VERIFY_TOKEN: "fixture-human-verify", WA_HUMAN_ACCESS_TOKEN: "fixture-human-token",
    WA_AGENT_PHONE_NUMBER_ID: "fixture-agent", WA_AGENT_APP_SECRET: "fixture-agent-secret",
    WA_AGENT_VERIFY_TOKEN: "fixture-agent-verify", WA_AGENT_ACCESS_TOKEN: "fixture-agent-token",
  });
  }
} finally {
  try {
    if (client) {
      try {
        for (const name of databases) await client.query(`DROP DATABASE "${name}" WITH (FORCE)`);
      } finally {
        await client.end();
      }
    }
  } finally {
    try {
      if (dockerStarted) docker("rm", "--force", container);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
}
