import assert from "node:assert/strict";
import test from "node:test";
const base="https://dashscope-intl.aliyuncs.com/compatible-mode/v1";
const key="fixture-aaaaaaaaaaaaaaaaa";
Object.assign(process.env,{DATABASE_URL:"postgresql://127.0.0.1:1/test",YUNI_FLASH_LITE_ONLY:"true",GEMINI_TRANSPORT:"compat",
  YUNI_GEMINI_KEY:"fixture-bbbbbbbbbbbbbbbbb",YUNI_V2_ALL:"1",YUNI_TEXT_PROVIDER:"qwen-plus",YUNI_QWEN_BASE_URL:base,YUNI_QWEN_KEY:key});
const {pool}=await import("../src/db.ts");
Object.assign(pool,{query:async()=>({rows:[]})});
const api=await import("../src/llm.ts");
test("text route is locked and separately identified from the media model",async()=>{
  const listing=await api.listRoutes();
  assert.deepEqual(listing.map(r=>r.model),["qwen-plus","gemini-3.5-flash-lite"]);
  assert.ok(!JSON.stringify(listing).includes(key));
  assert.equal(await api.enabledGeminiModel(),"gemini-3.5-flash-lite");
  assert.equal(await api.adminVideoKeyOnce(),process.env.YUNI_GEMINI_KEY);
});
const {textTurn,textProvider}=await import("../src/qwen.ts");
test("explicit Singapore text routing fails closed and Gemini rollback ignores paused credentials",()=>{
  assert.equal(textProvider({...process.env,YUNI_TEXT_PROVIDER:"gemini"}),undefined);
  assert.ok(textProvider({...process.env,YUNI_QWEN_BASE_URL:"https://ws-test.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/"}));
  for(const patch of [{YUNI_FLASH_LITE_ONLY:"false"},{YUNI_V2_ALL:"0"},{YUNI_TEXT_PROVIDER:"qwen"},
    {YUNI_QWEN_KEY:process.env.YUNI_GEMINI_KEY},{YUNI_QWEN_KEY:""},{YUNI_QWEN_BASE_URL:base+"?redirect=x"},
    {YUNI_QWEN_BASE_URL:base.replace("aliyuncs.com","aliyuncs.com.example.org")},{YUNI_QWEN_BASE_URL:base.replace("https","http")}])
    assert.throws(()=>textProvider({...process.env,...patch}));
});

test("authorized V2 text uses only Plus, scoped denial suppresses requests and media stays with Google",async()=>{
  const orig=globalThis.fetch;
  const events:string[]=[];
  let fault="";
  globalThis.fetch=async(url,init)=>{
    const body=JSON.parse(String(init?.body));
    const plus=body.model==="qwen-plus";
    events.push(body.model);
    assert.equal(new Headers(init?.headers).get("Authorization"),"Bearer "+(plus?key:process.env.YUNI_GEMINI_KEY));
    assert.equal(String(url),(plus?base:"https://generativelanguage.googleapis.com/v1beta/openai")+"/chat/completions");
    assert.equal(init?.redirect,"error");
    if(plus){
      assert.equal(body.enable_thinking,false);
      assert.doesNotMatch(String(init?.body),/image_url|input_audio/u);
      if(body.response_format) assert.match(body.messages[0].content,/JSON object conforming/u);
    }
    if(fault==="preference" || fault==="literal"){
      const bad=fault==="preference"?{action:"remember",previous:true,period:"all"}:
        {action:"customers",report:"list",period:2,listSize:"all",selection:{term:"BNI",source:"saved"}};
      return Response.json({choices:[{message:{content:JSON.stringify(bad)},finish_reason:"stop"}]});
    }
    if(fault==="json")return new Response("PRIVATE_CANARY");
    if(fault==="network")throw Error("PRIVATE_CANARY");
    if(fault==="quota")return new Response("PRIVATE_CANARY",{status:429});
    return Response.json({choices:[{message:{content:JSON.stringify(fault==="schema"?{}:{period:2})},finish_reason:"stop"}]});
  };
  try{
    const input=[{role:"system" as const,content:"JSON"}];
    const plan=(allowed:boolean)=>api.privatePlan(input,async()=>allowed,100,v=>Boolean(v),"planner",1,Infinity,{required:["period"]});
    await textTurn.run(true,async()=>{
      await assert.rejects(plan(false));
      assert.equal(events.length,0);
      assert.deepEqual(await plan(true),{period:2});
      fault="schema";
      assert.equal(await plan(true),undefined);
      for(fault of ["preference","literal"])assert.equal(await plan(true),undefined);
      fault="quota";
      await assert.rejects(plan(true),{http:429});
      fault="";
      await api.completeChat([{role:"user",content:[{type:"image_url",image_url:{url:"data:image/png;base64,AA=="}}]}]);
      await api.transcribeWithGemini(Buffer.from([0]),"audio/wav",async()=>({data:Buffer.from([0]),format:"wav"}));
    });
    await api.completeChat([{role:"user",content:"fixture"}]);
    assert.deepEqual(events,[...Array(5).fill("qwen-plus"),...Array(3).fill("gemini-3.5-flash-lite")]);
    for(fault of ["json","network"]){
      const check=await api.testRoute();
      assert.ok(!check.ok && !JSON.stringify(check).includes("PRIVATE_CANARY"));
    }
  }finally{globalThis.fetch=orig}
});
