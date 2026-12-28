import assert from "node:assert/strict";
import {mkdtemp,mkdir,writeFile,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import test from "node:test";
import {fingerprint,evaluationVersion} from "./intelligence/version.ts";

test("checkpoints cover inputs, route and grading while excluding outputs and local credentials",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"yuni-version-"));
  try{
    for(const child of ["src/admin","prompts","db","scripts/business"]) await mkdir(join(dir,child),{recursive:true});
    const files=["src/reader.ts","prompts/x.md","db/schema.sql","package.json","package-lock.json","scripts/business/fixture.json","scripts/grade.ts"];
    const set=(name:string,value:string)=>writeFile(join(dir,name),value);
    for(const path of files) await set(path,"v1");
    const original=await evaluationVersion(dir,"native"),runtime=await fingerprint(dir);
    for(const path of files){
      await set(path,"v2");
      assert.notEqual(await evaluationVersion(dir,"native"),original,path);
      assert.equal(await fingerprint(dir)===runtime,path.startsWith("scripts/"));
      await set(path,"v1");
    }
    await set(".env","ignored");
    await set("src/admin/intelligence.json","generated");
    assert.equal(await evaluationVersion(dir,"native"),original);
    assert.notEqual(await evaluationVersion(dir,"compat"),original);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
