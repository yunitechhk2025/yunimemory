import {config} from "../config.ts";
import {estimateTextTokens} from "../context-budget.ts";
import {archiveSpeakers,resolveCustomer,type ArchiveDirection} from "../conversation/customer-chats.ts";
import {historyTerms} from "./history-retrieval.ts";
import type {Activity} from "../conversation/activity.ts";
import type {CustomerAccess} from "../customer/access.ts";
import {StageError} from "../diagnostics.ts";
import {historyExcerpt} from "./history.ts";
import {archiveAttribution,decide,record,type Authorize} from "./model.ts";
import type {Entry,Evidence} from "./evidence.ts";

type Read=(goal:Activity,depth:number,deadline:number,terms:string[],prior:string[])=>Promise<{entries:Entry[];row:{through:string|null;total:number}}>;
type Message={speaker:ArchiveDirection;hkt:string;body:string|null};
type Person={ref:string;position?:number;status:"activity"|"noActivity"|"outsideCriteria";totalMessages:number;messages:Message[];limited:boolean;
  budgetLimited?:boolean;unreadableMessages?:number;shortenedMessages?:number};
const tokenCost=(value:unknown)=>estimateTextTokens(JSON.stringify(value));
const researchStep={
  type:"object",properties:{next:{type:"boolean"},older:{type:"array",maxItems:4,items:{type:"string"}}},
  required:["next","older"],additionalProperties:false
};
export function expansion(value:unknown,more:boolean,eligible:string[]){
  if(!record(value) || Object.keys(value).length!==2 || typeof value.next!=="boolean" ||
    !Array.isArray(value.older) || value.older.length>4 || new Set(value.older).size!==value.older.length ||
    value.older.some(ref=>typeof ref!=="string" || !eligible.includes(ref)) ||
    value.next && (!more || value.older.length)) return;
  return {next:value.next,older:value.older as string[]};
}

function pack(entry:Entry,ref:string,position:number|undefined,budget:number,terms:string[]):Person|undefined{
  if(entry.status==="unavailable") throw Error("Unverified contact");
  const person:Person={ref,position,status:entry.status??"activity",totalMessages:entry.n,messages:[],limited:false};
  if(person.status!=="activity") return tokenCost(person)<=budget?person:undefined;
  const rows=entry.samples??[];
  const selected=new Map<(typeof rows)[number],Message>();
  let remaining=budget-tokenCost({...person,limited:true,budgetLimited:true,unreadableMessages:entry.n,shortenedMessages:entry.n});
  if(remaining<0) return;
  const tokens=Math.max(12,Math.min(240,Math.floor(remaining/Math.min(5,Math.max(1,rows.length)))-26));
  let unreadable=0,shortened=0;
  for(const row of rows.toSorted((a,b)=>(a.priority??0)-(b.priority??0))){
    const full=historyExcerpt(row.type??"text",row.body,terms,720,240);
    const smaller=full.body && estimateTextTokens(full.body)>tokens;
    const excerpt=smaller?historyExcerpt(row.type??"text",row.body,terms,720,tokens):full;
    const message={speaker:row.speaker,hkt:row.hkt,body:excerpt.body};
    const cost=tokenCost(message)+1;
    if(cost>remaining){
      person.budgetLimited=true;
      continue;
    }
    selected.set(row,message);
    remaining-=cost;
    if(smaller) person.budgetLimited=true;
    if(!excerpt.body) unreadable++;
    else if(excerpt.truncated) shortened++;
  }
  person.messages=rows.flatMap(row=>selected.get(row)??[]);
  person.limited=unreadable>0 || shortened>0 || person.messages.length<entry.n;
  if(unreadable) person.unreadableMessages=unreadable;
  if(shortened) person.shortenedMessages=shortened;
  return person;
}

export async function investigate(scope:CustomerAccess,goal:Activity,question:string,authorize:Authorize,
  targets:string[]|undefined,read:Read,display:(row:Entry)=>string):Promise<Evidence>{
  const deadline=performance.now()+18_000;
  const guard=async()=>{
    if(!await authorize()) throw new StageError("access","Customer scope expired");
  };
  await guard();
  const unresolved=():Evidence=>({facts:{unresolvedIndividual:true,askForOneIdentifier:true,comparisonUnavailable:true},
    names:new Map<string,string>(),required:[],authorize});
  if(targets){
    const matches=await Promise.all(targets.map(t=>resolveCustomer(scope,t)));
    await guard();
    const subjects=matches.flatMap(m=>m?[m.phone]:[]);
    if(new Set(subjects).size!==targets.length) return unresolved();
    goal={...goal,subjects};
  }
  if(goal.subjects?.length===0) return unresolved();
  const names=new Map<string,string>(),candidates:string[]=[],people:Person[]=[];
  const {current,prior}=historyTerms(question);
  const terms=[...current,...prior];
  const start=goal.offset??0;
  let budget=Math.min(10000,Math.floor(config.agent.contextWindowTokens/3));
  let total=goal.subjects?.length??0,through=goal.listThrough??"0";
  let budgetLimited=false,readInterrupted=false;
  const facts=()=>{
    const reviewed=people.length;
    const more=start+reviewed<total;
    const coverage={reviewed,total,more,offset:start,
      complete:!start && !more && !readInterrupted && !people.some(p=>p.limited),
      ...(budgetLimited || people.some(p=>p.budgetLimited)?{budgetLimited:true}:{}),...(readInterrupted && {readInterrupted})};
    return {report:"investigate",source:"Synced direct WhatsApp conversations, newest messages first, Hong Kong time",...archiveSpeakers,
      period:goal.period??"all synced dates",selection:goal.selection,criteria:[...goal.within??[],goal.filter],
      nameOnly:goal.nameOnly,coverage,people,
      ...(goal.subjects && {order:"Supplied contact order. Position indicates the original request position.",
        statusMeaning:"noActivity means the contact was verified but had no synced activity in this period. outsideCriteria means there was activity and the requested criteria excluded it."})};
  };
  let older:string[]=[];
  const depthLimit=Math.min(Math.floor(config.agent.humanHistoryLimit),24);
  const depths=new Map<string,number>();
  for(let round=0;round<3;round++){
    await guard();
    if(performance.now()>=deadline){readInterrupted=true;break}
    const subjects=older.length?older.map(r=>candidates[people.findIndex(person=>person.ref===r)]):goal.subjects;
    const depth=Math.min(depthLimit,older.length?(older.some(ref=>(depths.get(ref)??0)>=16)?24:16):5);
    const page={...goal,subjects,offset:older.length?0:start+people.length,listThrough:round?through:goal.listThrough};
    const result=await read(page,depth,deadline,current,prior).catch(async error=>{
      await guard();
      if(!round) throw error;
    });
    if(!result){readInterrupted=true;break}
    await guard();
    if(!round){
      total=result.row.total;
      through=goal.listThrough??result.row.through??"0";
    }
    if(!result.entries.length) break;
    const before=budget;
    for(const [rowIndex,entry] of result.entries.entries()){
      const index=candidates.indexOf(entry.id);
      if(index>=0 && !older.includes(people[index].ref) || index<0 && older.length) throw Error("Changed evidence scope");
      const position=goal.subjects?start+people.length+1:undefined;
      if(entry.status==="unavailable"){
        if(older.length) throw new StageError("access","Customer scope changed");
        return unresolved();
      }
      const ref="{C"+((index<0?people.length:index)+1)+"}";
      const existing=people[index];
      const previousCost=existing?tokenCost(existing):0;
      const allowance=Math.floor(budget/(result.entries.length-rowIndex))+previousCost;
      const person=pack(entry,ref,existing?.position??position,allowance,terms);
      if(!person){
        budgetLimited=true;
        if(!older.length) break;
        continue;
      }
      depths.set(ref,depth);
      if(existing && person.messages.length<existing.messages.length){
        budgetLimited=true;
        continue;
      }
      budget-=tokenCost(person)-previousCost;
      if(existing) people[index]=person;
      else {
        names.set(ref,display(entry));
        people.push(person);
        candidates.push(entry.id);
      }
    }
    const {coverage}=facts();
    const eligible=people.filter(p=>p.status==="activity" && (depths.get(p.ref)??0)<Math.min(depthLimit,p.totalMessages)).map(p=>p.ref);
    if(round===2 || budget===before || budget<300 || (!coverage.more && !eligible.length) || performance.now()+1000>=deadline) break;
    const choice=await decide("sales",
      "Decide whether this question needs more evidence. Return next true and older [] for the next page of contacts, "+
      "or next false and older containing up to four eligible reference tokens to inspect a wider sample of earlier context or corrections. "+
      "Use next false and older [] to finish if sufficient. Never conclude absence or full coverage from a sample."+archiveAttribution,
      {question,facts:facts(),eligible},authorize,v=>expansion(v,coverage.more,eligible),1,researchStep,deadline)
      .catch(async()=>{await guard();return undefined});
    if(!choice || !choice.next && !choice.older.length) break;
    older=choice.older;
  }
  await guard();
  const result=facts();
  const required=goal.subjects && !goal.nameOnly && total<=4?[...names.keys()]:[];
  if(!result.coverage.complete) required.push(String(people.length),String(total));
  return {facts:result,names,candidates,required,authorize,scope:{...goal,total,shown:people.length,pageSize:people.length,listThrough:through}};
}
