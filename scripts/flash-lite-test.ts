import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {settings,flash,meter,base} from "./online/policy.ts";

test("a single explicit secret pins every configured QA mode to Flash Lite",()=>{
  for(const mode of ["flash","planner","release","benchmark","challenge"] as const){
    assert.throws(()=>settings(mode,{LLM_API_KEY:"other"}));
    const c=settings(mode,{YUNI_GEMINI_KEY:"fixture",LLM_MODEL:"other",LLM_BASE_URL:"https://example.invalid"});
    assert.deepEqual([c.model,c.key,c.transport],[flash,"fixture","native"]);
  }
  assert.throws(()=>settings("control" as never,{YUNI_GEMINI_KEY:"fixture"}));
});

test("only reviewed main workflows can access the production model secret",()=>{
  for(const file of ["deploy","online-qa"]){
    const source=readFileSync(".github/workflows/"+file+".yml","utf8");
    const jobs=source.split("\njobs:\n")[1].split(/(?=^  [a-z_-]+:\s*$)/mu);
    const gated=jobs.filter(job=>job.includes("secrets.YUNI_GEMINI_KEY"));
    assert.deepEqual(gated.map(job=>job.trim().split(":")[0]),file==="deploy"?["evaluate","deploy"]:["sample"]);
    for(const job of gated){
      assert.match(job,/^    if: github\.ref == 'refs\/heads\/main'$/m);
      assert.match(job,/^    environment: production$/m);
    }
    if(file==="deploy"){
      assert.ok(source.indexOf("umask 077")>source.indexOf("git reset --hard"));
      assert.ok(source.indexOf('umask "$original_umask"')>source.indexOf("set_kv YUNI_GEMINI_KEY"));
      assert.ok(source.indexOf('umask "$original_umask"')<source.indexOf("run_root bash deploy/deploy.sh"));
    }
    assert.match(source,/secrets\.YUNI_GEMINI_KEY/);
    const restricted=source.split("\n").filter(line=>line.includes("secrets.LLM_"));
    assert.deepEqual(restricted,file==="deploy"?[
      "          SG_KEY: ${{ needs.evaluate.outputs.mode == 'uat' && secrets.LLM_API_KEY || '' }}",
      "          SG_BASE: ${{ needs.evaluate.outputs.mode == 'uat' && secrets.LLM_BASE_URL || '' }}"
    ]:[]);
    if(file==="deploy"){
      assert.doesNotMatch(source.split("\n  deploy:\n")[0],/secrets\.LLM_/);
      assert.ok(source.includes("Require the approved Singapore text replay"));
      assert.ok(source.includes("set_kv YUNI_TEXT_PROVIDER gemini"));
    }
    const other=source.split("\n").filter(line=>!restricted.includes(line)).join("\n");
    assert.doesNotMatch(other,/secrets\.(?:YUNI_QA_|GEMINI_|LLM_|TRANSCRIBE_)|qa:control|gemini-4-hydrogen/);
  }
});

test("terminal status or sustained outage closes the QA request budget",async()=>{
  for(const [status,n,why] of [[402,1,"billing"],[401,1,"credential"],[403,1,"credential"],[429,1,"quota"],[503,3,"outage"]] as const){
    let count=0;
    const m=meter({key:"fixture",model:flash,transport:"compat",limit:100},async()=>{
      count++;
      return new Response("fixture",{status});
    },()=>({inputTokens:null,outputTokens:null}));
    const send=()=>m.guarded(base+"/chat/completions",{method:"POST",body:JSON.stringify({model:flash}),headers:{authorization:"Bearer fixture"}});
    for(let i=0;i<n;i++)await send();
    await assert.rejects(send);
    assert.deepEqual([count,m.stats.stop],[n,why]);
  }
});

test("locked production ignores legacy routes, media keys and stored transports",()=>{
  const run=spawnSync(process.execPath,["--input-type=module","-e",`
    import assert from "node:assert/strict";
    import {config} from "./src/config.ts";
    import {listRoutes,testRoute,enabledGeminiModel,officialGeminiApiKey,checkAllRoutes} from "./src/llm.ts";
    import {videoApiKey,VIDEO_MODEL} from "./src/integrations/gemini-video.ts";
    import {activeTranscribe,transcribeView} from "./src/transcribe.ts";
    import {geminiRouting,saveGeminiTransport} from "./src/gemini-routing.ts";
    import {pool} from "./src/db.ts";
    pool.query=()=>assert.fail("unexpected database route lookup");
    const model="gemini-3.5-flash-lite";
    const rows=await listRoutes();
    assert.equal(rows.length,1);
    const {MODEL_RATES}=await import("./src/usage.ts");
    const rate=MODEL_RATES.find(r=>r.model===model);
    assert.deepEqual([rate.inputPerMillionUsd,rate.outputPerMillionUsd],[0.30,2.50]);
    assert.equal(rows[0].model,model);
    assert.equal(rows[0].nativeGemini,true);
    assert.equal(await enabledGeminiModel(),model);
    assert.equal(await officialGeminiApiKey("other"),"fixture-unified");
    assert.equal(await videoApiKey(),"fixture-unified");
    assert.equal(VIDEO_MODEL,model);
    assert.equal(await activeTranscribe(),null);
    assert.equal((await transcribeView()).enabled,false);
    assert.equal((await geminiRouting()).locked,true);
    assert.equal(await saveGeminiTransport("compat"),false);
    assert.equal((await testRoute(13)).ok,false);
    const {createApp}=await import("./src/app.ts");
    const {once}=await import("node:events");
    const server=createApp(()=>assert.fail()).listen(0,"127.0.0.1");
    await once(server,"listening");
    try {
      const api="http://127.0.0.1:"+server.address().port+"/admin/api/";
      const Authorization="Basic "+Buffer.from("admin:fixture-admin").toString("base64");
      for(const path of ["models","transcribe","gemini-routing"]){
        assert.equal((await fetch(api+path)).status,401);
        const view=await fetch(api+path,{headers:{Authorization}});
        assert.equal(view.status,200);
        assert.doesNotMatch(await view.text(),/fixture-unified|legacy/);
      }
      for(const [method,path] of [["POST","models"],["POST","models/env"],["DELETE","models/7"],
        ["POST","transcribe"],["DELETE","transcribe"],["POST","gemini-routing"]]){
        assert.equal((await fetch(api+path,{method,headers:{Authorization}})).status,403);
        assert.equal((await fetch(api+path,{method,headers:{Authorization,"X-Requested-With":"yunimemory"}})).status,409);
      }
    }finally{server.close()}
    const calls=[];
    globalThis.fetch=async(url,init)=>{
      calls.push([String(url),new Headers(init.headers).get("x-goog-api-key")]);
      return new Response("{}",{status:402});
    };
    await checkAllRoutes();
    assert.deepEqual(calls,[["https://generativelanguage.googleapis.com/v1beta/models/"+model+":generateContent","fixture-unified"]]);
    assert.ok(!JSON.stringify(rows).includes("fixture-unified"));
    await pool.end();
  `],{encoding:"utf8",env:{ADMIN_PASSWORD:"fixture-admin",DATABASE_URL:"postgresql://127.0.0.1:1/postgres",YUNI_FLASH_LITE_ONLY:"true",YUNI_GEMINI_KEY:"fixture-unified",
    LLM_API_KEY:"legacy",LLM_MODEL:"legacy",LLM_BASE_URL:"https://example.invalid",GEMINI_VIDEO_API_KEY:"legacy",TRANSCRIBE_API_KEY:"legacy"}});
  assert.equal(run.status,0,run.stderr);
  const missing=spawnSync(process.execPath,["--input-type=module","-e",'import "./src/config.ts"'],{encoding:"utf8",
    env:{ADMIN_PASSWORD:"fixture-admin",DATABASE_URL:"postgresql://127.0.0.1:1/postgres",YUNI_FLASH_LITE_ONLY:"true",LLM_API_KEY:"legacy"}});
  assert.match(missing.stderr,/YUNI_GEMINI_KEY/);
});
