import {createCipheriv,createDecipheriv,createHash,createHmac,randomBytes,randomUUID} from "node:crypto";
import {performance} from "node:perf_hooks";
import {pool} from "../db.ts";
import {config} from "../config.ts";
import {StageError} from "../diagnostics.ts";
import type {Thread,Task,Exchange} from "../conversation/follow-up.ts";
import {screened} from "../intelligence/turn-memory.ts";

function hash(token:string) {
  return createHash("sha256").update(token).digest("hex");
}
function key(token:string) {
  return createHmac("sha256",config.adminPassword).update(JSON.stringify(["preview",config.archiveId,token])).digest();
}
function seal(thread:Thread,token:string) {
  const iv=randomBytes(12);
  const cipher=createCipheriv("aes-256-gcm",key(token),iv);
  return Buffer.concat([iv,cipher.update(JSON.stringify(thread)),cipher.final(),cipher.getAuthTag()]);
}
function open(data:Buffer,token:string):Thread {
  const cipher=createDecipheriv("aes-256-gcm",key(token),data.subarray(0,12));
  cipher.setAuthTag(data.subarray(-16));
  return JSON.parse(Buffer.concat([cipher.update(data.subarray(12,-16)),cipher.final()]).toString());
}

export async function previewTurn<T extends {private:boolean;text:string;task?:Task}>(
  token:string|undefined,question:string,run:(thread?:Thread)=>Promise<T>,initial:Exchange[]=[],onFailed?:(focus:string)=>void
){
  const lease=randomUUID();
  const id=token && hash(token);
  const claim=id && (await pool.query(`UPDATE preview_turn_memory SET lease=$2,leased_until=clock_timestamp()+interval '3 minutes'
    WHERE token_hash=$1 AND expires_at>clock_timestamp() AND (lease IS NULL OR leased_until<=clock_timestamp())
    RETURNING sealed`,[id,lease])).rows[0];
  const now=()=>performance.timeOrigin+performance.now();
  let thread:Thread|undefined;
  let answering=false;
  try{
    if(claim && token){
      thread=open(claim.sealed,token);
      thread.tasks=thread.tasks.filter(t=>t.expires!==undefined && t.expires>now());
    }
    answering=true;
    const result=await run(thread);
    answering=false;
    if(!thread && !result.private) return {result};
    const tasks=(thread?.tasks??[]).map(t=>({...t,active:false}));
    const task=result.task;
    if(task){
      const same=tasks.findIndex(t=>t.request===task.request);
      if(same>=0) tasks.splice(same,1);
      const background=task.background && task.background.expires>now()?
        {...task.background,request:screened(task.background.request)}:undefined;
      tasks.unshift({...task,background,request:screened(task.request),expires:now()+900_000,active:true});
    }
    const turns=(thread?.turns??initial).slice(-7);
    turns.push({question:screened(question),status:"answered",private:result.private,
      answer:result.private?undefined:screened(result.text)});
    const previousReply=task && result.private ? screened(result.text):undefined;
    const next=randomUUID();
    const saved=await pool.query(`WITH consumed AS (
      DELETE FROM preview_turn_memory WHERE token_hash=$1 AND lease=$2
        AND leased_until>clock_timestamp() AND expires_at>clock_timestamp() RETURNING token_hash
      ) INSERT INTO preview_turn_memory(token_hash,sealed)
      SELECT $3,$4 WHERE $1::text IS NULL OR EXISTS(SELECT 1 FROM consumed)`,
      [claim?id:null,lease,hash(next),seal({previousReply,turns,tasks:tasks.slice(0,4)},next)]);
    if(!saved.rowCount) throw new StageError("access","Preview expired");
    return {result,focus:next};
  } catch(err) {
    if(answering && onFailed && !(err instanceof StageError && err.reason==="access")){
      const retry=claim && token?token:randomUUID();
      const turns=(thread?.turns??initial).slice(-7);
      turns.push({question:screened(question),private:true,status:"failed"});
      const data=seal({turns,tasks:thread?.tasks??[]},retry);
      const saved=claim ? await pool.query(`UPDATE preview_turn_memory SET sealed=$3,lease=NULL,leased_until=NULL
        WHERE token_hash=$1 AND lease=$2 AND expires_at>clock_timestamp() AND leased_until>clock_timestamp()`,[id,lease,data]):
        await pool.query("INSERT INTO preview_turn_memory(token_hash,sealed) VALUES ($1,$2)",[hash(retry),data]);
      if(saved.rowCount) onFailed(retry);
    }else if(claim) {
      await pool.query("UPDATE preview_turn_memory SET lease=NULL,leased_until=NULL WHERE token_hash=$1 AND lease=$2",[id,lease]);
    }
    throw err;
  }
}
