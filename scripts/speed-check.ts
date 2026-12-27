import {checkAdminMedia} from "./admin-media-check.ts";
import {checkNative} from "./gemini-native-check.ts";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdir,writeFile} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {config} from "../src/config.ts";
import {applySchema,pool} from "../src/db.ts";
import {replyToAgentConversations} from "../src/conversation/agent.ts";
import {GEMINI_OPENAI_BASE,checkAllRoutes,listRoutes,testRoute,enabledGeminiModel} from "../src/llm.ts";
import {activeTranscribe} from "../src/transcribe.ts";
import {decide} from "../src/intelligence/model.ts";
import {createApp} from "../src/app.ts";
import {once} from "node:events";

const db=new URL(config.databaseUrl);
assert.equal(db.hostname,"127.0.0.1");
assert.match(db.pathname,/^\/yuni_speed_test_[a-f0-9]{12}$/);
assert.equal(config.channels.agent?.phoneNumberId,"learning-test");
const a="85290000001", b="85290000002";
const slow="昨天我们联系了哪些客户？", fast="我有多少客户？", follow="那前天呢？";
const deliveries:{to:string;body:string}[]=[];
const calls:string[]=[];
const results:object[]=[];
function gate(){
  let resolve!:()=>void;
  const promise=new Promise<void>(done=>{resolve=done});
  return {promise,resolve};
}
const hold=gate(), started=gate();
const writerStarted=gate(),resumeWriter=gate(),secondConsent=gate();
const addTask="Add a task to review the quote";
const revokedTask="Add a task to check the schedule";
const exchanges:string[]=[];
let mode="normal";
const efforts:unknown[]=[];
const original=globalThis.fetch;
globalThis.fetch=async(url,init)=>{
  if(new URL(String(url)).hostname==="127.0.0.1")return original(url,init);
  const body=JSON.parse(String(init?.body));
  if(String(url)===config.graphUrl+"/learning-test/messages"){
    if(body.type==="text") deliveries.push({to:body.to,body:body.text.body});
    return Response.json({messages:[{id:randomUUID()}]});
  }
  calls.push(body.model);
  if(mode==="effort"){
    if(String(url).startsWith("https://generativelanguage.googleapis.com/")){
      assert.ok(String(url).endsWith(":generateContent"));
      assert.equal(init?.redirect,"error");
      assert.equal(body.generationConfig.responseMimeType,"application/json");
      efforts.push(body.generationConfig.thinkingConfig?.thinkingLevel?.toLowerCase());
      return Response.json({candidates:[{finishReason:"STOP",content:{role:"model",parts:[{text:JSON.stringify({valid:efforts.length!==2})}]}}]});
    }
    efforts.push(body.reasoning_effort);
    return Response.json({choices:[{message:{content:JSON.stringify({valid:efforts.length!==2})}}]});
  }
  if(String(url)!=="https://planner.invalid/chat/completions") return new Response("",{status:403});
  if(mode==="slow" || mode==="long") await delay(mode==="long"?16000:8000,undefined,{signal:init?.signal??undefined});
  if(mode==="timeout")throw new DOMException("fixture","TimeoutError");
  if(mode==="denied")return new Response("",{status:401});
  if(mode==="busy")return new Response("",{status:429});
  if(mode==="recover" && calls.length===1)return new Response("",{status:503});
  if(mode==="workspace" && body.tools){
    const request=body.messages[1].content;
    exchanges.push(request);
    if(body.messages.length>2)return Response.json({choices:[{message:{content:"Done"}}]});
    if(request===addTask){writerStarted.resolve();await resumeWriter.promise}
    return Response.json({choices:[{message:{tool_calls:[{id:"one",type:"function",
      function:{name:"todo_add",arguments:JSON.stringify({text:request})}}]}}]});
  }
  const stage=body.messages[0].content.split(" ")[2];
  const input=JSON.parse(body.messages[1]?.content??"{}");
  if(mode==="workspace"){
    if(stage==="consent." && input.current===revokedTask)secondConsent.resolve();
    const result=stage==="planner."?{action:"workspace",language:"english",write:true,quote:input.question}:
      stage==="writer."?{answer:"Task created"}:stage==="verifier."?{valid:true}:{approved:true};
    return Response.json({choices:[{message:{content:JSON.stringify(result)}}]});
  }
  if(stage==="planner." && input.question===follow){
    assert.deepEqual(input.recent,[{role:"user",content:slow,status:"pending"}]);
    assert.equal(input.previous,undefined);
    assert.deepEqual(input.resumableTasks,[]);
  }
  if(stage==="writer." && input.question===slow){started.resolve();await hold.promise}
  const output=mode!=="normal"?{valid:true}:stage==="planner."?{language:"simplified",action:"customers",selection:"standard",report:"count"}:
    stage==="writer."?{answer:[input.question,input.facts.customerSearchAllowed===false?"denied":"allowed",...(input.required??[])].join(" ")}:{valid:true,requested:"standard"};
  return Response.json({choices:[{message:{content:JSON.stringify(output)}}]});
};
const server=createApp(()=>{}).listen(0,"127.0.0.1");
try{
  await applySchema();
  if(!server.listening)await once(server,"listening");
  const address=server.address();
  assert.ok(address && typeof address!=="string");
  const api="http://127.0.0.1:"+address.port+"/admin/api/";
  const headers={Authorization:"Basic "+Buffer.from("admin:fixture-admin").toString("base64"),"X-Requested-With":"yunimemory","Content-Type":"application/json"};
  const post=async(path:string,data:object)=>fetch(api+path,{method:"POST",headers,body:JSON.stringify(data)});
  await pool.query("INSERT INTO llm_routes(provider,model,base_url,api_key,priority) VALUES ('gemini','gemini-fixture','https://planner.invalid','fixture',0)");
  Object.assign(config.agent,{model:"Qwen4-Max",baseUrl:"https://blocked.invalid",apiKey:"fixture"});
  const ask=()=>decide("writer","fixture",{question:"帮我总结我的客户都有哪些。"},async()=>true,v=>(v as {valid:boolean}).valid);
  mode="effort";
  const probe=()=>decide("planner","fixture",{},async()=>true,v=>(v as {valid:boolean}).valid || undefined,
    2,{type:"object",properties:{valid:{type:"boolean"}},required:["valid"]});
  await pool.query("UPDATE llm_routes SET base_url=$1,model='gemini-4-hydrogen'",[GEMINI_OPENAI_BASE]);
  await checkNative();
  await checkAdminMedia(api,headers);
  await ask();
  await probe();
  await pool.query("UPDATE llm_routes SET model='gemini-fixture'");
  await probe();
  await pool.query("UPDATE llm_routes SET model='gemini-4-hydrogen',base_url='https://planner.invalid'");
  await probe();
  assert.deepEqual(efforts,["low","low",undefined,undefined,undefined]);
  results.push({scenario:"writer, planner, retry, different model, custom endpoint",expected:"first native Hydrogen writer and planner use low effort",efforts});
  await pool.query("UPDATE llm_routes SET model='gemini-fixture'");
  calls.length=0;
  mode="slow";
  const start=performance.now();
  const success=await ask().catch(()=>false);
  const ms=Math.round(performance.now()-start);
  assert.deepEqual(calls,["gemini-fixture"],"8s response must have the full first-attempt budget");
  assert.equal(success,true);
  results.push({question:"帮我总结我的客户都有哪些。",scenario:"8s provider response",expected:"one successful attempt",calls:[...calls],ms});
  mode="long";
  calls.length=0;
  const longer=performance.now();
  assert.equal(await ask(),true,"A valid writer result after 15 seconds must still be usable");
  assert.deepEqual(calls,["gemini-fixture"]);
  results.push({scenario:"16s generation after the old deadline",expected:"one successful attempt",calls:[...calls],ms:Math.round(performance.now()-longer)});
  mode="normal";
  const {rows:[blocked]}=await pool.query("INSERT INTO llm_routes(provider,model,base_url,api_key,priority) VALUES ('gemini','vendor/QWEN-plus','https://blocked.invalid','fixture',-1) RETURNING id");
  await pool.query("INSERT INTO llm_routes(provider,model,base_url,api_key,priority,enabled) VALUES ('openai','alias','https://dashscope-intl.aliyuncs.com/v1','fixture',1,false)");
  calls.length=0;
  assert.equal(await enabledGeminiModel(),"gemini-fixture");
  assert.deepEqual((await listRoutes()).filter(r=>r.enabled).map(r=>r.model),["gemini-fixture"]);
  assert.equal((await testRoute(Number(blocked.id))).ok,false);
  assert.equal((await checkAllRoutes()).length,1);
  assert.deepEqual(calls,["gemini-fixture"]);
  assert.equal((await post("models",{provider:"gemini",model:"Qwen-plus",apiKey:"fixture"})).status,400);
  assert.equal((await post("models/"+blocked.id,{enabled:true})).status,400);
  const fallback={model:"qwen-audio",baseUrl:"https://blocked.invalid",apiKey:"fixture",enabled:true};
  Object.assign(config.transcribe,fallback);
  assert.equal(await activeTranscribe(),null);
  assert.equal((await post("transcribe",fallback)).status,400);
  results.push({scenario:"saved, environment, speech and probe restrictions",expected:"only Gemini fixture called",calls:[...calls]});
  for(const [name,expected] of [["timeout",1],["busy",1],["denied",1],["recover",2]] as const){
    calls.length=0;
    mode=name;
    assert.equal(await ask().catch(()=>false),name==="recover");
    assert.deepEqual(calls,Array(expected).fill("gemini-fixture"));
    results.push({scenario:name,expected,attempts:calls.length});
  }
  mode="normal";
  for(const id of [a,b]){
    await pool.query(`WITH c AS (INSERT INTO contacts(wa_id) VALUES ($1) RETURNING id)
      INSERT INTO conversations(contact_id,business_phone_number_id,channel) SELECT id,'learning-test','agent' FROM c`,[id]);
    await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1)",[id]);
  }
  await pool.query("UPDATE boss_numbers SET archive_grant=NULL WHERE wa_id=$1",[b]);
  const enqueue=(id:string,text:string)=>pool.query(`INSERT INTO messages(wa_message_id,conversation_id,direction,type,sent_at,raw,source,text_body)
    SELECT $1,cv.id,'inbound','text',now(),'{}','webhook',$2 FROM conversations cv JOIN contacts c ON c.id=cv.contact_id WHERE c.wa_id=$3`,[randomUUID(),text,id]);
  await enqueue(a,slow);
  const first=replyToAgentConversations();
  try{
    await Promise.race([started.promise,first.then(()=>assert.fail("writer never started"))]);
    await enqueue(a,follow);
    await enqueue(b,fast);
    await replyToAgentConversations();
    assert.deepEqual(deliveries,[{to:b,body:fast+" denied"}]);
    assert.equal((await pool.query("SELECT 1 FROM agent_runs")).rowCount,2);
  }finally{hold.resolve();await first}
  await Promise.all([replyToAgentConversations(),replyToAgentConversations()]);
  assert.deepEqual(deliveries.map(d=>[d.to,d.body.split(" ").slice(0,2).join(" ")]),[[b,fast+" denied"],[a,slow+" allowed"],[a,follow+" allowed"]]);
  assert.equal((await pool.query("SELECT 1 FROM agent_runs WHERE status='replied'")).rowCount,3);
  results.push({scenario:"concurrent bosses, same-conversation order and replay",expected:[fast,slow,follow],actual:deliveries.map(d=>d.body)});
  mode="workspace";
  deliveries.length=0;
  await pool.query("INSERT INTO google_account(client_id,client_secret,refresh_token) VALUES ('fixture','fixture','fixture')");
  await enqueue(a,addTask);
  const writing=replyToAgentConversations();
  try{
    await Promise.race([writerStarted.promise,writing.then(()=>assert.fail("First writer never started"))]);
    await enqueue(b,revokedTask);
    const queued=replyToAgentConversations();
    await Promise.race([secondConsent.promise,queued.then(()=>assert.fail("Second writer never planned"))]);
    await delay(75);
    assert.deepEqual(exchanges,[addTask]);
    await pool.query("DELETE FROM boss_numbers WHERE wa_id=$1",[b]);
    resumeWriter.resolve();
    await queued;
  }finally{resumeWriter.resolve();await writing}
  assert.deepEqual(exchanges,[addTask,addTask]);
  assert.deepEqual((await pool.query("SELECT text FROM todos")).rows,[{text:addTask}]);
  assert.deepEqual(deliveries,[{to:a,body:"Task created"}]);
  results.push({scenario:"revocation during queued workspace mutation",questions:[addTask,revokedTask],
    expected:"only the first task is created and confirmed",writes:1,replies:deliveries.length});
  await mkdir("data/qa",{recursive:true});
  await writeFile("data/qa/customer-qa.speed.json",JSON.stringify(results,null,2));
  console.log("Model budgets, route restrictions, concurrent bosses and ordered single delivery passed");
}finally{
  globalThis.fetch=original;
  server.close();
  await pool.end();
}
