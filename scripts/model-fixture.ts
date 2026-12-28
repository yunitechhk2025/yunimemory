import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import pg from "pg";
import {allowedModel} from "../src/model-policy.ts";

export async function evaluate(full:boolean){
  const admin=new URL(process.env.YUNI_TEST_DATABASE_URL??"");
  assert.equal(admin.protocol,"postgresql:");
  assert.equal(admin.hostname,"127.0.0.1");
  assert.equal(admin.search,"");
  assert.ok(process.env.LLM_API_KEY && process.env.LLM_BASE_URL && process.env.LLM_MODEL,"Configure a model for the isolated evaluation");
  assert.ok(allowedModel(process.env.LLM_MODEL,process.env.LLM_BASE_URL) &&
    process.env.LLM_MODEL.toLowerCase().startsWith("gemini-") &&
    process.env.LLM_BASE_URL.replace(/\/$/,"")==="https://generativelanguage.googleapis.com/v1beta/openai",
    "Release evaluation requires an official Gemini model and endpoint");
  const client=new pg.Client({connectionString:admin.toString()});
  const name="yuni_eval_"+randomBytes(8).toString("hex");
  await client.connect();
  try{
    await client.query("CREATE DATABASE "+name);
    try{
      Object.assign(process.env,{DATABASE_URL:new URL("/"+name,admin).toString(),ADMIN_PASSWORD:"fixture-only",
        WA_HUMAN_SOURCE:"linked",AGENT_HUMAN_HISTORY_LIMIT:"30"});
      const {applySchema,pool}=await import("../src/db.ts");
      try{
        await applySchema();
        if(full) await import("./model-conversations.ts");
        const {runPlans}=await import("./orchestrator-model.ts");
        await runPlans();
      }finally{if(!pool.ended) await pool.end()}
    }finally{await client.query("DROP DATABASE "+name)}
  }finally{await client.end()}
}
