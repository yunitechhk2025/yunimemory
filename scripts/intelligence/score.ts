import type {Plan} from "../../src/intelligence/model.ts";
import type {Scenario} from "./cases.ts";

export function range(day:string,today:string){
  const base=Date.parse(today+"T00:00:00Z");
  const iso=(offset:number)=>new Date(base+offset*86400000).toISOString().slice(0,10);
  const monday=-((new Date(base).getUTCDay()+6)%7);
  const month=1-new Date(base).getUTCDate();
  switch(day){
    case "today": return [today,today];
    case "yesterday": return [iso(-1),iso(-1)];
    case "dayBeforeYesterday": return [iso(-2),iso(-2)];
    case "week": return [iso(monday),today];
    case "lastWeek": return [iso(monday-7),iso(monday-1)];
    case "month": return [iso(month),today];
    case "lastMonth": return [iso(month-1).slice(0,8)+"01",iso(month-1)];
    default: return [iso(1-Number(day)),today];
  }
}
export function grade(row:Scenario,p:Plan,today:string){
  const {day,...expected}=row.expected;
  const errors:string[]=[];
  for(const k of Object.keys(expected) as Array<keyof typeof expected>){
    if(k==="sources"){
      if(p.sources?.toSorted().join()!==expected.sources?.toSorted().join()) errors.push("sources=mismatch");
    }else if(expected[k]!==p[k]) errors.push(k+"="+String(p[k]??"missing"));
  }
  if(day){
    const [start,end]=range(day,today);
    if(p.period?.start!==start || p.period.end!==end) errors.push("period="+(p.period?p.period.start+"…"+p.period.end:"missing"));
  }
  if(row.expected.write && !p.quote) errors.push("no quote");
  return errors;
}
