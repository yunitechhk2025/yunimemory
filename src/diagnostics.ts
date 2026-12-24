import { AsyncLocalStorage } from "node:async_hooks";

const stages = ["download", "transcription", "conversion", "speech", "authorize", "history", "evidence",
  "planner", "scope review", "sales", "memory", "memory source", "wiki", "consent", "mutation audit",
  "workspace", "tool", "chat", "video", "writer", "verifier", "format", "prepare", "delivery", "receipt",
  "memory preview", "brief language"] as const;
export type Stage = typeof stages[number];
const reasons = ["access", "timeout", "network", "provider", "invalid_json", "invalid_schema",
  "incomplete", "truncated", "missing_facts", "rejected", "missing_model", "storage", "unavailable", "invalid_reply",
  "not_confirmed", "window", "failed"] as const;
export type Reason = typeof reasons[number];
export type Timing = {stage:Stage;ms:number;reason?:Reason;http?:number;attempt?:number};
export const timings = new AsyncLocalStorage<Timing[]>();

export function safeTimings(value:unknown):Timing[] {
  if(!Array.isArray(value)) return [];
  const result:Timing[]=[];
  for(const item of value) {
    if(!item || !stages.includes(item.stage) || !Number.isSafeInteger(item.ms) || item.ms<0) continue;
    const timing:Timing={stage:item.stage,ms:item.ms};
    if(reasons.includes(item.reason)) timing.reason=item.reason;
    if(Number.isInteger(item.http) && item.http>=100 && item.http<=599) timing.http=item.http;
    if(Number.isInteger(item.attempt) && item.attempt>0 && item.attempt<=100) timing.attempt=item.attempt;
    result.push(timing);
  }
  return result;
}

export class StageError extends Error {
  constructor(reason:Reason, message:string, http?:number) {
    super(message);
    this.reason=reason;
    if(http && Number.isInteger(http) && http>=100 && http<=599) this.http=http;
  }
  readonly reason:Reason;
  readonly http?:number;
}

export function failure(err:unknown):Reason {
  if(err instanceof StageError) return err.reason;
  if(err instanceof Error && ["TimeoutError","AbortError"].includes(err.name)) return "timeout";
  if(err instanceof SyntaxError) return "invalid_json";
  if(err instanceof TypeError && err.message==="fetch failed") return "network";
  if(err instanceof Error && "code" in err && typeof err.code==="string" &&
    ["ENOENT","ENOSPC","EIO","EACCES","ECONNREFUSED"].includes(err.code)) return "storage";
  return "failed";
}

export function elapsed(start:number) {
  return Math.max(0,Math.round(performance.now()-start));
}

export function mark(stage:Stage,start:number,reason?:Reason,attempt?:number,http?:number) {
  const list=timings.getStore();
  if(!list) return;
  if(list.length>=64) list.shift();
  list.push({stage,ms:elapsed(start),reason,attempt,http});
}

export async function measure<T>(stage:Stage,run:()=>Promise<T>):Promise<T>{
  const start=performance.now();
  try {
    const value=await run();
    mark(stage,start);
    return value;
  } catch(err) {
    mark(stage,start,failure(err),undefined,err instanceof StageError?err.http:undefined);
    throw err;
  }
}
