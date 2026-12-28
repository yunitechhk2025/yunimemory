import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import {integrationLanes,runLanes} from "./integration-lanes.ts";

const stop=new AbortController();
const cancel=()=>stop.abort(new Error("Integration run interrupted"));
process.once("SIGINT",cancel);
process.once("SIGTERM",cancel);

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
  const terminate=()=>child.kill("SIGTERM");
  stop.signal.addEventListener("abort",terminate,{once:true});
  const [code, signal] = await once(child, "close").finally(()=>stop.signal.removeEventListener("abort",terminate));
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

  await mkdir("data/qa",{recursive:true});
  const lanes=integrationLanes(database.href,databaseNames.map(urlFor),work);
  await runLanes(lanes,async ({script,env,args})=>{
    const label=[script,...args,env.YUNI_SIM_REFERENCE].filter(Boolean).join(" ");
    const start=performance.now();
    await run(script,env,args);
    console.log("Passed",label,Math.round(performance.now()-start),"ms");
  },stop.signal);
} finally {
  try {
    if (client) {
      try {
        for (const name of databases) await client.query(`DROP DATABASE "${name}"`);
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
