import assert from "node:assert/strict";
import {flash,hydrogen,type Result} from "./policy.ts";
import {scenarios} from "../intelligence/cases.ts";

export const sampleIds=()=>scenarios().filter((_,i)=>i%10===Math.floor(i/10)%10).map(row=>row.id);
type Sample={version:string;model:string;transport:string;complete:boolean;day:string;checks:Result[];
  responseMs:number[];attempts:number;unknownUsage:number;measuredListUsd:number|null;waitingMs:number;elapsedMs:number};
export function compare(a:Sample,b:Sample){
  assert.ok(a.complete && b.complete && a.model===flash && b.model===hydrogen,"Two complete samples required");
  assert.ok(a.version && a.version===b.version && a.day && a.day===b.day && a.transport===b.transport,
    "Use the same version, Hong Kong date and API transport");
  const ids=sampleIds();
  function totals(s:Sample){
    assert.deepEqual(s.checks.map(r=>r.id),ids);
    const matched=s.checks.filter(r=>r.outcome==="pass").length;
    const different=s.checks.filter(r=>r.outcome==="mismatch").length;
    const latency=[...s.responseMs].sort((a,b)=>a-b);
    return {model:s.model,matched,different,unverified:ids.length-matched-different,
      attempts:s.attempts,elapsedMs:s.elapsedMs,waitingMs:s.waitingMs,
      httpP50Ms:latency[Math.floor(latency.length/2)]??null,
      unknownUsage:s.unknownUsage,measuredListUsd:s.measuredListUsd};
  }
  return {version:a.version,day:a.day,transport:a.transport,flash:totals(a),hydrogen:totals(b),
    rows:ids.map((id,i)=>({id,flash:a.checks[i].outcome,hydrogen:b.checks[i].outcome}))};
}
