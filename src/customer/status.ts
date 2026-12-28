import {isSimplified,type Language} from "../language.ts";
import { permission,type CustomerAccess,consoleReader } from "./access.ts";
import { directory, verifiedCustomer, fresh } from "./store.ts";
import { sources, type Snapshot } from "./sources.ts";
import { pool } from "../db.ts";
import { fitTextTokens } from "../context-budget.ts";
import type { Period } from "../conversation/activity.ts";

export type LinkedSource = typeof sources[number];

function hkt(at:Date|string) {
  return new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Hong_Kong",dateStyle:"short",timeStyle:"short"}).format(new Date(at));
}

export interface StatusContext {
  revision?:string;
  coverage:string;
  facts:string[];
  complete?:boolean;
}

export async function statusContext(scope:Exclude<CustomerAccess,typeof consoleReader>,target:string,chinese:boolean,
  only?:"Drive",lang?:Language,period?:Period,allowlist?:readonly LinkedSource[]):Promise<StatusContext> {
  const selected=sources.filter(name=>(!only || name===only) && (!allowlist || allowlist.includes(name)));
  if (!selected.length) return {coverage:"WhatsApp",facts:[],complete:true};
  const params:unknown[]=[selected];
  const access=permission(scope,params);
  const {rows:[row]}=await pool.query<{revision:string;checked_at:Date;fresh:boolean;snapshot:Snapshot}>(`
    SELECT l.revision,l.checked_at,${fresh} AS fresh,
      (SELECT coalesce(jsonb_object_agg(key,value),'{}') FROM jsonb_each(l.snapshot) WHERE key=ANY($1::text[])) AS snapshot
    FROM ${directory}
    WHERE ${verifiedCustomer} AND d.phone=$${params.push(target)} AND ${access}`,params);
  if (!row?.fresh) {
    const reason=!row ? (isSimplified(lang)?"未关联客户邮箱或 Google":chinese?"未連結客戶電郵或 Google":"customer email or Google not linked")
      : row.checked_at ? (isSimplified(lang)?"同步资料已过期":chinese?"同步資料已過期":"sync out of date") : (chinese?"等待同步":"sync pending");
    return {coverage:"WhatsApp · "+reason,facts:[],complete:false};
  }
  const facts:string[]=[];
  const coverage=["WhatsApp"];
  const pages=selected.map(name=>{
    const page=row.snapshot[name];
    const records=(page?.records??[]).map(record=>({...record,hkt:hkt(record.at)})).filter(record=>{
      const day=record.hkt.slice(0,10);
      return !period || day>=period.start && day<=period.end;
    });
    const note=!page ? (isSimplified(lang)?"无法读取":chinese?"未能讀取":"unavailable") : !records.length ? (isSimplified(lang)?"没有匹配":chinese?"未有匹配":"no matches")
      : String(records.length);
    const partial=Boolean(page && (page.limited || period));
    coverage.push(name+" "+note+(partial ? (chinese?"（部分）":" (partial)") : ""));
    return {name,records,complete:Boolean(page && !partial)};
  });
  let truncated=false;
  for (let i=0;i<6;i++) {
    for (const {name,records} of pages) {
      const record=records[i];
      if (!record) continue;
      const text=fitTextTokens(record.text,150);
      truncated ||= text!==record.text;
      facts.push(`[${record.hkt} · ${name} · ${record.label}] ${text}`);
    }
  }
  return {revision:row.revision,coverage:coverage.join(" · ")+" · "+hkt(row.checked_at)+" HKT",facts,
    complete:!truncated && pages.every(page=>page.complete && page.records.length<=6)};
}

export const statusInstructions = "Summarize one customer's current position, newest material change, any outstanding decision or risk, and one recommended next step. "+
  "Use short lines in the question's language. Cite the source and Hong Kong date for each key fact. "+
  "Order facts by event time. Distinguish future meetings and RSVPs from completed work. A modified file name proves neither its contents nor agreement. "+
  "Email snippets can be incomplete and a sender address is not proof of identity. Check for contradictions and name the unresolved question. "+
  "A missing match or unavailable source is not evidence that something never happened. Do not invent deadlines or who owes a reply.";
