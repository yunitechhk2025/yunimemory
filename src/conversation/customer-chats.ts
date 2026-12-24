import {isSimplified,type Language} from "../language.ts";
import { statusContext,type StatusContext } from "../customer/status.ts";
import { statusHistory } from "../customer/history.ts";
import { activeRevision } from "../customer/store.ts";
import { pool } from "../db.ts";
import { config } from "../config.ts";
import { numberADigits } from "../number-a.ts";
import { redactSensitive } from "../sensitive.ts";
import { customerWiki, wikiBrief } from "../sales-wiki.ts";
import { wikiTerms } from "./wiki.ts";

import { consoleReader,permission,type CustomerAccess } from "../customer/access.ts";
export { consoleReader,type CustomerAccess };

function wikiAccess(a:CustomerAccess, target:string) {
  return a===consoleReader ? {kind:"console" as const,target,search:""} :
    {kind:"boss" as const,run:a.runId,sender:a.sender,grant:a.grant,target,search:""};
}

function short(text:string, limit:number) {
  const clean = redactSensitive(text).replace(/\s+/gu," ").trim();
  return clean.length>limit ? clean.slice(0,limit-1)+"…" : clean;
}

export async function resolveCustomer(a:CustomerAccess, input:string) {
  const number = /^\+([1-9][0-9]{5,14})$/u.exec(input.replace(/[ -]/gu,""));
  if (number) return {phone:number[1],label:""};
  if (!config.linked || !/\p{L}/u.test(input)) return;
  const params:unknown[] = [config.archiveId,numberADigits,input];
  const {rows} = await pool.query(`
    SELECT c.phone_digits,c.jid=c.phone_digits||'@s.whatsapp.net' AS canonical,
      trim(c.saved_name) AS saved_name,
      lower(trim(c.saved_name))=lower($3) AS exact,
      lower(substring(c.saved_name from '[^[:space:]]+'))=lower($3) AS first_name
    FROM linked_chats c JOIN linked_sessions s ON s.id=c.session_id
    WHERE s.id=$1 AND s.phone=$2 AND NOT c.is_group AND ${permission(a,params)}
      AND lower($3) IN (lower(trim(c.saved_name)),lower(substring(c.saved_name from '[^[:space:]]+')),
        lower(trim(c.verified_name)),lower(substring(c.verified_name from '[^[:space:]]+')),
        lower(trim(c.notify_name)),lower(substring(c.notify_name from '[^[:space:]]+')))
    LIMIT 2`,params);
  if (!rows.length) return;
  if (rows.length>1) return null;
  const [row] = rows;
  const firstName = row.first_name && /^\p{L}{2,}$/u.test(input);
  if (!(row.exact || firstName) || !row.canonical || !/^[1-9][0-9]{5,14}$/u.test(row.phone_digits)) return null;
  return {phone:row.phone_digits as string,label:short(row.saved_name,60)};
}

export async function customerEvidence(a:CustomerAccess,target:string,open:{text:string;target?:string;overview:boolean;status:boolean;whatsAppOnly:boolean;chinese:boolean},mode?:"draft"|"documents"|"question",lang?:Language) {
  const {chinese,overview,status,whatsAppOnly}=open;
  const summary = status || overview || mode==="draft";
  const question = overview
    ? (chinese ? "根據 WhatsApp 對話，用四行、最多 180 個中文字概括客戶需要、最新進展、待確認事項和一個建議行動。"
      : "Give a WhatsApp customer overview in four short lines, at most 100 words. Cover their main need, latest development, open decision and one recommended next step.")
    : open.text;
  const linkedContext=async()=>{
    let context:StatusContext|undefined;
    if (mode==="documents") {
      context=a===consoleReader || !config.linked
        ? {coverage:isSimplified(lang)?"只能核对对话中提到的文件":chinese?"只可核對對話中提到的文件":"Only document references in chats are available",facts:[]}
        : await statusContext(a,target,chinese,"Drive",lang);
    } else if (status || overview) {
      context=whatsAppOnly ? {coverage:"WhatsApp",facts:[]} : a===consoleReader || !config.linked
        ? {coverage:chinese?"控制台預覽只包含 WhatsApp":"WhatsApp only in console preview",facts:[]}
        : await statusContext(a,target,chinese,undefined,lang);
    }
    return context;
  };
  const [page,context]=await Promise.all([
    customerWiki({...wikiAccess(a,target),question:summary ? undefined : question}),
    linkedContext(),
  ]);
  let items = page.items;
  if (summary) {
    items = statusHistory(items);
  } else {
    const terms = wikiTerms(question);
    const ranked = items.map(item=>({item,hits:terms.filter(term=>item.text.toLowerCase().includes(term)).length}));
    const latest = items[0]?.id;
    ranked.sort((x,y)=>Number(y.item.id===latest)-Number(x.item.id===latest) || y.hits-x.hits);
    items = ranked.map(r=>r.item);
  }
  const evidence = wikiBrief(items,Math.min(2000,Math.floor(config.agent.contextWindowTokens*0.08)),3400,lang);
  const authorize = async () => {
    const params:unknown[] = a===consoleReader ? [config.archiveId] : [];
    const check=permission(a,params);
    const version=context?.revision;
    const result=await pool.query(`SELECT 1 WHERE ${check}
      AND ($${params.push(version)}::uuid IS NULL OR $${params.length} IN (${activeRevision}))`,params);
    return result.rowCount===1;
  };
  return {question:redactSensitive(question),evidence,authorize,context,mode};
}
