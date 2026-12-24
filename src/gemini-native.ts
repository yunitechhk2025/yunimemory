import {randomUUID} from "node:crypto";
import {FunctionCallingConfigMode, GoogleGenAI, ThinkingLevel, type Content, type GenerateContentConfig,
  type Part} from "@google/genai";
import {StageError,type Stage} from "./diagnostics.ts";
import type {ChatMessage} from "./llm.ts";
import {allowedModel} from "./model-policy.ts";
import {redactSensitive} from "./sensitive.ts";
import {readModelUsage, recordModelUsage} from "./usage.ts";

const origin="https://generativelanguage.googleapis.com";
export const GEMINI_OPENAI_BASE=origin+"/v1beta/openai";
type Route={model:string;baseUrl:string;apiKey:string};

export function directGemini(route:Pick<Route,"baseUrl"|"model">) {
  return route.baseUrl.replace(/\/$/u,"")===GEMINI_OPENAI_BASE &&
    route.model.startsWith("gemini-") && allowedModel(route.model,route.baseUrl);
}

export function nativeGemini(route:Pick<Route,"baseUrl"|"model">) {
  return process.env.GEMINI_TRANSPORT!=="compat" && directGemini(route);
}

async function generate(route:Route,contents:Content[],options:GenerateContentConfig,signal:AbortSignal,
  kind:"chat"|"transcription") {
  const model=route.model;
  if(!nativeGemini(route) || !route.apiKey.trim() || !/^[A-Za-z0-9._-]+$/u.test(model))
    throw new StageError("provider","Invalid Gemini route");
  const endpoint=origin+"/v1beta/models/"+model+":generateContent";
  let result;
  try {
    const client=new GoogleGenAI({apiKey:route.apiKey,enterprise:false,apiVersion:"v1beta",
      httpOptions:{baseUrl:origin,fetch:async(url,init)=>{
        if(String(url)!==endpoint || init?.method!=="POST") throw new StageError("provider","Unexpected Gemini endpoint");
        const res=await fetch(endpoint,{...init,redirect:"error",signal});
        if(!res.ok){
          await res.body?.cancel();
          throw new StageError("provider","Gemini request failed with HTTP "+res.status,res.status);
        }
        return res;
      }}});
    result=await client.models.generateContent({model,contents,config:{...options,abortSignal:signal,
      automaticFunctionCalling:{disable:true},automaticContinuation:false}});
  } catch(e) {
    if(signal.aborted) throw new StageError("timeout","Gemini deadline reached");
    if(e instanceof StageError) throw e;
    throw new StageError(e instanceof TypeError?"network":"provider","Gemini request failed");
  }
  const usage=readModelUsage(result);
  await recordModelUsage({kind,model,usage});
  const candidate=result.candidates?.[0];
  if(candidate?.finishReason==="MAX_TOKENS") throw new StageError("truncated","Incomplete Gemini response");
  if(candidate?.finishReason!=="STOP" || !candidate.content?.parts?.length)
    throw new StageError("incomplete","Gemini response did not finish");
  const parts=candidate.content.parts;
  const text=parts.filter(p=>!p.thought && p.text).map(p=>p.text).join("").trim();
  return {parts,text,usage};
}

const signedTurns=new WeakMap<ChatMessage,Part[]>();
function messagesForGemini(messages:ChatMessage[]){
  const system:string[]=[];
  const contents:Content[]=[];
  const pending=new Map<string,{id?:string;name:string}>();
  for(const message of messages){
    const {role,content}=message;
    if(role==="system" && typeof content==="string"){
      system.push(redactSensitive(content));
      continue;
    }
    if(role==="tool"){
      const call=pending.get(message.tool_call_id!);
      if(!call || typeof content!=="string") throw new StageError("invalid_schema","Unmatched tool result");
      const part={functionResponse:{...call,response:{output:redactSensitive(content)}}};
      const last=contents.at(-1);
      if(last?.parts?.[0]?.functionResponse) last.parts.push(part);
      else contents.push({role:"user",parts:[part]});
      pending.delete(message.tool_call_id!);
      continue;
    }
    if(message.tool_calls?.length){
      const signed=signedTurns.get(message);
      if(!signed) throw new StageError("invalid_schema","Tool exchange lost its context");
      const calls=signed.filter(p=>p.functionCall);
      message.tool_calls.forEach((c,i)=>pending.set(c.id,{name:c.function.name,id:calls[i].functionCall?.id}));
      contents.push({role:"model",parts:signed});
      continue;
    }
    const parts:Part[]=Array.isArray(content)?content.map(part=>{
      if(part.type==="text") return {text:redactSensitive(part.text)};
      const url=part.image_url.url;
      const marker=url.indexOf(";base64,");
      if(!url.startsWith("data:image/") || marker<12) throw new StageError("invalid_schema","Invalid inline image");
      return {inlineData:{mimeType:url.slice(5,marker),data:url.slice(marker+8)}};
    }):[{text:redactSensitive(content??"")}];
    contents.push({role:role==="assistant"?"model":"user",parts});
  }
  return {contents,systemInstruction:system.join("\n\n") || undefined};
}

type Tool={function:{name:string;description?:string;parameters?:object}};
export type Decision={schema:object;firstStage?:Stage};
export async function nativeChat(route:Route,messages:ChatMessage[],signal:AbortSignal,
  tools?:object[],disableTools?:boolean,maxOutputTokens?:number,decision?:Decision){
  const {contents,systemInstruction}=messagesForGemini(messages);
  const options:GenerateContentConfig={systemInstruction,maxOutputTokens};
  if(decision){
    options.responseMimeType="application/json";
    options.responseJsonSchema=decision.schema;
    if(route.model==="gemini-4-hydrogen" && ["planner","writer","brief language"].includes(decision.firstStage??"")){
      options.thinkingConfig={thinkingLevel:ThinkingLevel.LOW};
    }
  }
  if(tools?.length){
    options.tools=[{functionDeclarations:(tools as Tool[]).map(({function:fn})=>({
      name:fn.name,description:fn.description,parametersJsonSchema:fn.parameters
    }))}];
    if(disableTools) options.toolConfig={functionCallingConfig:{mode:FunctionCallingConfigMode.NONE}};
  }
  const {parts,text,usage}=await generate(route,contents,options,signal,"chat");
  const message:ChatMessage={role:"assistant",content:text || null};
  const calls=parts.filter(p=>p.functionCall);
  if(calls.length){
    if(!tools?.length || disableTools) throw new StageError("invalid_reply","Unexpected Gemini tool request");
    message.tool_calls=calls.map(({functionCall:fn})=>{
      if(!fn?.name) throw new StageError("invalid_schema","Invalid Gemini tool request");
      return {id:fn.id??randomUUID(),type:"function",function:{name:fn.name,arguments:JSON.stringify(fn.args??{})}};
    });
    signedTurns.set(message,parts.map(p=>{
      if(p.functionCall){
        const {id,name,args}=p.functionCall;
        return {functionCall:{id,name,args},thoughtSignature:p.thoughtSignature};
      }
      if(p.thought || p.text===undefined) throw new StageError("invalid_reply","Unexpected Gemini tool context");
      return {text:redactSensitive(p.text),thoughtSignature:p.thoughtSignature};
    }));
  }
  return {message,usage,finishReason:"stop"};
}

export async function nativeSpeech(route:Route,prompt:string,audio:Buffer,mimeType:string,signal:AbortSignal){
  const {text,usage,parts}=await generate(route,[{role:"user",parts:[{text:prompt},
    {inlineData:{mimeType,data:audio.toString("base64")}}]}],
    route.model==="gemini-4-hydrogen"?{thinkingConfig:{thinkingLevel:ThinkingLevel.LOW}}:{},signal,"transcription");
  if(!text || parts.some(p=>p.functionCall)) throw new StageError("incomplete","No complete Gemini transcript");
  return {text,usage,model:route.model};
}
