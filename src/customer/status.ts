import {isSimplified,type Language} from "../language.ts";
import { permission,type CustomerAccess,consoleReader } from "./access.ts";
import { directory, verifiedCustomer, fresh } from "./store.ts";
import { sources, type Snapshot } from "./sources.ts";
import { pool } from "../db.ts";
import { fitTextTokens } from "../context-budget.ts";

function hkt(at:Date|string) {
  return new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Hong_Kong",dateStyle:"short",timeStyle:"short"}).format(new Date(at));
}

export interface StatusContext {
  revision?:string;
  coverage:string;
  facts:string[];
}

export async function statusContext(scope:Exclude<CustomerAccess,typeof consoleReader>,target:string,chinese:boolean,only?:"Drive",lang?:Language):Promise<StatusContext> {
  const params:unknown[]=[];
  const access=permission(scope,params);
  const {rows:[row]}=await pool.query<{revision:string;checked_at:Date;fresh:boolean;snapshot:Snapshot}>(`
    SELECT l.revision,l.checked_at,${fresh} AS fresh,l.snapshot FROM ${directory}
    WHERE ${verifiedCustomer} AND d.phone=$${params.push(target)} AND ${access}`,params);
  if (!row?.fresh) {
    const reason=!row ? (isSimplified(lang)?"未关联客户邮箱或 Google":chinese?"未連結客戶電郵或 Google":"customer email or Google not linked")
      : row.checked_at ? (isSimplified(lang)?"同步资料已过期":chinese?"同步資料已過期":"sync out of date") : (chinese?"等待同步":"sync pending");
    return {coverage:"WhatsApp · "+reason,facts:[]};
  }
  const selected=only ? [only] : sources;
  const facts:string[]=[];
  const coverage=["WhatsApp"];
  for (const name of selected) {
    const page=row.snapshot[name];
    const note=!page ? (isSimplified(lang)?"无法读取":chinese?"未能讀取":"unavailable") : !page.records.length ? (isSimplified(lang)?"没有匹配":chinese?"未有匹配":"no matches")
      : String(page.records.length);
    coverage.push(name+" "+note+(page?.limited ? (chinese?"（部分）":" (partial)") : ""));
  }
  for (let i=0;i<6;i++) {
    for (const name of selected) {
      const record=row.snapshot[name]?.records[i];
      if (record) facts.push(`[${hkt(record.at)} · ${name} · ${record.label}] ${fitTextTokens(record.text,150)}`);
    }
  }
  return {revision:row.revision,coverage:coverage.join(" · ")+" · "+hkt(row.checked_at)+" HKT",facts};
}

export const statusInstructions = "Summarize one customer's current position, newest material change, any outstanding decision or risk, and one recommended next step. "+
  "Use short lines in the question's language. Cite the source and Hong Kong date for each key fact. "+
  "Order facts by event time. Distinguish future meetings and RSVPs from completed work. A modified file name proves neither its contents nor agreement. "+
  "Email snippets can be incomplete and a sender address is not proof of identity. Check for contradictions and name the unresolved question. "+
  "A missing match or unavailable source is not evidence that something never happened. Do not invent deadlines or who owes a reply.";
