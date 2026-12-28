import {memorySuite} from "./business/memory.ts";
import {holdoutSuite} from "./business/holdout.ts";
import {historySuite} from "./business/evidence.ts";
import {businessSuite} from "./business/suite.ts";
import assert from "node:assert/strict";
import {randomBytes,randomInt} from "node:crypto";
import {parseArgs} from "node:util";
import pg from "pg";
import {allowedModel} from "../src/model-policy.ts";
import {families,parseCode} from "./challenge/cases.ts";

const {values:args}=parseArgs({options:{evidence:{type:"string"},business:{type:"string"},offline:{type:"boolean"},rounds:{type:"string"},seed:{type:"string"},case:{type:"string"}}});
const replay=args.case && parseCode(args.case);
assert.ok(args.case===undefined || replay,"Invalid replay code");
const live=!args.offline;
if(args.evidence!==undefined) assert.ok(!live && ["history","holdout","memory","memory-chat","memory-analysis","memory-transfer"].includes(args.evidence) && !replay && !args.business && args.seed===undefined && args.rounds===undefined,"Evidence suites require --offline and run in full");
const offline=args.evidence?.startsWith("memory")?memorySuite(args.evidence):args.evidence==="holdout"?holdoutSuite():args.evidence?historySuite():undefined;
const suite=args.business===undefined?undefined:businessSuite(args.business);
if(suite) assert.ok(!replay,"Choose a single suite");
const rounds=offline?.tasks.length??Number(args.rounds??(suite || replay?1:live?4:families.length));
const seed=offline?1:Number(args.seed??(suite?1:live?randomInt(1_000_000):42));
assert.ok(Number.isInteger(rounds) && rounds>=1 && rounds<=(offline?.tasks.length??(suite && !live?100:families.length)) && (!replay || rounds===1),"Invalid round count");
assert.ok(Number.isInteger(seed) && seed>=0 && seed<1_000_000,"Invalid seed");
if(suite) assert.ok(seed>=1 && seed+rounds-1<=suite.tasks.length,"Choose existing business cases");
const url=new URL(process.env.YUNI_TEST_DATABASE_URL??"");
assert.ok(url.protocol==="postgresql:" && url.hostname==="127.0.0.1" && !url.search && !url.hash,
  "Use a disposable loopback YUNI_TEST_DATABASE_URL");
const {LLM_MODEL:model,LLM_BASE_URL:base,LLM_API_KEY:key}=process.env;
if (live) assert.ok(model && /^gemini-[a-z0-9.-]+$/iu.test(model) && key?.trim() &&
  base?.replace(/\/$/u,"")==="https://generativelanguage.googleapis.com/v1beta/openai" && allowedModel(model,base),
  "Configure the official Gemini evaluation environment");
const client=new pg.Client({connectionString:url.href});
const name="yuni_challenge_"+randomBytes(8).toString("hex");
await client.connect();
try {
  await client.query("CREATE DATABASE "+name);
  try {
    Object.assign(process.env,{
      DATABASE_URL:new URL("/"+name,url).href,ADMIN_PASSWORD:"fixture-only",WA_HUMAN_SOURCE:"linked",
      WA_AGENT_PHONE_NUMBER_ID:"challenge",WA_AGENT_ACCESS_TOKEN:"fixture",WA_AGENT_APP_SECRET:"fixture",
      WA_AGENT_VERIFY_TOKEN:"fixture",GRAPH_BASE_URL:"https://graph.invalid",GRAPH_API_VERSION:"",
      AGENT_HUMAN_HISTORY_LIMIT:"30",AGENT_SYSTEM_PROMPT_FILE:"./prompts/agent-system.md",
      ...(!live && {LLM_MODEL:"fixture",LLM_API_KEY:"fixture",LLM_BASE_URL:"https://planner.invalid"})
    });
    const {pool,applySchema}=await import("../src/db.ts");
    try {
      await applySchema();
      const {run}=await import("./challenge/run.ts");
      await run(live,seed,rounds,replay||undefined,suite,offline);
    } finally { await pool.end(); }
  } finally { await client.query("DROP DATABASE "+name+" WITH (FORCE)"); }
} finally { await client.end(); }
