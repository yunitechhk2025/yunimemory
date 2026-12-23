import assert from "node:assert/strict";
import test from "node:test";
import {customerScenarios} from "./customer-scenarios.ts";
import {standaloneName} from "./reference/conversation/follow-up.ts";
import {customerQuestion,customerRequest} from "./reference/conversation/requirements.ts";

test("customer questions preserve the whole identity and the requested operation",()=>{
  const failures:string[]=[];
  for (const {text,person,kind} of customerScenarios()) {
    const request=customerRequest(text);
    const open=request ? undefined : customerQuestion(text);
    const name=request && "target" in request ? request.target : open?.target ?? standaloneName(text);
    const actual=request?.kind ?? (open?.status ? "status" : open && !open.overview ? "question" : "overview");
    if (actual!==kind || !person.names.some(n=>n.toLowerCase()===name?.toLowerCase())) {
      failures.push(JSON.stringify({text,name,kind,actual}));
    }
  }
  assert.deepEqual(failures,[]);
});
