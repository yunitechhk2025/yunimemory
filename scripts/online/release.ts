import {createHmac,timingSafeEqual} from "node:crypto";
import {checks,type Result} from "./policy.ts";

export type Identity={version:string;model:string;transport:string;day:string};
type Previous=Identity & {unchanged:boolean;mode:string;stop:string;checks:Result[];totalAttempts:number};

export function seal(report:string,key:string){
  return createHmac("sha256",key).update("local-yuni-release-v1\0").update(report).digest("hex");
}

export function resume(report:string,signature:string,identity:Identity,key:string,limit:number):Previous{
  if(!/^[a-f0-9]{64}$/.test(signature) || !timingSafeEqual(Buffer.from(signature),Buffer.from(seal(report,key))))
    throw Error("Release checkpoint integrity check failed");
  const r=JSON.parse(report) as Previous;
  if(r.unchanged!==true || r.mode!=="release" || !["quota","outage"].includes(r.stop) ||
    !stableRun(r,identity) ||
    !Number.isSafeInteger(r.totalAttempts) || r.totalAttempts<1 || r.totalAttempts>=limit ||
    r.checks.length!==51 || new Set(r.checks.map(c=>c.id)).size!==51)
    throw Error("Incompatible or exhausted release checkpoint");
  return r;
}

export function stableRun(start:Identity,end:Identity){
  return start.version===end.version && start.day===end.day && start.model===end.model && start.transport===end.transport;
}

export function sequence(rows:Result[],prior:Result[],stopped:()=>boolean,ready:()=>Promise<void>){
  let through=0, replayUntil=0;
  return async(id:string,groupSize=1)=>{
    const index=rows.length;
    if(prior.length){
      if(prior[index]?.id!==id) throw Error("Release case order changed");
      if(index>=through && index>=replayUntil){
        const group=prior.slice(index,index+groupSize);
        through=group.length===groupSize && group.every(c=>["pass","mismatch","invalid_output"].includes(c.outcome))
          ? index+groupSize : index;
        if(through===index) replayUntil=index+groupSize;
      }
      if(index<through){
        const row={...prior[index],restored:true};
        rows.push(row);
        return row;
      }
    }
    if(stopped()){
      const row:Result={id,outcome:"blocked",ms:0,stages:[]};
      rows.push(row);
      return row;
    }
    await ready();
  };
}

export let begin=sequence(checks,[],()=>false,async()=>{});
export function prepare(prior:Result[],stopped:()=>boolean,ready:()=>Promise<void>){
  begin=sequence(checks,prior,stopped,ready);
}
