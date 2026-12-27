import assert from "node:assert/strict";
import {mkdir,writeFile} from "node:fs/promises";

const subjects=[
  ["订金","訂金","deposit"],["交期","交貨期","delivery date"],["数量","數量","quantity"],
  ["预算","預算","budget"],["培训地点","培訓地點","training venue"]
];
const followUps=[
  ["我刚才问了什么？","chat"],["我頭先問咗咩？","chat"],["What did I just ask you?","chat"],
  ["请再核对一次。","repeat"],["Please check the same thing again.","repeat"]
];

type Plan=Record<string,unknown>;
type Result={recent:{role:string;content:string}[];writer:string;reply:string};
export async function checkTurnScenarios(run:(path:string,first:string,initial:Plan,next:string,follow:Plan)=>Promise<Result>){
  const rows=[];
  for(const name of ["Avery","Drew","Jules","Lou","Alex"])for(const [zh,hk,en] of subjects)
    for(const first of [name+" 确认"+zh+"了吗？","请查一下 "+name+" 的"+zh+"。",name+" 嘅"+hk+"定咗未？",
      "Has "+name+" confirmed the "+en+"?","Check the "+en+" for "+name+" on WhatsApp only."])
      for(const [next,action] of followUps)for(const path of ["admin","boss"]){
        const initial={action:"contact",target:name,topic:"question",whatsappOnly:first.endsWith("only.")};
        const result=await run(path,first,initial,next,{action});
        const prior=result.recent.at(-1);
        assert.equal(prior?.role,"user");
        assert.equal(prior?.content,first);
        assert.ok(result.writer.includes(first));
        if(action==="repeat") assert.ok(result.reply.includes(name+" …"));
        rows.push({path,first,next,expected:{prior:first,customer:action==="repeat"?name:undefined},
          actual:{prior:prior.content,writerSawQuestion:true,reply:result.reply}});
      }
  assert.equal(rows.length,1250);
  await mkdir("data/qa",{recursive:true});
  await writeFile("data/qa/customer-qa.turns.json",JSON.stringify({mode:"Simulated planner and writer, real handlers and database",rows},null,2));
  console.log(rows.length,"paired-turn checks passed");
}
