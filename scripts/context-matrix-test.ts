import test from "node:test";
import assert from "node:assert/strict";
import {mkdir,writeFile} from "node:fs/promises";
import {periods} from "./fictional-archive.ts";
import {previousFocus,rememberDelivered,startFocus,takeFocus} from "../src/conversation/follow-up.ts";
import type {Activity} from "../src/conversation/activity.ts";

process.env.DATABASE_URL="postgresql://127.0.0.1:1/unused";
const {decode}=await import("../src/intelligence/model.ts");
const {groupGoal}=await import("../src/intelligence/evidence.ts");
const tasks=[
  ["volume","谁聊得最多"],["importance","谁最重要"],["risk","谁的联系减少了"],["count","一共有多少客户"],
  ["list","有哪些客户"],["response","我们多久回复"],["complaints","有哪些投诉"],["needs","有什么需求"],
  ["promises","我们承诺了什么"],["opportunity","有哪些销售机会"]
] as const;
const filters=[
  ["all","全部客户"],["waiting","等我们回复的客户"],["inbound","主动发过消息的客户"],
  ["outbound","我们联系过的客户"],["both","双向交流过的客户"]
] as const;
const windows=[
  ["today","今天","今日","today"],["yesterday","昨天","尋日","yesterday"],
  ["week","本周","今個星期","this week"],["lastWeek","上周","上個星期","last week"],
  ["month","本月","今個月","this month"],["lastMonth","上月","上個月","last month"],
  ["all","所有时间","全部時間","all"],[7,"最近七天","呢七日","the last seven days"]
] as const;

test("1,600 simulated period-only plans keep the right task and cohort in each focus store",async()=>{
  const rows=[];
  for(const [report,task] of tasks) for(const [filter,group] of filters) for(const [period,zh,hk,en] of windows){
    const prior:Activity={kind:"activity",report,filter,language:"simplified",chinese:true,count:report==="count",
      period:{start:"2023-10-01",end:"2023-10-31"}};
    const range=period===7?["2024-02-29","2024-03-06"]:periods[en];
    const expected={report,filter,period:period==="all"?undefined:{start:range[0],end:range[1]},count:report==="count"};
    for(const [language,question] of [
      ["simplified","那"+zh+"呢？"],["simplified","呃，改成"+zh+"再看看。"],
      ["cantonese","咁"+hk+"呢？"],["english","What about "+en+"?"]
    ]){
      rememberDelivered("thread","sender","grant","trigger","reply",prior);
      const preview=takeFocus(startFocus(prior));
      const boss=previousFocus({conversationId:"thread",waId:"sender",afterId:"trigger"},"grant","reply",null);
      const actual=[preview,boss].map(focus=>{
        assert.ok(focus);
        const plan=decode({action:"customers",language,period,previous:true},question,"2024-03-06",focus);
        assert.ok(plan);
        const goal=groupGoal(plan,focus);
        assert.equal(goal.language,language);
        return {report:goal.report,filter:goal.filter,period:goal.period,count:goal.count};
      });
      assert.deepEqual(actual,[expected,expected]);
      rows.push({initial:group+"中，"+task+"？",question,expected,preview:actual[0],boss:actual[1]});
    }
  }
  assert.equal(rows.length,1600);
  await mkdir("data/qa",{recursive:true});
  await writeFile("data/qa/customer-qa.context.json",JSON.stringify({mode:"simulated plans",rows},null,2));
});
