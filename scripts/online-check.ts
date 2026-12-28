import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync,symlinkSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

const fixture=mkdtempSync(join(tmpdir(),"yuni-online-fixture-"));
try{
  for(const dir of ["src","scripts","prompts","db"]) symlinkSync(join(process.cwd(),dir),join(fixture,dir));
  for(const [mode,status] of [["flash",429],["release",402],["release",429],["release",0],["flash",503],["benchmark",200],["benchmark",0]] as const){
    const result=spawnSync(process.execPath,["--input-type=module","-e",`
      process.argv[2]=process.env.MODE;
      const status=Number(process.env.STATUS);
      if(process.env.MODE==="benchmark") process.argv.push("--sample");
      if(status===0) process.argv.push("--resume");
      if(process.env.MODE==="flash"){
        let t=Date.now()+status*100000;
        Date.now=()=>t+=6000;
      }
      let calls=0;
      globalThis.fetch=async(url,init)=>{
        calls++;
        if(status!==200) return new Response("PRIVATE_CANARY",{status:status||429});
        const content=JSON.stringify(calls===2 || calls===3?{}:{action:"chat",period:"all",language:"english"});
        return Response.json({choices:[{message:{role:"assistant",content},finish_reason:"stop"}],
          usage:{prompt_tokens:8,total_tokens:11}});
      };
      await import("./scripts/online/run.ts");
      if(!(await import("./src/config.ts")).flashLiteOnly)throw Error("QA route was not locked");
    `],{cwd:fixture,encoding:"utf8",env:{MODE:mode,STATUS:String(status),YUNI_TEST_DATABASE_URL:process.env.YUNI_TEST_DATABASE_URL,
      YUNI_QA_TRANSPORT:mode==="benchmark"?"compat":"native",YUNI_GEMINI_KEY:"qa-fixture"}});
    assert.equal(result.status,1);
    const json=readFileSync(join(fixture,"data/qa/online/"+mode+".json"),"utf8");
    assert.doesNotMatch(json+result.stdout+result.stderr,/PRIVATE_CANARY|qa-fixture|QA route was not locked/);
    const r=JSON.parse(json);
    assert.equal(r.model,"gemini-3.5-flash-lite");
    assert.equal(new Set(r.checks.map((c:{id:string})=>c.id)).size,r.checks.length);
    if(mode==="benchmark"){
      assert.equal(r.complete,true);
      assert.equal(r.checks.length,50);
      assert.equal(r.counts.invalid_output,1);
      assert.equal(r.attempts,status===200?51:0);
      assert.equal(r.restored,status===200?0:50);
      assert.equal(r.input,status===200?408:0);
      assert.equal(r.output,status===200?153:0);
    }else{
      assert.equal(r.stop,status===429 || status===0?"quota":status===402?"billing":"outage");
      assert.equal(r.attempts,status===503?3:1);
      assert.equal(r.complete,false);
      if(mode==="release"){
        assert.equal(r.checks.length,51);
        assert.equal(r.counts.blocked,50);
        assert.equal(r.checks[0].outcome,status===402?"provider":"quota");
        assert.equal(r.totalAttempts,status===0?2:1);
        assert.equal(r.previousAttempts,status===0?1:0);
        assert.equal(r.checks.find((c:{id:string})=>c.id==="recalls the actual request").outcome,"blocked");
      }
    }
  }
  console.log("Flash Lite isolation, quota, billing, outage, dependent turns and resumed sample checks passed");
}finally{rmSync(fixture,{recursive:true,force:true})}
