import {plainWhatsApp} from "../src/plain-whatsapp.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync,readdirSync} from "node:fs";
process.env.DATABASE_URL="postgresql://127.0.0.1:1/test";
const {decode,includesFacts,dates}=await import("../src/intelligence/model.ts");

test("only the shared planner can route natural-language boss and admin turns",()=>{
  for(const path of ["admin/agent-chat.ts","conversation/agent.ts",...readdirSync("src/intelligence").map(p=>"intelligence/"+p)]){
    const source=readFileSync("src/"+path,"utf8");
    assert.doesNotMatch(source,/\b(assistantIntent|systemIntent|customerQuestion|archiveCommand|activityFollowUp|phrase|replyPreferences|ruleLanguage|falseDenial|semanticCandidate|reviewOnly)\s*\(/u,path);
    assert.doesNotMatch(source,/\.(?:test|exec)\(\s*(?:question|text|original|input)\b|\b(?:question|text|original|input)\.(?:match|startsWith|endsWith|search)\(|\b(?:reply|answer|response)\s*[:=]\s*["'`][^"'`]+/u,path);
    if(path.startsWith("admin/")||path.startsWith("conversation/"))assert.match(source,/orchestrate\(/u);
  }
  for(const file of readdirSync("src",{recursive:true,encoding:"utf8"})){
    if(file.endsWith(".ts"))assert.doesNotMatch(readFileSync("src/"+file,"utf8"),/scripts\/reference/u);
  }
});
test("model choices cannot invent contacts, grant authority or expand the plan schema",()=>{
  const base={action:"contact",language:"simplified"};
  const plan=(overrides:object)=>decode({...base,...overrides},"看看 Avery 的情况","2024-03-06");
  assert.equal(plan({target:"Avery"})?.target,"Avery");
  for(const item of [{target:"Robin"},{target:"Avery",previous:true},{quote:"常用中文"},{sender:"me"},{id:"1e2"},{minute:1440},{period:"unknown"},{period:{start:"2024-02-30",end:"2024-03-05"}},{action:"sql"},{write:"yes"}]){
    assert.equal(plan(item),undefined);
  }
  assert.deepEqual(dates("lastMonth","2024-03-06"),{start:"2024-02-01",end:"2024-02-29"});
  assert.deepEqual(dates("yesterday","2024-03-01"),{start:"2024-02-29",end:"2024-02-29"});
});
test("contact references and larger numbers cannot satisfy a missing count",()=>{
  assert(!includesFacts("{C1} 10",["1"]));
  assert(!includesFacts("1",["{C1}","1"]));
  assert(includesFacts("{C1} 1",["{C1}","1"]));
});

test("private source labels keep simplified Chinese in simplified replies",()=>{
  assert.equal(plainWhatsApp("Number A 和 Number B",true),"客户对话 和 与 Yuni 的对话");
});
