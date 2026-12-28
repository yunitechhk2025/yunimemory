import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync,symlinkSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

const fixture=mkdtempSync(join(tmpdir(),"yuni-online-fixture-"));
try{
  for(const dir of ["src","scripts","prompts","db"]) symlinkSync(join(process.cwd(),dir),join(fixture,dir));
  for(const mode of ["flash","control","release"]){
    const result=spawnSync(process.execPath,["--input-type=module","-e",`
      process.argv[2]=process.env.MODE;
      let calls=0;
      globalThis.fetch=async(url,init)=>{
        calls++;
        if(process.env.MODE!=="control") return new Response("PRIVATE_CANARY",{status:429});
        const content=JSON.stringify(calls===2 || calls===3?{}:{action:"chat",period:"all",language:"english"});
        return Response.json({choices:[{message:{role:"assistant",content},finish_reason:"stop"}],
          usage:{prompt_tokens:8,total_tokens:11}});
      };
      await import("./scripts/online/run.ts");
    `],{cwd:fixture,encoding:"utf8",env:{MODE:mode,YUNI_TEST_DATABASE_URL:process.env.YUNI_TEST_DATABASE_URL,
      YUNI_QA_TRANSPORT:mode==="control"?"compat":"native",YUNI_QA_FREE_KEY:"qa-free",YUNI_QA_RELEASE_KEY:"qa-release"}});
    assert.equal(result.status,1);
    const json=readFileSync(join(fixture,"data/qa/online/"+mode+".json"),"utf8");
    assert.doesNotMatch(json+result.stdout+result.stderr,/PRIVATE_CANARY|qa-free|qa-release/);
    const r=JSON.parse(json);
    if(mode==="control"){
      assert.equal(r.complete,true);
      assert.equal(r.checks.length,50);
      assert.equal(r.counts.invalid_output,1);
      assert.equal(r.attempts,51);
      assert.equal(r.input,408);
      assert.equal(r.output,153);
    }else{
      assert.equal(r.stop,"quota");
      assert.equal(r.attempts,1);
      assert.equal(r.complete,false);
      if(mode==="release"){
        assert.equal(r.checks.length,51);
        assert.equal(r.checks.find((c:{id:string})=>c.id==="recalls the actual request").outcome,"blocked");
      }
    }
  }
  console.log("Online QA isolation, quota stop, dependent turns and 50-case continuation passed with intercepted requests");
}finally{rmSync(fixture,{recursive:true,force:true})}
