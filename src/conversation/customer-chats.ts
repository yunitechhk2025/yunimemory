import {isSimplified,say,type Language} from "../language.ts";
import { statusContext,type LinkedSource,type StatusContext } from "../customer/status.ts";
import { activeRevision } from "../customer/store.ts";
import { pool } from "../db.ts";
import { config } from "../config.ts";
import { numberADigits } from "../number-a.ts";
import { redactSensitive } from "../sensitive.ts";
import { readHistory } from "../intelligence/history.ts";
import type { Period } from "./activity.ts";

import { consoleReader,permission,type CustomerAccess } from "../customer/access.ts";
export { consoleReader,type CustomerAccess };
export const archiveSpeakers={inbound:"contact",outbound:"team"} as const;
export type ArchiveDirection=keyof typeof archiveSpeakers;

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

export async function customerEvidence(a:CustomerAccess,target:string,open:{
  text:string;overview:boolean;status:boolean;whatsAppOnly:boolean;chinese:boolean;period?:Period;sources?:readonly LinkedSource[];
},mode?:"draft"|"documents"|"question",lang?:Language) {
  const {chinese,overview,status,whatsAppOnly}=open;
  const question = overview
    ? (chinese ? "根據 WhatsApp 對話，用四行、最多 180 個中文字概括聯絡人的需要、最新進展、待確認事項和一個建議行動。"
      : "Give an overview of this WhatsApp contact in four short lines, at most 100 words. Cover their main need, latest development, open decision and one recommended next step.")
    : open.text;
  const linkedContext=async():Promise<StatusContext|undefined>=>{
    if (whatsAppOnly) return {coverage:"WhatsApp",facts:[],complete:true};
    if (mode==="documents") {
      const drive=open.sources?.includes("Drive")===true;
      return a===consoleReader || !config.linked || !drive
        ? {coverage:isSimplified(lang)?"只能核对对话中提到的文件":chinese?"只可核對對話中提到的文件":"Only document references in chats are available",facts:[],complete:!drive}
        : statusContext(a,target,chinese,"Drive",lang,open.period,open.sources);
    } else if (status || overview) {
      if (overview || open.sources?.length===0) return {coverage:"WhatsApp",facts:[],complete:true};
      return a===consoleReader || !config.linked
        ? {coverage:chinese?"控制台預覽只包含 WhatsApp":"WhatsApp only in console preview",facts:[],complete:false}
        : statusContext(a,target,chinese,undefined,lang,open.period,open.sources);
    }
  };
  const [history,context]=await Promise.all([
    readHistory(a,target,open.period,"analysis",open.text),
    linkedContext(),
  ]);
  const evidence=history.messages.map(({hkt,speaker,body})=>{
    const label=speaker==="inbound"?say(lang,"Contact","联系人","聯絡人"):say(lang,"Team","团队","團隊");
    const description=body??say(lang,"Unreadable message","无法读取的消息","無法讀取的訊息");
    return `[${hkt} · ${label}] ${description}`;
  }).join("\n");
  const authorize = async () => {
    const params:unknown[] = [config.archiveId,target];
    const check=permission(a,params);
    const version=context?.revision;
    const result=await pool.query(`SELECT 1 WHERE ${check}
      AND ($${params.push(version)}::uuid IS NULL OR $${params.length} IN (${activeRevision} AND d.phone=$2 AND d.session_id=$1))`,params);
    return result.rowCount===1;
  };
  return {question:redactSensitive(question),evidence,coverage:history.coverage,authorize,context,mode};
}
