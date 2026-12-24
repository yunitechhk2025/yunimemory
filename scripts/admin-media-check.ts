import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {writeFile} from "node:fs/promises";
import {config} from "../src/config.ts";
import {pool} from "../src/db.ts";
import {GEMINI_OPENAI_BASE,enabledGeminiModel,officialGeminiApiKey,listRoutes,testRoute,checkAllRoutes} from "../src/llm.ts";
import {picture,audio,mp4Audio,webmAudio,mp4Video,chromeVoice,webmVideo} from "./media-fixtures.ts";

export async function checkAdminMedia(api:string,headers:Record<string,string>) {
  const tap=(ext:string)=>readFileSync(new URL("./fixtures/desk-tap."+ext,import.meta.url));
  const results:{question:string;expected:unknown;actual:unknown;passed:true}[]=[];
  function check(question:string,expected:unknown,actual:unknown){
    assert.deepEqual(actual,expected,question);
    results.push(structuredClone({question,expected,actual,passed:true} as const));
  }
  const original=globalThis.fetch;
  const auth={Authorization:headers.Authorization,"X-Requested-With":headers["X-Requested-With"]};
  const change=(data:object,extra:Record<string,string>={})=>original(api+"gemini-routing",{
    method:"POST",headers:{...headers,...extra},body:JSON.stringify(data)});
  const upload=(bytes:Buffer,type:string,turn:object={text:""},extra:Record<string,string>={},duplicate=false)=>{
    const body=new FormData();
    body.append("turn",JSON.stringify(turn));
    const file=new Blob([new Uint8Array(bytes)],{type});
    body.append("file",file,"PRIVATE_FILENAME");
    if(duplicate) body.append("file",file,"second");
    return original(api+"agent-chat/media",{method:"POST",headers:{...auth,...extra},body});
  };
  const calls:string[]=[];
  const before=config.geminiVideoApiKey;
  let speech="帮我整理会议议程。 CVV is 123";
  let fail=false;
  globalThis.fetch=async(url,init)=>{
    const endpoint=String(url);
    const native=endpoint==="https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent";
    const video=endpoint==="https://generativelanguage.googleapis.com/v1beta/interactions";
    assert.ok(native || video || endpoint===GEMINI_OPENAI_BASE+"/chat/completions");
    assert.equal(init?.redirect,"error");
    const raw=String(init?.body);
    assert.doesNotMatch(raw,/PRIVATE_FILENAME|CVV is 123|OTHER_CHAT|AUTH_CANARY/);
    const body=JSON.parse(raw);
    assert.ok(!body.tools);
    if (video) {
      calls.push("video");
      assert.equal(body.store,false);
      assert.equal(body.input[0].type,"video");
      assert.equal(new Headers(init?.headers).get("x-goog-api-key"),config.geminiVideoApiKey || "fixture");
      return Response.json({status:"completed",steps:[{type:"model_output",content:[{type:"text",text:"短片演示。 CVV is 123"}]}]});
    }
    const parts=native ? body.contents[0].parts : body.messages.at(-1).content;
    const system=native ? body.systemInstruction?.parts[0].text : body.messages[0].content;
    const stage=Array.isArray(parts) && (parts[1]?.inlineData || parts[1]?.type) ?
      (parts[1].inlineData?.mimeType==="audio/wav" || parts[1].type==="input_audio" ? "speech" : "picture") :
      system?.startsWith("Yuni role ") ? system.split(" ")[2].slice(0,-1) : "probe";
    calls.push((native?"native":"compat")+"."+stage);
    if(fail) return new Response("AUTH_CANARY",{status:503});
    if(stage==="planner") {
      assert.ok(raw.includes("会议议程"));
      assert.ok(raw.includes("[CARD DETAIL REMOVED]"));
    }
    const text=stage==="speech"?speech:stage==="planner"?JSON.stringify({action:"chat",language:"simplified",period:"unspecified"}):
      stage==="writer"?JSON.stringify({answer:"建议先确认议题。"}):stage==="picture"?"图中有样品。 CVV is 123":"OK";
    return Response.json(native?{candidates:[{content:{role:"model",parts:[{text}]},finishReason:"STOP"}]}:
      {choices:[{message:{content:text},finish_reason:"stop"}]});
  };
  try {
    const mb=1024*1024;
    check("Anonymous routing read",401,(await original(api+"gemini-routing")).status);
    for(const [header,expected] of [["Authorization",401],["X-Requested-With",403]] as const) {
      check("Switch without "+header,expected,(await change({transport:"compat"},{[header]:""})).status);
      check("Photo without "+header,expected,(await upload(picture,"image/png",{text:""},{[header]:""})).status);
    }
    for(const input of [{transport:"other"},{transport:"native",apiKey:"x"},{transport:true}])
      check("Invalid routing input",400,(await change(input)).status);
    process.env.GEMINI_TRANSPORT="compat";
    check("Emergency override wins",[409,false],[(await change({transport:"native"})).status,(await listRoutes())[0].nativeGemini]);
    delete process.env.GEMINI_TRANSPORT;
    for(const [bytes,type,status] of [
      [Buffer.alloc(0),"image/png",400],[picture,"image/jpeg",415],[picture,"image/svg+xml",415],
      [webmVideo,"audio/webm",422],[mp4Video,"audio/mp4",415],[mp4Audio,"video/mp4",415],[picture,"audio/ogg",415],
      [Buffer.alloc(5*mb+1),"image/png",413],[Buffer.alloc(16*mb+1),"video/mp4",413],
      [Buffer.alloc(16*mb+1),"audio/ogg",413],
    ] as const) check(type+" "+bytes.length+" bytes",status,(await upload(bytes,type)).status);
    for(const turn of [{text:"",tools:[]},{text:"",waId:"other"},{text:"",history:[{role:"system"}]},{text:"X".repeat(4097)}])
      check("Reject forged context or excess text",400,(await upload(audio,"audio/ogg",turn)).status);
    check("Reject extra files",400,(await upload(picture,"image/png",{text:""},{},true)).status);
    check("No video key",503,(await upload(mp4Video,"video/mp4")).status);
    for (const [bytes,type] of [[chromeVoice,"audio/webm"],[webmAudio,"audio/webm"],[audio,"audio/ogg"],[mp4Audio,"audio/mp4"]] as const) {
      check("Silent "+type+" cannot create a question",422,(await upload(bytes,type)).status);
    }
    check("Rejected requests stay local",[],calls);
    const videoMode=async()=> (await (await original(api+"agent-chat/video",{headers})).json()).mode;
    check("No configured video key, direct Gemini available","ask",await videoMode());
    check("Upload-specific opt-in",200,(await upload(mp4Video,"video/mp4",{text:""},{"X-Yuni-Video-Key":"reuse-once"})).status);
    check("Opt-in does not carry over",[503,"ask",["video"]],[(await upload(mp4Video,"video/mp4")).status,await videoMode(),calls.splice(0)]);
    await pool.query("UPDATE llm_routes SET provider='openai'");
    try {
      check("Official Gemini saved under compatible provider", "ask",await videoMode());
      check("Consent for one admin clip does not enable WhatsApp video or transcription",
        [200,null,null],[(await upload(mp4Video,"video/mp4",{text:""},{"X-Yuni-Video-Key":"reuse-once"})).status,
          await officialGeminiApiKey("gemini-4-hydrogen"),await enabledGeminiModel()]);
      for(const transport of ["compat","native"]){
        await change({transport});
        calls.length=0;
        check("Official Gemini voice via "+transport,[200,transport+".speech"],[(await upload(tap("webm"),"audio/webm")).status,calls[0]]);
      }
      calls.length=0;
      await pool.query("UPDATE llm_routes SET base_url='https://custom.invalid'");
      check("Custom model cannot donate a Google key","unavailable",await videoMode());
      check("No speech target on custom compatible endpoint",503,(await upload(tap("ogg"),"audio/ogg")).status);
      check("No model calls to a custom endpoint",[],calls);
    } finally {
      await pool.query("UPDATE llm_routes SET provider='gemini',base_url=$1",[GEMINI_OPENAI_BASE]);
    }
    config.geminiVideoApiKey="fixture-video";
    check("Dedicated key configured","configured",await videoMode());
    for(const transport of ["compat","native"]){
      const setting={transport,locked:false};
      check("Save "+transport,setting,await (await change({transport})).json());
      check("Read back "+transport,setting,await (await original(api+"gemini-routing",{headers})).json());
      check("Dashboard route "+transport,transport==="native",(await listRoutes())[0].nativeGemini);
      assert.ok((await testRoute()).ok && (await checkAllRoutes())[0].ok);
      check("Single and bulk model checks",[transport+".probe",transport+".probe"],calls.splice(0));
      const caption={text:"图中有什么？ CVV is 123",history:[{text:"OTHER_CHAT",reply:"OTHER_CHAT"}]};
      const photo=await upload(picture,"image/png",caption);
      const photoTurn=await photo.json();
      check("Photo in "+transport,[200,true,"图中有样品。 CVV is [CARD DETAIL REMOVED]",[transport+".picture"]],
        [photo.status,photoTurn.private,photoTurn.reply,calls.splice(0)]);
      for(const [bytes,type] of [[tap("webm"),"audio/webm;codecs=opus"],[tap("m4a"),"audio/x-m4a"],[tap("ogg"),"audio/ogg; codecs=opus"]] as const){
        const res=await upload(bytes,type);
        const turn=await res.json();
        check("Voice in "+transport+" · "+type,[200,"建议先确认议题。",true,["speech","planner","writer"].map(s=>transport+"."+s)],
          [res.status,turn.reply,turn.text?.includes("[CARD DETAIL REMOVED]"),calls.splice(0)]);
      }
      const clip=await upload(mp4Video,"video/mp4",caption);
      const answer=await clip.json();
      check("MP4 stays separate in "+transport,[200,true,"短片演示。 CVV is [CARD DETAIL REMOVED]",["video"]],
        [clip.status,answer.private,answer.reply,calls.splice(0)]);
    }
    const max=Buffer.alloc(5*mb);
    picture.copy(max);
    check("5 MiB photo",200,(await upload(max,"image/png")).status);
    const video=Buffer.alloc(16*mb);
    mp4Video.copy(video);
    video.writeUInt32BE(video.length-mp4Video.length,mp4Video.length);
    video.write("free",mp4Video.length+4);
    check("16 MiB video",200,(await upload(video,"video/mp4")).status);
    speech="x".repeat(4096);
    check("Transcript plus caption over limit",400,(await upload(tap("ogg"),"audio/ogg",{text:"more"})).status);
    fail=true;
    const failed=await upload(picture,"image/png");
    check("No raw error in UI",[503,false],[failed.status,(await failed.text()).includes("AUTH_CANARY")]);
    check("No WhatsApp delivery from the console",0,(await pool.query("SELECT id FROM agent_runs")).rowCount);
    const dataset=JSON.stringify(results,null,2);
    for(const row of JSON.parse(dataset)) assert.deepEqual(row.actual,row.expected,row.question);
    await writeFile("data/qa/customer-qa.admin-media.json",dataset);
    console.log("Admin Gemini routing and media",results.length,"checks passed");
  } finally {
    globalThis.fetch=original;
    config.geminiVideoApiKey=before;
    delete process.env.GEMINI_TRANSPORT;
    await pool.query("DELETE FROM app_settings WHERE key='gemini_compat'");
  }
}
