import assert from "node:assert/strict";
import test from "node:test";
import {syncBuiltinESMExports} from "node:module";
import crypto from "node:crypto";
import {redactSensitive} from "../src/sensitive.ts";

process.env.DATABASE_URL="postgresql://127.0.0.1:1/test";
const {pool}=await import("../src/db.ts");
const {createCase}=await import("../src/cases/service.ts");

test("new case IDs survive screened WhatsApp commands without exempting sensitive text",async t=>{
  const collision="aeca27ab-b260-4054-995f-4ad8c24015f2";
  const safe="affcdefa-bdef-4aef-9fee-efbcafeaddaa";
  assert.notEqual(redactSensitive(collision),collision);
  let calls=0;
  const generator=t.mock.method(crypto,"randomUUID",()=>++calls%2?collision:safe);
  syncBuiltinESMExports();
  t.after(()=>{generator.mock.restore();syncBuiltinESMExports()});
  t.mock.method(pool,"query",async(_sql:string,args:string[])=>({rows:[{id:args[0]}]}));
  for(const actor of [{role:"admin"},{role:"boss",waId:"12025550111"}] as const){
    const result=await createCase(actor,{kind:"meeting",title:"Workshop"});
    for(const command of ["add","status"]){
      const text="/demo "+command+" "+result.id;
      assert.equal(redactSensitive(text),text);
      assert.equal(redactSensitive(text+" A123456(7)"),text+" [ID REMOVED]");
    }
  }
  assert.equal(calls,4);
});
