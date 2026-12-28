import {setTimeout as wait} from "node:timers/promises";
import {StageError,type Timing} from "../../src/diagnostics.ts";

import {flashLite,flashLiteRate,googleBase} from "../../src/flash-lite.ts";
export const base=googleBase;
export const flash=flashLite,hydrogen="gemini-4-hydrogen";
export type Mode="flash"|"release"|"benchmark"|"planner"|"challenge";
const limits={flash:100,release:200,benchmark:1200,planner:65,challenge:100};
export function settings(mode:Mode,env:NodeJS.ProcessEnv){
  if(!Object.hasOwn(limits,mode)) throw Error("Unknown QA mode");
  const key=env.YUNI_GEMINI_KEY?.trim();
  if(!key) throw Error("YUNI_GEMINI_KEY is required");
  const transport=env.YUNI_QA_TRANSPORT||"native";
  if(transport!=="compat" && transport!=="native") throw Error("Invalid QA transport");
  return {key,model:flash,transport,limit:limits[mode]};
}
export function configure(config:Config){
  Object.assign(process.env,{YUNI_FLASH_LITE_ONLY:"true",LLM_BASE_URL:base,LLM_MODEL:flash,
    LLM_API_KEY:config.key,GEMINI_TRANSPORT:config.transport});
}
export type Config=ReturnType<typeof settings>;
export type Outcome="pass"|"mismatch"|"provider"|"quota"|"invalid_output"|"internal"|"blocked";
export function classify(passed:boolean,stages:Timing[],threw=false):Outcome{
  if(passed) return "pass";
  const last=stages.at(-1);
  if(last?.http===429) return "quota";
  if(!last?.reason) return threw?"internal":"mismatch";
  if(["timeout","provider","network","unavailable"].includes(last.reason)) return "provider";
  if(["invalid_json","invalid_schema","incomplete","truncated","invalid_reply","missing_facts","rejected"].includes(last.reason))
    return "invalid_output";
  return "internal";
}
export type Result={id:string;outcome:Outcome;ms:number;stages:Timing[];restored?:boolean};
export const checks:Result[]=[];
export function record(id:string,passed:boolean,ms:number,stages:Timing[],threw=false){
  checks.push({id,outcome:classify(passed,stages,threw),ms,stages});
}
export function meter(config:Config,send:typeof fetch,usage:(body:unknown)=>{inputTokens:number|null;outputTokens:number|null},
  reserve:()=>number=()=>0,sleep:(ms:number)=>Promise<void>=wait){
  const stats={attempts:0,successes:0,http:{} as Record<string,number>,network:0,timeouts:0,
    input:0,output:0,measured:0,waitingMs:0,stop:"",responseMs:[] as number[]};
  let failures=0;
  function outage(){
    if(++failures>=3) stats.stop ||= "outage";
  }
  function stop(reason:string):never{
    stats.stop ||= reason;
    throw new StageError("provider","QA provider stopped",stats.stop==="quota"?429:stats.stop==="billing"?402:stats.stop==="outage"?503:403);
  }
  let previous=Promise.resolve();
  const guarded:typeof fetch=async(url,init)=>{
    const pending=previous;
    let release!:()=>void;
    previous=new Promise<void>(resolve=>{release=resolve});
    await pending;
    try{return await attempt(url,init)}
    finally{release()}
  };
  const attempt:typeof fetch=async(url,init)=>{
    if(stats.stop) stop(stats.stop);
    const native=config.transport==="native";
    const endpoint=native?"https://generativelanguage.googleapis.com/v1beta/models/"+config.model+":generateContent":base+"/chat/completions";
    const headers=new Headers(init?.headers);
    if(String(url)!==endpoint || init?.method!=="POST" || typeof init.body!=="string" ||
      (native ? headers.get("x-goog-api-key")!==config.key || headers.has("authorization") :
        headers.get("authorization")!=="Bearer "+config.key || headers.has("x-goog-api-key") ||
        JSON.parse(init.body).model!==config.model)) stop("route");
    for(;;){
      if(stats.stop) stop(stats.stop);
      if(stats.attempts>=config.limit) stop("budget");
      init.signal?.throwIfAborted();
      const delay=reserve();
      if(delay<0) stop("budget");
      if(!delay) break;
      stats.waitingMs+=delay;
      await sleep(delay);
    }
    stats.attempts++;
    const start=performance.now();
    let res:Response;
    try{
      res=await send(endpoint,{...init,redirect:"error"});
    }catch(error){
      if(init.signal?.aborted) stats.timeouts++; else stats.network++;
      outage();
      throw error;
    }
    const status=String(res.status);
    stats.http[status]=(stats.http[status]??0)+1;
    if(res.status===429) stats.stop="quota";
    else if(res.status===401 || res.status===403) stats.stop="credential";
    else if(res.status===402) stats.stop="billing";
    else if(res.status>=500) outage();
    else failures=0;
    if(res.ok){
      stats.successes++;
      const body=await res.clone().json().catch(()=>null);
      stats.responseMs.push(Math.round(performance.now()-start));
      const {inputTokens,outputTokens}=usage(body);
      if(inputTokens!==null && outputTokens!==null){
        stats.measured++;
        stats.input+=inputTokens;
        stats.output+=outputTokens;
      }
    }
    return res;
  };
  return {guarded,stats};
}

export function summary(stats:ReturnType<typeof meter>["stats"],model:string,rows:Result[]){
  const rates=model===flash?[flashLiteRate.inputPerMillionUsd,flashLiteRate.outputPerMillionUsd]:[1.50,7.50];
  const counts:Record<string,number>={};
  for(const row of rows) counts[row.outcome]=(counts[row.outcome]??0)+1;
  return {...stats,unknownUsage:stats.attempts-stats.measured,
    measuredListUsd:stats.measured?(stats.input*rates[0]+stats.output*rates[1])/1e6:null,
    counts,checks:rows};
}
