import assert from "node:assert/strict";
import test from "node:test";
import { estimateTextTokens } from "../src/context-budget.ts";
import { excerpt, wikiContext, wikiTerms } from "../src/conversation/wiki.ts";

test("wiki finds mixed Chinese and English terms in a long message", () => {
  const terms = wikiTerms("請問Orchid取貨時間係幾時？");
  assert.ok(terms.includes("orchid"));
  assert.ok(terms.includes("取貨"));
  assert.ok(terms.includes("時間"));
  assert.ok(!terms.includes("請問"));
  assert.match(excerpt("舊消息".repeat(300)+"明天取貨",terms), /明天取貨/);
});

test("wiki keeps distinct subjects, removes repeats and fits whole JSON records", () => {
  const item = {ref:"B:1",time:"2026-12-22 10:00",speaker:"Boss wiki",kind:"published",
    topics:["Orchid"],excerpt:"Collect tomorrow"};
  const next = {...item,ref:"B:2",topics:["Rose"]};
  const entries = [item,{...item,ref:"B:3"},next];
  const context = wikiContext("Number B", entries, 900, 1000)!;
  assert.deepEqual(JSON.parse(context).evidence,[item,next]);
  const single = wikiContext("Number B",[item],900,1000)!;
  assert.equal(wikiContext("Number B",entries,estimateTextTokens(single),1000),single);
  assert.equal(wikiContext("Number B",entries,900,single.length),single);
  assert.equal(wikiContext("Number B",entries,1,1000),null);
});
