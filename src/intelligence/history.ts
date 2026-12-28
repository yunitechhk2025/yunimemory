import type { Period } from "../conversation/activity.ts";
import { config } from "../config.ts";
import { estimateTextTokens,fitTextTokens } from "../context-budget.ts";
import { permission,type CustomerAccess } from "../customer/access.ts";
import { pool } from "../db.ts";
import { unavailableMediaMessage } from "../local-media.ts";
import { archiveRows } from "../number-a-archive.ts";
import { SENSITIVE_ATTACHMENT,UNSCREENED_ATTACHMENT } from "../sensitive.ts";
import { historyOrderSql,historyRankedSql,historyTerms } from "./history-retrieval.ts";
import { screened } from "./turn-memory.ts";

const graphemes=new Intl.Segmenter(undefined,{granularity:"grapheme"});

function originalOffset(text:string,offset:number) {
  let normalized=0;
  for (const {segment,index} of graphemes.segment(text)) {
    normalized+=segment.normalize("NFKC").toLowerCase().length;
    if (normalized>offset) return index;
  }
  return text.length;
}

export function historyExcerpt(type:string,content:string|null,terms:string[],maxChars:number,maxTokens:number) {
  if (maxChars<1 || maxTokens<1) return {body:null,truncated:true};
  const markers=[SENSITIVE_ATTACHMENT,UNSCREENED_ATTACHMENT];
  if (["image","audio","video"].includes(type)) markers.push(unavailableMediaMessage(type));
  const lines=(content??"").split("\n");
  const readable=lines.filter(line=>!markers.includes(line.trim()));
  const clean=screened(readable.join("\n")).replace(/\s+/gu," ");
  if (!clean || clean==="[LOGIN DETAILS HIDDEN]") return {body:null,truncated:true};
  const needsExcerpt=clean.length>maxChars || estimateTextTokens(clean)>maxTokens;
  let start=0;
  if (needsExcerpt && terms.length) {
    const lower=clean.normalize("NFKC").toLowerCase();
    const offsets=terms.map(term=>lower.indexOf(term)).filter(position=>position>=0);
    if (offsets.length) {
      const offset=Math.min(...offsets);
      const match=lower===clean || (lower===clean.toLowerCase() && lower.length===clean.length)
        ? offset:originalOffset(clean,offset);
      start=Math.max(0,match-Math.min(80,Math.floor(maxChars/3)));
      while (estimateTextTokens(clean.slice(start,match))>Math.floor(maxTokens/3)) start++;
    }
  }
  const end=start+maxChars-(start?1:0)-(clean.length>start+maxChars-(start?1:0)?1:0);
  const excerpt=(start?"…":"")+clean.slice(start,end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu,"")+(end<clean.length?"…":"");
  const body=fitTextTokens(excerpt,maxTokens);
  return {body:body||null,truncated:body!==clean || readable.length!==lines.length};
}

type Message = {speaker:"inbound"|"outbound";hkt:string;body:string|null};
type Row = Message & {type:string;total:number;position:number};

export async function readHistory(scope:CustomerAccess,phone:string,period:Period|undefined,
  topic:"latest"|"messages"|"chat"|"analysis",question:string) {
  const raw=topic!=="analysis";
  const limit=Math.min(Math.floor(config.agent.humanHistoryLimit),topic==="latest"?1:raw?8:30);
  const {current,prior}=topic==="latest"?{current:[],prior:[]}:historyTerms(question);
  const args:unknown[]=[config.archiveId,phone,period?.start,period?.end,topic==="latest" || topic==="messages",limit,current,prior];
  const access=permission(scope,args);
  if (access==="FALSE") return {messages:[],coverage:{complete:false,reviewed:0,total:0,truncated:false}};
  const order="sent_at DESC,message_id DESC";
  const window=topic==="latest"?`ORDER BY ${order} LIMIT 1`:"";
  const {rows}=await pool.query<Row>(`
    WITH eligible AS (
      SELECT src.*,lower(normalize(content,NFKC)) AS search_body FROM (${archiveRows}) src
      WHERE source_id=$1 AND contact_wa_id=$2 AND ${access}
        AND sent_at<=now() AND (NOT $5 OR direction='inbound')
        AND sent_at>=coalesce($3::date::timestamp AT TIME ZONE 'Asia/Hong_Kong','-infinity')
        AND sent_at<coalesce(($4::date+1)::timestamp AT TIME ZONE 'Asia/Hong_Kong','infinity')
      ${window}
    ), ${historyRankedSql("$7","$8")}
    SELECT direction AS speaker,to_char(sent_at AT TIME ZONE 'Asia/Hong_Kong','YYYY-MM-DD HH24:MI') AS hkt,
      content AS body,type,position,total
    FROM ranked ORDER BY ${historyOrderSql("$6")}
    LIMIT $6`,args);
  const total=rows[0]?.total??0;
  const retained:{position:number;message:Message}[]=[];
  let truncated=false;
  let chars=3400;
  let budget=Math.min(2000,Math.floor(config.agent.contextWindowTokens*0.08));
  const divide=Math.max(1,Math.min(8,rows.length));
  const messageTokens=Math.min(350,Math.floor(budget/divide)-32);
  const terms=[...current,...prior];
  for (const {position,speaker,hkt,type,body:content} of rows) {
    const {body,truncated:shortened}=historyExcerpt(type,content,terms,raw?300:420,messageTokens);
    const message={speaker,hkt,body};
    const encoded=JSON.stringify(message);
    const length=encoded.length+1;
    const cost=estimateTextTokens(encoded)+1;
    if (length>chars || cost>budget) continue;
    retained.push({position,message});
    truncated ||= shortened;
    chars-=length;
    budget-=cost;
  }
  const messages=retained.sort((a,b)=>a.position-b.position).map(entry=>entry.message);
  return {messages,coverage:{complete:messages.length===total && !truncated,reviewed:messages.length,total,truncated}};
}
