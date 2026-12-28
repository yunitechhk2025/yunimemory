import {saveGeminiTransport} from "../src/gemini-routing.ts";
import assert from "node:assert/strict";
import {mkdir,writeFile} from "node:fs/promises";
import {listRoutes,completeChat,testRoute,transcribeWithGemini,type ChatMessage} from "../src/llm.ts";
import {groupGoal} from "../src/intelligence/evidence.ts";
import {planTurn,decide} from "../src/intelligence/model.ts";
import {transcribeAudio} from "../src/transcribe.ts";
import {readModelUsage,usageReport} from "../src/usage.ts";
import {timings,type Timing} from "../src/diagnostics.ts";

export async function checkNative(){
  const original=globalThis.fetch;
  const results:object[]=[];
  const requests:Record<string,any>[]=[];
  const queue:Response[]=[];
  const approve=async()=>true;
  const chat:ChatMessage[]=[{role:"user",content:"Show my open tasks."}];
  const definitions=[{type:"function",function:{name:"todo_list",description:"List open tasks",
    parameters:{type:"object",properties:{limit:{type:"integer"}}}}}];
  const signed={functionCall:{name:"todo_list",args:{limit:3}},thoughtSignature:"c2lnbmVk"};
  const reply=(parts:object[],finishReason="STOP")=>Response.json({
    candidates:[{content:{role:"model",parts},finishReason,...(finishReason==="CONTINUATION"?{continuationToken:"fixture"}:{})}],
    usageMetadata:{promptTokenCount:100,totalTokenCount:126,candidatesTokenCount:8,thoughtsTokenCount:18,cachedContentTokenCount:60}});
  const respond=(text:string)=>reply([{text}]);
  const report=(question:string,expected:unknown,actual:unknown)=>{
    assert.deepEqual(actual,expected,question);
    results.push({question,expected,actual,passed:true});
  };
  globalThis.fetch=async(url,init)=>{
    assert.equal(String(url),"https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent");
    assert.equal(init?.method,"POST");
    assert.equal(init.redirect,"error");
    assert.ok(init.signal);
    assert.equal(new Headers(init.headers).get("x-goog-api-key"),"fixture");
    requests.push(JSON.parse(String(init.body)));
    const response=queue.shift();
    assert.ok(response,"unexpected SDK retry or continuation");
    return response;
  };
  try{
    report("Official Gemini route uses the native adapter",true,(await listRoutes())[0].nativeGemini);
    const usage={usage:{prompt_tokens:41,total_tokens:76,completion_tokens:9}};
    report("Count reasoning tokens only for Gemini compatibility",[35,9],
      [readModelUsage(usage,true).outputTokens,readModelUsage(usage).outputTokens]);
    for(const mime of ["audio/ogg; codecs=opus","audio/opus"]){
      const stages:Timing[]=[];
      queue.push(respond("昨天和谁聊过？ CVV is 123"));
      const input=Buffer.from("OggS-fictional");
      const result=await timings.run(stages,()=>transcribeAudio({data:input,mime,filename:"sample.ogg"}));
      const req=requests.at(-1)!;
      assert.equal(req.contents[0].parts[1].inlineData.data,input.toString("base64"));
      report(mime,["昨天和谁聊过? CVV is [CARD DETAIL REMOVED]",mime.split(";")[0],["speech"],26,60],
        [result.text,req.contents[0].parts[1].inlineData.mimeType,stages.map(s=>s.stage),result.usage.outputTokens,result.usage.cachedTokens]);
    }
    report("Usage counts reported cache hits",120,(await usageReport()).all_time.totals.cached_tokens);
    for(const status of [400,415,429,503]){
      const before=requests.length;
      queue.push(new Response("provider_canary",{status}));
      if(status===400 || status===415) queue.push(respond("Which customer called?"));
      const result=await transcribeWithGemini(Buffer.from("OggS"),"audio/ogg",async()=>({data:Buffer.from("wave"),format:"wav"}))
        .catch(e=>{assert.doesNotMatch(e.message,/provider_canary/);return {text:"failed"}});
      report("Audio HTTP "+status,status===400 || status===415?["Which customer called?","audio/ogg","audio/wav"]:["failed","audio/ogg"],
        [result.text,...requests.slice(before).map(r=>r.contents[0].parts[1].inlineData.mimeType)]);
    }
    for(const finish of ["CONTINUATION","SAFETY","MAX_TOKENS"]){
      const before=requests.length;
      let count=0;
      queue.push(reply([signed],finish));
      await assert.rejects(completeChat(chat,{definitions,run:async()=>{count++;return "forbidden"}}));
      report("Reject partial tool call "+finish,[1,0],[requests.length-before,count]);
    }
    let allowed=true;
    const before=requests.length;
    queue.push(reply([signed]));
    await assert.rejects(completeChat(chat,{definitions,authorize:async()=>allowed,run:async()=>{
      allowed=false;
      return "revoked-result";
    }}),/access changed/);
    report("Owner removed during a task lookup",[1,false],[requests.length-before,JSON.stringify(requests).includes("revoked-result")]);
    for(const n of [1,2]){
      const originalDefinitions=JSON.stringify(definitions);
      const args:number[]=[];
      queue.push(reply([signed,{functionCall:{name:"todo_list",id:"second",args:{limit:4}}}]),respond("Two lists reviewed."));
      const result=await completeChat(chat,{definitions,authorize:approve,run:async(_,a)=>{
        if (n===2) await saveGeminiTransport("compat");
        args.push(Number(a.limit));return "Task fixture CVV is 123";
      }});
      if(n===2) {
        report("Routing change during tool execution applies to the next exchange",[false,"Two lists reviewed."],
          [(await listRoutes())[0].nativeGemini,result.text]);
        await saveGeminiTransport("native");
      }
      const follow=requests.at(-1)!;
      assert.equal(follow.contents[1].parts[0].thoughtSignature,signed.thoughtSignature);
      assert.equal(JSON.stringify(definitions),originalDefinitions);
      assert.ok(!JSON.stringify(result).includes(signed.thoughtSignature));
      assert.ok(!JSON.stringify(follow).includes("CVV is 123"));
      assert.equal(follow.tools[0].functionDeclarations[0].parametersJsonSchema.properties.limit.type,"integer");
      const parts=follow.contents[2].parts;
      report("Consecutive parallel tool exchange "+n,[[3,4],2,"todo_list",null,"second","Two lists reviewed."],
        [args,parts.length,parts[0].functionResponse.name,parts[0].functionResponse.id??null,parts[1].functionResponse.id,result.text]);
    }
    let executed=false;
    queue.push(reply([{functionCall:{name:"todo_add",args:{text:"untrusted"}}}]));
    await completeChat(chat,{definitions,authorize:approve,run:async()=>{executed=true;return "forbidden"}});
    report("Unlisted write on a read-only request",false,executed);
    const question="我昨天跟谁聊得最多？";
    const start=requests.length;
    await assert.rejects(planTurn(question,undefined,{},async()=>false));
    report("Denied before planning",0,requests.length-start);
    queue.push(respond('{"action":"contact","language":"simplified","target":"Invented","period":"yesterday"}'),
      respond('{"action":"customers","language":"simplified","report":"volume","period":"yesterday"}'));
    const plan=await planTurn(question,undefined,{},approve);
    const [first,retry]=requests.slice(start);
    assert.equal(first.generationConfig.responseMimeType,"application/json");
    assert.deepEqual(first.generationConfig.responseJsonSchema.required,["action","language","period","topic","report","listSize","selection"]);
    report(question,["customers","volume","yesterday","LOW",null],
      [plan.action,plan.report,plan.when,first.generationConfig.thinkingConfig.thinkingLevel,retry.generationConfig.thinkingConfig??null]);
    const list={action:"customers",selection:"standard",language:"english",period:"unspecified",report:"list",topic:"question"};
    const beforeList=requests.length;
    queue.push(respond(JSON.stringify(list)),respond(JSON.stringify({...list,listSize:12})));
    const sized=await planTurn("List the last 12 chat names",undefined,{},approve);
    report("Missing list size requires replanning",[2,12],[requests.length-beforeList,sized.listSize]);
    assert.ok(first.generationConfig.responseJsonSchema.properties.listSize.anyOf.some((x:any)=>x.enum?.includes("all")));
    queue.push(respond(JSON.stringify({...list,listSize:"all"})));
    const entire=await planTurn("List every contact, one per line",undefined,{},approve);
    report("All names is separate from a numeric page size","all",entire.listSize);
    const beforeSelection=requests.length;
    const plainCount={action:"customers",language:"english",period:"unspecified",report:"count",listSize:"unspecified"};
    queue.push(respond(JSON.stringify(plainCount)),respond(JSON.stringify({...plainCount,selection:{term:"Orchid",source:"chat",absent:false}})));
    const scoped=await planTurn("How many conversations mentioned Orchid?",undefined,{},approve);
    report("A missing selection cannot use all contacts",[2,"Orchid"],[requests.length-beforeSelection,scoped.selection?.term]);
    const latest="What was the last message from customer Avery?";
    const person={action:"contact",language:"english",period:"unspecified",target:"Avery"};
    const beforeTopic=requests.length;
    queue.push(respond(JSON.stringify(person)),respond(JSON.stringify({...person,topic:"latest"})));
    const chosen=await planTurn(latest,undefined,{},approve);
    report(latest,[2,"latest"],[requests.length-beforeTopic,chosen.topic]);
    const instruction="Every day at 8:00 HKT send me a list of customers waiting for our reply.";
    const incompleteSchedule={action:"schedule",language:"english",period:"unspecified",write:true};
    queue.push(respond(JSON.stringify(incompleteSchedule)),respond(JSON.stringify({...incompleteSchedule,
      quote:instruction,minute:480,filter:"waiting",report:"list"})));
    const job=await planTurn(instruction,undefined,{},approve);
    report(instruction,[480,"waiting",instruction],[job.minute,job.filter,job.quote]);
    queue.push(respond(JSON.stringify(incompleteSchedule)),respond(JSON.stringify({action:"clarify",language:"english",period:"unspecified"})));
    const uncertain=await planTurn("What if I set up a report?",undefined,{},approve);
    report("Unclear instruction never confirms a job",["clarify",false],[uncertain.action,uncertain.write]);
    const dated="昨天跟哪个客户聊得最多？";
    for(const incomplete of [{},{period:null}]){
      const before=requests.length;
      const base={action:"customers",language:"simplified",report:"volume"};
      queue.push(respond(JSON.stringify({...base,...incomplete})),respond(JSON.stringify({...base,period:"yesterday"})));
      const result=await planTurn(dated,undefined,{},approve);
      const {now}=JSON.parse(requests[before].contents[0].parts[0].text);
      report(dated+" · "+JSON.stringify(incomplete),[2,{start:now.yesterday,end:now.yesterday}],
        [requests.length-before,groupGoal(result).period]);
    }
    for(const [query,metric,days] of [["Who did I chat with most?","volume",30],["List my customers","list",0],["How many customers?","count",0]] as const){
      queue.push(respond(JSON.stringify({action:"customers",language:"english",report:metric,selection:"standard",period:"unspecified",listSize:"unspecified"})));
      const goal=groupGoal(await planTurn(query,undefined,{},approve));
      report(query,days,goal.period?1+(Date.parse(goal.period.end)-Date.parse(goal.period.start))/86400000:0);
    }
    const prior={kind:"activity" as const,report:"volume" as const,filter:"all" as const,language:"simplified" as const,
      count:false,chinese:true,period:{start:"2024-03-01",end:"2024-03-01"}};
    for(const [query,period] of [["那前天呢？","dayBeforeYesterday"],["Same period, please","unchanged"]]){
      queue.push(respond(JSON.stringify({action:"customers",language:"simplified",periodOnly:period!=="unchanged",listSize:"unspecified",previous:true,period,...(period!=="unchanged" && {report:"list"})})));
      const next=await planTurn(query,prior,{},approve);
      assert.deepEqual(requests.at(-1)!.generationConfig.responseJsonSchema.required,["periodOnly","action","language","period","listSize","selection"]);
      report(query,["volume",period==="unchanged"?null:period],[next.report,next.when??null]);
    }
    const nativeFetch=globalThis.fetch;
    const compatibleReplies=[
      {action:"customers",language:"simplified",report:"volume"},
      {action:"customers",language:"simplified",report:"volume",period:"yesterday"},
      {action:"repeat",language:"simplified",period:"unchanged"}
    ];
    await saveGeminiTransport("compat");
    try{
      globalThis.fetch=async url=>{
        assert.equal(String(url),"https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
        const next=compatibleReplies.shift();
        assert.ok(next);
        return Response.json({choices:[{message:{content:JSON.stringify(next)},finish_reason:"stop"}]});
      };
      report("Compatible planner retries missing period","yesterday",(await planTurn(dated,undefined,{},approve)).when);
      const repeat=await planTurn("听不明白我说话吗？",prior,{},approve);
      report("Compatible repeat without date-only flag",prior,groupGoal(repeat,prior));
    }finally{
      globalThis.fetch=nativeFetch;
      await saveGeminiTransport("native");
    }
    queue.push(respond('{"valid":false}'));
    const verdict=await decide("verifier","Check the draft.",{},approve,v=>(v as {valid:boolean}).valid);
    assert.equal(requests.at(-1)?.generationConfig.maxOutputTokens,4096);
    report("Do not lower verification effort",[false,null],[verdict,requests.at(-1)?.generationConfig.thinkingConfig??null]);
    queue.push(respond("Image checked"));
    await completeChat([{role:"user",content:[{type:"image_url",image_url:{url:"data:image/png;base64,YWJj"}},
      {type:"text",text:"Explain this. CVV is 123"}]}]);
    const image=requests.at(-1)!.contents[0].parts;
    report("Inline image with sensitive caption",["image/png","YWJj",false],[image[0].inlineData.mimeType,image[0].inlineData.data,image[1].text.includes("123")]);
    queue.push(new Response("provider_canary",{status:429}));
    const probe=await testRoute();
    assert.doesNotMatch(probe.error??"",/provider_canary/);
    report("Sanitized model probe failure",false,probe.ok);
    const probeStart=requests.length;
    queue.push(respond("First reply"),respond("Second reply"));
    for(const question of ["客户甲的情况？","客户乙的情况？"]){
      await completeChat([{role:"system",content:"Shared business instructions"},{role:"user",content:question}]);
    }
    const [one,two]=requests.slice(probeStart);
    assert.deepEqual(one.systemInstruction,two.systemInstruction);
    report("Stable instructions across isolated conversations",[false,false,false],
      [JSON.stringify(two).includes("客户甲"),JSON.stringify(one.systemInstruction).includes("客户甲"),"cachedContent" in two]);
    assert.equal(queue.length,0);
    await mkdir("data/qa",{recursive:true});
    await writeFile("data/qa/customer-qa.gemini.json",JSON.stringify(results,null,2));
    console.log("Native Gemini",results.length,"offline checks passed");
  }finally{
    globalThis.fetch=original;
  }
}
