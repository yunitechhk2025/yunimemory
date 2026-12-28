import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {evaluationVersion} from "./version.ts";
import {mkdir,readFile,writeFile,rename} from "node:fs/promises";
import pg from "pg";
import {allowedModel} from "../../src/model-policy.ts";
import {hongKongNow} from "../../src/hk-time.ts";
import {timings,type Timing} from "../../src/diagnostics.ts";
import {scenarios} from "./cases.ts";
import {grade} from "./score.ts";
import {sampleIds} from "../online/pair.ts";
import {checks,record} from "../online/policy.ts";

export async function benchmark(pair:"flash"|undefined,beforeBatch:()=>Promise<void>){
  const admin=new URL(process.env.YUNI_TEST_DATABASE_URL??"");
  assert.equal(admin.protocol,"postgresql:");
  assert.equal(admin.hostname,"127.0.0.1");
  assert.equal(admin.search,"");
  const {LLM_MODEL:model,LLM_BASE_URL:base,LLM_API_KEY:key}=process.env;
  assert.ok(model?.startsWith("gemini-") && key && base?.replace(/\/$/,"")==="https://generativelanguage.googleapis.com/v1beta/openai" && allowedModel(model,base));
  const client=new pg.Client({connectionString:admin.href});
  const name="yuni_eval_"+randomBytes(8).toString("hex");
  const cases=scenarios();
  const sample=!!pair || process.argv.includes("--sample");
  const ids=new Set(sampleIds());
  const selected=cases.filter(row=>!sample || ids.has(row.id));
  const results:{id:string;ms:number;errors:string[];failed:boolean}[]=[];
  const out=pair?"data/qa/online/"+pair+"-progress.json":"data/qa/intelligence-"+(sample?"sample":"model")+".json";
  const version=await evaluationVersion();
  let started=new Date().toISOString();
  const interruptions:{id:string;ms:number;errors:string[];failed:boolean}[]=[];
  if(process.argv.includes("--resume")){
    const prior=JSON.parse(await readFile(out,"utf8"));
    assert.equal(prior.model,model);
    assert.equal(prior.version,version);
    assert.equal(prior.transport,process.env.GEMINI_TRANSPORT);
    assert.ok(Array.isArray(prior.results));
    const pending=new Set(selected.map(row=>row.id));
    started=prior.started;
    interruptions.push(...prior.interruptions??[]);
    for(const row of prior.results){
      assert.ok(pending.delete(row.id) && typeof row.failed==="boolean" && Array.isArray(row.errors) &&
        row.errors.every((v:unknown)=>typeof v==="string") && Number.isSafeInteger(row.ms) && row.ms>=0);
      if(row.failed && ["timeout","provider","network"].includes(row.errors[0])) interruptions.push(row);
      else {
        results.push(row);
        checks.push({id:row.id,outcome:row.failed?"invalid_output":row.errors.length?"mismatch":"pass",ms:row.ms,stages:[],restored:true});
      }
    }
  }
  const work=selected.filter(row=>!results.some(r=>r.id===row.id));
  const batch=sample?1:interruptions.length?5:8;
  await mkdir("data/qa",{recursive:true});
  await client.connect();
  try{
    await client.query("CREATE DATABASE "+name);
    try{
      Object.assign(process.env,{DATABASE_URL:new URL("/"+name,admin).href,ADMIN_PASSWORD:"fictional",WA_HUMAN_SOURCE:"linked"});
      const {applySchema,pool}=await import("../../src/db.ts");
      try{
        await applySchema();
        const {planTurn}=await import("../../src/intelligence/model.ts");
        for(let i=0;i<work.length;i+=batch){
          await beforeBatch();
          await Promise.all(work.slice(i,i+batch).map(async row=>{
            const {id,question,focus,category}=row;
            const before=performance.now(),today=hongKongNow().date;
            const stages:Timing[]=[];
            let errors:string[],failed=false;
            try{
              const p=await timings.run(stages,()=>planTurn(question,focus,{preview:false,customerAccess:category!=="Permissions",preferences:[],learnedStyles:[],recent:[]},async()=>true));
              errors=grade(row,p,today).map(e=>e.split("=")[0]);
            }catch{
              failed=true;
              errors=[stages.at(-1)?.reason??"no result"];
            }
            const ms=Math.round(performance.now()-before);
            record(id,!failed && errors.length===0,ms,stages,failed);
            results.push({id,ms,errors,failed});
          }));
          const sorted=results.toSorted((a,b)=>a.id.localeCompare(b.id));
          await writeFile(out+".tmp",JSON.stringify({version,started,model,transport:process.env.GEMINI_TRANSPORT,interruptions,results:sorted}));
          await rename(out+".tmp",out);
          console.log(results.length,"evaluated,",results.filter(x=>!x.errors.length).length,"matched,",results.filter(x=>x.failed).length,"unavailable");
          if(!sample && results.slice(-batch).every(x=>x.failed && ["timeout","provider","network"].includes(x.errors[0])) && results.length>=batch) throw Error("Provider unavailable");
        }
      }finally{await pool.end()}
    }finally{await client.query("DROP DATABASE "+name)}
  }finally{await client.end()}
  if(results.some(x=>x.errors.length)) process.exitCode=1;
}
