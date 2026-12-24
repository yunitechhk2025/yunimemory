import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {allowedModel} from "../src/model-policy.ts";

test("release checks reject disallowed models before opening a database or requesting a completion",()=>{
  for(const model of ["vendor/Qwen3","QWEN-plus","%71wen","gemini-qwen","通義千問"]){
    assert.equal(allowedModel(model,"https://example.invalid"),false);
  }
  const run=spawnSync(process.execPath,["scripts/model-fixture.ts"],{encoding:"utf8",env:{
    YUNI_TEST_DATABASE_URL:"postgresql://127.0.0.1:1/postgres",LLM_BASE_URL:"https://generativelanguage.googleapis.com/v1beta/openai",
    LLM_API_KEY:"fixture",LLM_MODEL:"qwen4-max",
  }});
  assert.notEqual(run.status,0);
  assert.match(run.stderr,/requires an official Gemini/);
  const workflow=readFileSync(".github/workflows/deploy.yml","utf8");
  assert.doesNotMatch(workflow,/secrets\.LLM_/);
  assert.ok(workflow.indexOf("evaluate-gemini.sh")>0 && workflow.indexOf("evaluate-gemini.sh")<workflow.indexOf("git reset --hard"));
});

test("host evaluation passes only the selected route through stdin and stops on failure with mocked containers",()=>{
  const work=mkdtempSync(join(tmpdir(),"yuni-gate-"));
  try{
    mkdirSync(join(work,"src"));
    mkdirSync(join(work,"scripts"));
    writeFileSync(join(work,"src/db.ts"),`
      import assert from "node:assert/strict";
      export const pool={
        async query(sql,params){
          assert.match(sql,/WHERE enabled/);
          assert.deepEqual(params,["/","https://generativelanguage.googleapis.com/v1beta/openai","gemini-%","gemini_compat"]);
          return {rows:process.env.MODE==="absent"?[]:[{model:"gemini-fixture",compat:process.env.MODE==="compat"?1:0,api_key:"PRIVATE_CANARY"}]};
        },
        async end(){}
      };`);
    writeFileSync(join(work,"scripts/model-fixture.ts"),`
      import assert from "node:assert/strict";
      const env=process.env;
      assert.equal(env.LLM_MODEL,"gemini-fixture");
      assert.equal(env.GEMINI_TRANSPORT,env.MODE==="compat"?"compat":"native");
      assert.ok(env.LLM_API_KEY==="PRIVATE_CANARY");
      assert.equal(env.LLM_BASE_URL,"https://generativelanguage.googleapis.com/v1beta/openai");
      if(env.MODE==="failed")process.exitCode=1;
      console.log("evaluated");`);
    writeFileSync(join(work,"docker"),`#!/bin/bash
set -eu
case "$1" in
  build) echo fixture-image ;;
  exec) exit 0 ;;
  rm) echo "$MODE" > cleaned ;;
  compose) node --input-type=module -e "\${!#}" ;;
  run)
    if [[ "$2" == "--detach" ]]; then echo fixture-db; exit 0; fi
    [[ "$*" == *"container:fixture-db"* && "$*" != *"PRIVATE_CANARY"* ]]
    node --input-type=module -e "\${!#}" ;;
  *) exit 2 ;;
esac
`,{mode:0o700});
    for(const mode of ["success","compat","absent","failed"]){
      const run=spawnSync("bash",[join(process.cwd(),"deploy/evaluate-gemini.sh"),work],{
        cwd:work,encoding:"utf8",env:{PATH:work+":"+process.env.PATH,MODE:mode}});
      assert.doesNotMatch(run.stdout+run.stderr,/PRIVATE_CANARY/);
      assert.equal(readFileSync(join(work,"cleaned"),"utf8").trim(),mode);
      assert.equal(run.stdout.includes("evaluated"),mode!=="absent");
      assert.equal(run.status===0,mode==="success" || mode==="compat");
    }
  }finally{rmSync(work,{recursive:true,force:true})}
});

test("release teardown waits for closing evaluation connections without terminating sessions",()=>{
  const fixture=readFileSync("scripts/model-fixture.ts","utf8");
  const close=fixture.indexOf("await pool.end()");
  assert.ok(close>0 && fixture.indexOf('await client.query("DROP DATABASE "+name)')>close);
  assert.doesNotMatch(fixture,/\bFORCE\b|pg_terminate_backend/i);
});
