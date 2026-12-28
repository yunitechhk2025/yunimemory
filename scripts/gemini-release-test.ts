import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {readFileSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import test from "node:test";
import {allowedModel} from "../src/model-policy.ts";

test("release checks reject disallowed models before opening a database or requesting a completion",()=>{
  for(const model of ["vendor/Qwen3","QWEN-plus","%71wen","gemini-qwen","通義千問"]){
    assert.equal(allowedModel(model,"https://example.invalid"),false);
  }
  const run=spawnSync(process.execPath,["--input-type=module","-e",'import {evaluate} from "./scripts/model-fixture.ts"; await evaluate(true)'],{encoding:"utf8",env:{
    YUNI_TEST_DATABASE_URL:"postgresql://127.0.0.1:1/postgres",LLM_BASE_URL:"https://generativelanguage.googleapis.com/v1beta/openai",
    LLM_API_KEY:"fixture",LLM_MODEL:"qwen4-max",
  }});
  assert.notEqual(run.status,0);
  assert.match(run.stderr,/requires an official Gemini/);
  const workflow=readFileSync(".github/workflows/deploy.yml","utf8");
  assert.doesNotMatch(workflow.split("\n  deploy:\n")[0],/secrets\.LLM_/);
  assert.ok(workflow.indexOf("npm run test:model:release")>0 && workflow.indexOf("npm run test:model:release")<workflow.indexOf("git reset --hard"));
});

test("an absent release key blocks evaluation even with a configured app credential",()=>{
  const run=spawnSync(process.execPath,["scripts/online/run.ts","release"],{encoding:"utf8",env:{
    LLM_API_KEY:"PRIVATE_CANARY",GEMINI_API_KEY:"PRIVATE_CANARY",YUNI_QA_FREE_KEY:"PRIVATE_CANARY",
    YUNI_TEST_DATABASE_URL:"postgresql://127.0.0.1:1/postgres"
  }});
  assert.notEqual(run.status,0);
  assert.match(run.stderr,/YUNI_GEMINI_KEY is required/);
  assert.doesNotMatch(run.stdout+run.stderr,/PRIVATE_CANARY|ECONNREFUSED/);
});

test("release teardown waits for closing evaluation connections without terminating sessions",()=>{
  const fixture=readFileSync("scripts/model-fixture.ts","utf8");
  const close=fixture.indexOf("await pool.end()");
  assert.ok(close>0 && fixture.indexOf('await client.query("DROP DATABASE "+name)')>close);
  assert.doesNotMatch(fixture,/\bFORCE\b|pg_terminate_backend/i);
});

test("disposable QA databases close normally across all entry points",()=>{
  for(const file of ["scripts/model-fixture.ts","scripts/challenge.ts","scripts/intelligence/provider.ts","scripts/test-integration.ts"]){
    const source=readFileSync(file,"utf8");
    assert.doesNotMatch(source,/WITH\s*\(\s*FORCE\s*\)|pg_terminate_backend/i,file);
    const drop=source.indexOf("DROP DATABASE");
    assert.ok(drop>0,file);
    if(file!=="scripts/test-integration.ts"){
      const end=source.indexOf("await pool.end()");
      assert.ok(end>0 && end<drop,file);
    }
  }
});

test("invalid release configuration cannot erase the previous provider report",()=>{
  const cwd=mkdtempSync(join(tmpdir(),"yuni-preserve-"));
  try{
    const file=join(cwd,"data/qa/online/release.json");
    mkdirSync(join(cwd,"data/qa/online"),{recursive:true});
    writeFileSync(file,"previous");
    const run=spawnSync(process.execPath,[resolve("scripts/online/run.ts"),"release"],{cwd,encoding:"utf8",env:{}});
    assert.notEqual(run.status,0);
    assert.match(run.stderr,/YUNI_GEMINI_KEY is required/);
    assert.equal(readFileSync(file,"utf8"),"previous");
  }finally{rmSync(cwd,{recursive:true,force:true})}
});
