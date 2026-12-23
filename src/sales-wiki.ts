import {say,isSimplified,type Language} from "./language.ts";
import { excerpt, wikiContext, wikiTerms } from "./conversation/wiki.ts";
import { config } from "./config.ts";
import { pool } from "./db.ts";
import { archiveRows, linkedContent, maskLoginPair } from "./number-a-archive.ts";
import { adminMediaFields, readableMediaText, identity, numberAScope } from "./number-a-media.ts";
import { redactSensitive } from "./sensitive.ts";
import { estimateTextTokens, fitTextTokens } from "./context-budget.ts";

type Access =
  | { kind:"admin"; chat:string; search:string; media?:"image"|"audio"; offset?:number }
  | { kind:"console"; target:string; search:string; requirements?:boolean; question?:string }
  | { kind:"boss"; run:string; sender:string; grant:string; target:string; search:string; requirements?:boolean; question?:string };

const sections = [
  "Recent activity", "Customer needs", "Pricing & quotes", "Concerns & changes",
  "Decisions & orders", "Follow-up & timing", "Photos", "Voice", "Video", "Documents",
];
interface Evidence {
  id:string;
  time:string;
  speaker:"Staff"|"Customer";
  type:string;
  topic:number;
  text:string;
}

const topics = `ARRAY[
  0,
  CASE WHEN direction='inbound' AND content ~* '(need|want|interested|looking for|prefer|can (you|i)|would like|require|想|需要|要求|可唔可以|有冇|請問|请问|能否|要搵|希望|尋找|寻找|[?？])' THEN 1 END,
  CASE WHEN content ~* '(quote|quotation|budget|price|cost|deposit|discount|[[:<:]]fees?[[:>:]]|hkd|usd|[$]|優惠|优惠|報價|报价|收費|收费|預算|预算|價錢|价钱|幾錢|訂金|訂價|定金|元|蚊)' THEN 2 END,
  CASE WHEN content ~* '(issue|problem|concern|expensive|delay|cancel|instead|changed|refund|wrong|投訴|投诉|太貴|太贵|取消|更改|改期|延遲|問題|问题|擔心|退款|唔啱)' THEN 3 END,
  CASE WHEN content ~* '(confirm|approved|accepted|ordered|paid|signed|booked|agreed|落單|下單|下单|確認|确认|確定|确定|已付|成交|已訂|同意|簽約|签约)' THEN 4 END,
  CASE WHEN content ~* '(follow[ -]?up|call (me|you)|appointment|meeting|schedule|deliver|deadline|tomorrow|next week|will send|跟進|跟进|預約|预约|安排|聽日|明天|下星期|下週|下周|送到|交貨|交货|會議|会议|再聯絡|回覆|覆你)' THEN 5 END,
  CASE type WHEN 'image' THEN 6 WHEN 'audio' THEN 7 WHEN 'video' THEN 8 WHEN 'document' THEN 9 END
]`;

export async function customerContext(conversation:string, trigger:string, sender:string) {
  const phone = config.archiveId;
  const agent = config.channels.agent?.phoneNumberId;
  const limit = Math.min(30,Math.floor(config.agent.humanHistoryLimit));
  if (!phone || !agent || !(limit > 0)) return null;
  const params = [agent,sender,conversation,trigger];
  const verified = `FROM conversations cv JOIN contacts k ON k.id=cv.contact_id
    JOIN ai_messages t ON t.conversation_id=cv.id
    WHERE cv.channel='agent' AND cv.business_phone_number_id=$1 AND k.wa_id=$2
      AND cv.id=$3 AND t.message_id=$4 AND t.direction='inbound'`;
  const { rows:[input] } = await pool.query(`SELECT t.content ${verified}`, params);
  if (!input) return null;
  const terms = wikiTerms(input.content ?? "");
  const { rows } = await pool.query<{
    id:string; time:string; direction:string; type:string; labels:number[]; content:string;
  }>(`WITH eligible AS (
      SELECT a.* FROM (${archiveRows}) a
      WHERE a.source_id=$5 AND a.contact_wa_id=$2
        AND EXISTS (SELECT 1 ${verified} AND a.sent_at<=t.sent_at)
        AND trim(a.content)<>'' AND trim(a.content) NOT IN
          ('[Picture unavailable]','[Voice note unavailable]','[Attachment could not be safely processed]','[Sensitive attachment blocked]')
        AND a.content !~* '^[[:space:]]*(ok|okay|thanks|thank you|收到|好的|好呀|唔該|多謝)[[:space:]!！。,.]*$'
    ), tagged AS (
      SELECT *,array_remove(${topics},NULL) AS labels,
        (SELECT count(*) FROM unnest($6::text[]) term WHERE strpos(lower(content),term)>0) AS hits,
        row_number() OVER (PARTITION BY direction,type,content ORDER BY sent_at DESC,message_id DESC) AS copy
      FROM eligible
    ), ranked AS (
      SELECT *,row_number() OVER (PARTITION BY labels ORDER BY sent_at DESC,message_id DESC) AS position
      FROM tagged WHERE copy=1
    )
    SELECT message_id AS id, direction,type,labels,content,
      to_char(sent_at AT TIME ZONE 'Asia/Hong_Kong','YYYY-MM-DD HH24:MI') AS time
    FROM ranked ORDER BY hits DESC,
      (position=1 AND cardinality(labels)>1) DESC,sent_at DESC,message_id DESC LIMIT $7`,
    [...params,phone,terms,limit]);
  return wikiContext("Customer conversations",rows.map(row=>({
    ref:"A:"+row.id, time:row.time, speaker:row.direction==="inbound" ? "Customer" : "Staff",
    kind:row.type, topics:row.labels.filter(Boolean).map(label=>sections[label]),
    excerpt:excerpt(maskLoginPair(readableMediaText(row.type,row.content) ?? ""),terms),
  })),Math.min(2500,Math.floor(config.agent.contextWindowTokens*0.08)),3800);
}

export async function customerWiki(access:Access) {
  const search = access.search;
  let source:string;
  let params:(string|string[])[];
  if (access.kind === "admin") {
    source = `SELECT m.id AS message_id, m.raw_type AS type, m.sent_at, ${linkedContent} AS content, ${adminMediaFields},
        CASE WHEN m.from_me THEN 'outbound' ELSE 'inbound' END AS direction
        ${numberAScope} AND c.id=$3`;
    params = [...identity,access.chat];
  } else if (access.kind==="console") {
    if (!config.linked || !config.adminPassword || !(config.agent.humanHistoryLimit>0)) return {items:[],sections};
    source = `SELECT a.message_id,a.type,a.sent_at,a.content,a.direction FROM (${archiveRows}) a
      WHERE a.source_id=$1 AND a.contact_wa_id=$2
      ${access.requirements ? "AND a.direction='inbound' AND a.content<>''" : ""}`;
    params = [identity[0],access.target];
  } else {
    const phone = config.archiveId;
    const agent = config.channels.agent?.phoneNumberId;
    if (!phone || !agent || !(config.agent.humanHistoryLimit > 0)) return {items:[],sections};
    source = `SELECT a.message_id,a.type,a.sent_at,a.content,a.direction FROM (${archiveRows}) a
      WHERE a.source_id=$1 AND a.contact_wa_id=$2
      ${access.requirements ? "AND a.direction='inbound' AND a.content<>''" : ""}
      AND EXISTS (
        SELECT 1 FROM conversations cv JOIN contacts ct ON ct.id=cv.contact_id
        JOIN messages t ON t.conversation_id=cv.id
        JOIN agent_runs r ON r.trigger_message_id=t.id AND r.conversation_id=cv.id JOIN boss_numbers b ON b.wa_id=ct.wa_id
        WHERE cv.channel='agent' AND cv.business_phone_number_id=$3 AND ct.wa_id=$4 AND t.direction='inbound'
        AND r.id=$5 AND r.status='running' AND b.archive_grant=$6 AND t.type IN ('text','audio')
      )`;
    params = [phone,access.target,agent,access.sender,access.run,access.grant];
  }
  if (search) params.push(search);
  const filter = search ? `WHERE strpos(lower(content),lower($${params.length}))>0` : "";
  const terms = access.kind!=="admin" && access.question ? wikiTerms(access.question) : [];
  const relevance = terms.length ? `row_number() OVER (ORDER BY sent_at DESC,message_id DESC) AS recency,
    (SELECT count(*) FROM unnest($${params.push(terms)}::text[]) term WHERE strpos(lower(content),term)>0) AS hits,` : "";
  const admin = access.kind === "admin";
  const mediaOrder = admin ? `CASE WHEN topic IN (6,7) THEN
    CASE media_status WHEN 'stored' THEN 0 WHEN 'preview' THEN 1 ELSE 2 END END,` : "";
  let selection = "WHERE pos<=CASE WHEN topic=0 THEN 30 ELSE 4 END ORDER BY pos,topic";
  if (admin && access.media) {
    params.push(String(access.offset ?? 0));
    selection = `WHERE topic=${access.media === "image" ? 6 : 7} ORDER BY pos LIMIT 12 OFFSET $${params.length}`;
  }
  const { rows } = await pool.query<Evidence>(
    `WITH eligible AS (${source}), tagged AS (
       SELECT *, ${relevance} unnest(array_remove(${topics},NULL)) AS topic FROM eligible ${filter}
     ), ranked AS (
       SELECT *, ${admin ? "count(*) OVER (PARTITION BY topic)::int AS topic_count," : ""}
         row_number() OVER (PARTITION BY topic ORDER BY
         ${terms.length ? "(recency<=2) DESC, CASE WHEN recency>2 THEN hits ELSE 0 END DESC," : ""}
         ${mediaOrder}
         CASE WHEN topic>=6 AND (content IS NULL OR content IN ('[Picture unavailable]','[Voice note unavailable]','[Attachment could not be safely processed]')) THEN 1 ELSE 0 END,
         sent_at DESC,message_id DESC) AS pos FROM tagged
     )
     SELECT message_id AS id, topic, type, content AS text,
       ${admin ? "media_id,media_kind,media_status,topic_count," : ""}
       to_char(sent_at AT TIME ZONE 'Asia/Hong_Kong','YYYY-MM-DD HH24:MI') AS time,
       CASE WHEN direction='inbound' THEN 'Customer' ELSE 'Staff' END AS speaker
     FROM ranked ${selection}`, params);
  const limit = access.kind === "admin" ? Infinity : Math.min(30,config.agent.humanHistoryLimit);
  const ids = new Set<string>();
  const items:Evidence[] = [];
  for (const row of rows) {
    if (!ids.has(row.id) && ids.size >= limit) continue;
    ids.add(row.id);
    const fallback = "[" + row.type + " · no readable content]";
    const text = admin ? readableMediaText(row.type,row.text) ?? fallback : maskLoginPair(row.text || fallback);
    if (terms.length) {
      items.push({...row,text:excerpt(text,terms)});
      continue;
    }
    const clean = redactSensitive(text).replace(/\s+/gu," ").trim();
    const match = search ? clean.toLowerCase().indexOf(search.toLowerCase())
      : Math.max(clean.indexOf("[AI image note]"),clean.indexOf("[AI video note]"),clean.indexOf("[Voice transcript]"));
    const from = Math.max(0,match-100);
    const snippet = (from ? "…" : "") + clean.slice(from,from+420) + (clean.length>from+420 ? "…" : "");
    items.push({...row,text:snippet});
  }
  return {sections,items,suggestion:search || (admin && access.media) ? null : followUpSuggestion(items)};
}

export function followUpSuggestion(items:Evidence[],lang?:Language) {
  const last = items[0];
  return !last ? null : last.speaker === "Staff"
    ? say(lang,"Check for a customer reply before following up on the last staff message.","跟进前请先查看客户是否已回复。","跟進前請先查看客戶是否已回覆。")
    : items.some(item=>item.id===last.id && item.topic===3)
      ? say(lang,"Review the customer’s latest concern or change before proceeding.","请先核对客户最新的疑问或更改。","請先核對客戶最新的疑問或更改。")
      : items.some(item=>item.id===last.id && item.topic===2)
        ? say(lang,"Check the latest quote and confirm the scope before replying.","回复前请核对最新报价和范围。","回覆前請核對最新報價和範圍。")
        : say(lang,"Review the latest customer message and check whether a reply is needed.","请查看最新消息是否需要回复。","請查看最新訊息是否需要回覆。");
}

function topicLabels(chinese:boolean,lang?:Language) {
  return isSimplified(lang) ? ["近期消息","需求","价格及预算","更改及疑问","决定","时间及跟进","图片","语音","视频","文件"] : chinese
    ? ["近期訊息", "需求", "價錢及預算", "更改及疑問", "決定", "時間及跟進", "圖片", "語音", "影片", "文件"]
    : sections;
}

export function wikiBrief(items:Evidence[], budget:number, maxChars = 3800,lang?:Language) {
  const topics=topicLabels(Boolean(lang && lang!=="english"),lang);
  const facts = new Map<string,{item:Evidence; labels:string[]}>();
  for (const item of items) {
    const entry = facts.get(item.id) ?? {item,labels:[]};
    if (item.topic) entry.labels.push(topics[item.topic]);
    facts.set(item.id,entry);
  }
  const lines:string[] = [];
  for (const {item,labels} of facts.values()) {
    const heading = labels.length ? labels.join(", ") : topics[0];
    const speaker=item.speaker==="Customer" ? say(lang,"Customer","客户","客戶") : say(lang,"Staff","同事","同事");
    const line = fitTextTokens(`[${item.time} · ${speaker} · ${heading}] ${item.text}`, Math.min(350,budget));
    if (!line || budget < 60 || line.length + 1 > maxChars) break;
    lines.push(line);
    maxChars -= line.length + 1;
    budget -= estimateTextTokens(line) + 1;
  }
  return lines.join("\n");
}

export function requirementsBrief(items: Evidence[], chinese: boolean,lang?:Language) {
  const labels=topicLabels(chinese,lang);
  const seen = new Set<string>();
  const lines: string[] = [];
  const recent: string[] = [];
  for (const item of items) {
    if (item.speaker !== "Customer" || seen.has(item.text) || !item.text || /^\[[^\]]+\]$/u.test(item.text)) continue;
    const tags = items.filter(row => row.id === item.id && row.topic !== 0).map(row => labels[row.topic]);
    seen.add(item.text);
    const body = item.text.length > 240 ? item.text.slice(0,239) + "…" : item.text;
    const line = `${item.time} · ${tags.join(" / ") || labels[0]}\n「${body}」`;
    (tags.length ? lines : recent).push(line);
  }
  const missing = isSimplified(lang) ? "未能从近期记录确认具体要求。" : chinese ? "未能從近期紀錄確認具體要求。" : "No clear requirements found in recent records.";
  return lines.length ? lines.slice(0,6).join("\n") : [missing, ...recent.slice(0,2)].join("\n");
}
