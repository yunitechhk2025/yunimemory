import assert from "node:assert/strict";
import test from "node:test";
import {mkdirSync,writeFileSync} from "node:fs";
import {addDays,hongKongNow} from "../src/hk-time.ts";

Object.assign(process.env,{
  DATABASE_URL:"postgresql://127.0.0.1:1/test",ADMIN_PASSWORD:"fixture",WA_HUMAN_SOURCE:"linked",
  LLM_API_KEY:"fixture",LLM_BASE_URL:"https://writer.invalid",LLM_MODEL:"gemini-fixture",
});
const {pool}=await import("../src/db.ts");
const {writeAnswer}=await import("../src/intelligence/model.ts");
const now=hongKongNow();
const cases=[
  {question:"昨天跟哪个客户聊得最多？",language:"simplified",days:1,incoming:7,answer:"昨天同步的 WhatsApp 里，{C1} 的消息最多，7 条都由对方发来。"},
  {question:"前日同邊位傾得最多？",language:"cantonese",days:2,incoming:0,answer:"前日同步嘅 WhatsApp 對話入面，{C1} 最多，7 則都係團隊發出。"},
  {question:"Which chat was busiest yesterday?",language:"english",days:1,incoming:4,answer:"Yesterday’s busiest synced WhatsApp chat was {C1} with 7 messages."},
] as const;

test("volume writer and verifier share contact references, direction, message units and a Hong Kong date anchor",async t=>{
  t.mock.method(pool,"query",async()=>({rows:[]}));
  const runs:{prompt:string;data:Record<string,unknown>}[]=[];
  let answer="";
  t.mock.method(globalThis,"fetch",async(url:RequestInfo|URL,init?:RequestInit)=>{
    assert.equal(String(url),"https://writer.invalid/chat/completions");
    const {messages}=JSON.parse(String(init?.body));
    const prompt=messages[0].content;
    const data=JSON.parse(messages[1].content);
    runs.push({prompt,data});
    const reply=prompt.startsWith("Yuni role writer")?{answer}:{valid:true};
    return Response.json({choices:[{finish_reason:"stop",message:{content:JSON.stringify(reply)}}]});
  });
  const results=[];
  for(const sample of cases){
    const {question,language,days,incoming}=sample;
    const date=addDays(now.date,-days);
    const facts={source:"Synced team WhatsApp",inbound:"contact",outbound:"team",report:"volume",
      period:{start:date,end:date},people:[{ref:"{C1}",messages:7,incoming}],criteria:["all"],tiedAtTop:1};
    answer=sample.answer;
    runs.length=0;
    const actual=await writeAnswer({question,language,facts,purpose:"business records"},async()=>true,true,["{C1}","7"]);
    assert.equal(actual,answer);
    assert.equal(runs.length,2);
    for(const {prompt,data} of runs){
      assert.match(prompt,/people\[\]\.messages/);
      assert.match(prompt,/server replaces.*\{C1\}/);
      assert.match(prompt,/one-sided/);
      assert.doesNotMatch(prompt,/If only contacts are requested omit message counts/);
      assert.deepEqual(data.required,["{C1}","7"]);
      const clock=data.nowHKT as Record<string,string>;
      assert.equal(clock[days===1?"yesterday":"dayBeforeYesterday"],date);
    }
    assert.deepEqual(runs[0].data.nowHKT,runs[1].data.nowHKT);
    results.push({question,incoming,expected:answer,actual});
  }
  mkdirSync("data/qa",{recursive:true});
  writeFileSync("data/qa/customer-qa.ranking-review.json",JSON.stringify(results,null,2));
});

test("an unverified volume answer remains blocked even with the right required tokens",async t=>{
  t.mock.method(pool,"query",async()=>({rows:[]}));
  let reviews=0;
  t.mock.method(globalThis,"fetch",async(_url:RequestInfo|URL,init?:RequestInit)=>{
    const {messages}=JSON.parse(String(init?.body));
    const writer=messages[0].content.startsWith("Yuni role writer");
    if(!writer) reviews++;
    const reply=writer?{answer:"I personally sent {C1} 7 messages."}:{valid:false,issue:"unsupported speaker"};
    return Response.json({choices:[{finish_reason:"stop",message:{content:JSON.stringify(reply)}}]});
  });
  await assert.rejects(writeAnswer({question:"Who had the most messages?",language:"english",purpose:"review",
    facts:{report:"volume",people:[{ref:"{C1}",messages:7,incoming:7}]}},async()=>true,true,["{C1}","7"]),{reason:"rejected"});
  assert.equal(reviews,2);
});
