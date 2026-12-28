import test from "node:test";
import assert from "node:assert/strict";
import {matchesOverview} from "./online/overview.ts";

test("release overview requires every distinct label on its own line in activity order",()=>{
  const scope={kind:"activity",report:"list",filter:"all",count:false,chinese:true,language:"simplified",total:9,shown:9,offset:0} as const;
  const original=["Avery","Robin","Max","June","Ira","Juneau","Ellis","Sam","Chris"];
  const rows=[0,2,3,4,5,6,7,1,8].map(i=>original[i]+" …"+(1100+i));
  const answer=(labels:string[])=>["共 9 位客户",...labels].join("\n");
  assert.ok(matchesOverview(answer(rows),scope));
  for(const wrong of [rows.slice(0,8),rows.toReversed(),[...rows,rows[0]],rows.with(8,rows[0]),[rows.join("、")]])
    assert.equal(matchesOverview(answer(wrong),scope),false);
  for(const patch of [{shown:8},{total:10},{offset:1},{period:{start:"2024-03-05",end:"2024-03-06"}}])
    assert.equal(matchesOverview(answer(rows),{...scope,...patch}),false);
});
