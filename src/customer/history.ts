import {isSimplified,type Language} from "../language.ts";
import type { StatusContext } from "./status.ts";

export function statusHistory<T extends {id:string;time:string;text:string;speaker:string;topic:number}>(items:T[]) {
  const readable=items.filter(item=>item.text.trim() && !/^\[(?:LOGIN DETAILS HIDDEN|.*no readable content|.*unavailable|Sensitive attachment blocked|Attachment could not be safely processed)\]$/iu.test(item.text.trim()));
  readable.sort((a,b)=>b.time.localeCompare(a.time) || b.id.length-a.id.length || b.id.localeCompare(a.id));
  const priorities=new Set<string>();
  const recent=new Set<string>();
  for (const item of readable) {
    if (recent.size<3) recent.add(item.id);
  }
  for (const predicate of [
    (item:T)=>item.speaker==="Customer",
    (item:T)=>item.speaker==="Staff",
    (item:T)=>item.topic===3,
    (item:T)=>item.topic===4,
    (item:T)=>item.topic===2,
  ]) {
    const match=readable.find(predicate);
    if (match) priorities.add(match.id);
  }
  const rank=(item:T)=>recent.has(item.id)?0:priorities.has(item.id)?1:2;
  return readable.sort((a,b)=>rank(a)-rank(b));
}

export function statusFallback(evidence:string,context:StatusContext,chinese:boolean,lang?:Language) {
  const heading=isSimplified(lang)?"未能生成分析，以下是可核实的近期记录。":chinese?"未能生成分析，以下是可核實的近期紀錄。":"Analysis unavailable. Recent records are below.";
  const next=isSimplified(lang)?"请核对最新要求和团队的承诺，再确认待办事项。":chinese?"下一步請核對最新要求和同事的承諾，再確認有沒有待覆事項。":
    "Next step — Check the latest customer request against the team’s last reply before following up.";
  const lines=evidence.split("\n").filter(line=>/^\[\d{4}-\d\d-\d\d /u.test(line) && !/\[LOGIN DETAILS HIDDEN\]/u.test(line)).slice(0,3);
  return [heading,...lines,...context.facts.slice(0,3),next].join("\n");
}
