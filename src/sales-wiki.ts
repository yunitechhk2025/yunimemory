import { config } from "./config.ts";
import { pool } from "./db.ts";
import { archiveRows, linkedContent } from "./number-a-archive.ts";
import { identity, numberAScope } from "./number-a-media.ts";
import { redactSensitive } from "./sensitive.ts";
import { estimateTextTokens, fitTextTokens } from "./context-budget.ts";

type Access =
  | { kind:"admin"; chat:string; search:string }
  | { kind:"sender"; conversation:string; trigger:string; sender:string }
  | { kind:"boss"; run:string; sender:string; grant:string; target:string; search:string; requirements?:boolean };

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

export async function customerWiki(access:Access) {
  const search = access.kind === "sender" ? "" : access.search;
  let source:string;
  let params:string[];
  if (access.kind === "admin") {
    source = `SELECT m.id AS message_id, m.raw_type AS type, m.sent_at, ${linkedContent} AS content,
        CASE WHEN m.from_me THEN 'outbound' ELSE 'inbound' END AS direction
        ${numberAScope} AND c.id=$3`;
    params = [...identity,access.chat];
  } else {
    const phone = config.archiveId;
    const agent = config.channels.agent?.phoneNumberId;
    if (!phone || !agent || !(config.agent.humanHistoryLimit > 0)) return {items:[],sections};
    const sender = access.kind === "sender";
    source = `SELECT a.message_id,a.type,a.sent_at,a.content,a.direction FROM (${archiveRows}) a
      WHERE a.source_id=$1 AND a.contact_wa_id=$2
      ${!sender && access.requirements ? "AND a.direction='inbound' AND a.content<>''" : ""}
      AND EXISTS (
        SELECT 1 FROM conversations cv JOIN contacts ct ON ct.id=cv.contact_id
        JOIN messages t ON t.conversation_id=cv.id
        ${sender ? "" : "JOIN agent_runs r ON r.trigger_message_id=t.id AND r.conversation_id=cv.id JOIN boss_numbers b ON b.wa_id=ct.wa_id"}
        WHERE cv.channel='agent' AND cv.business_phone_number_id=$3 AND ct.wa_id=$4 AND t.direction='inbound'
        AND ${sender ? "cv.id=$5 AND t.id=$6 AND a.sent_at<=t.sent_at" :
          "r.id=$5 AND r.status='running' AND b.archive_grant=$6 AND t.type IN ('text','audio')"}
      )`;
    params = [phone,sender ? access.sender : access.target,agent,access.sender,
      sender ? access.conversation : access.run, sender ? access.trigger : access.grant];
  }
  if (search) params.push(search);
  const filter = search ? `WHERE strpos(lower(content),lower($${params.length}))>0` : "";
  const { rows } = await pool.query<Evidence>(
    `WITH eligible AS (${source}), tagged AS (
       SELECT *, unnest(array_remove(${topics},NULL)) AS topic FROM eligible ${filter}
     ), ranked AS (
       SELECT *, row_number() OVER (PARTITION BY topic ORDER BY
         CASE WHEN topic>=6 AND (content IS NULL OR content IN ('[Picture unavailable]','[Voice note unavailable]','[Attachment could not be safely processed]')) THEN 1 ELSE 0 END,
         sent_at DESC,message_id DESC) AS pos FROM tagged
     )
     SELECT message_id AS id, topic, type, content AS text,
       to_char(sent_at AT TIME ZONE 'Asia/Hong_Kong','YYYY-MM-DD HH24:MI') AS time,
       CASE WHEN direction='inbound' THEN 'Customer' ELSE 'Staff' END AS speaker
     FROM ranked WHERE pos<=CASE WHEN topic=0 THEN 30 ELSE 4 END
     ORDER BY pos,topic`, params);
  const limit = access.kind === "admin" ? Infinity : Math.min(30,config.agent.humanHistoryLimit);
  const ids = new Set<string>();
  const items:Evidence[] = [];
  for (const row of rows) {
    if (!ids.has(row.id) && ids.size >= limit) continue;
    ids.add(row.id);
    const clean = redactSensitive(row.text || "[" + row.type + " · no readable content]").replace(/\s+/gu," ").trim();
    const match = search ? clean.toLowerCase().indexOf(search.toLowerCase())
      : Math.max(clean.indexOf("[AI image note]"),clean.indexOf("[AI video note]"),clean.indexOf("[Voice transcript]"));
    const from = Math.max(0,match-100);
    const excerpt = (from ? "…" : "") + clean.slice(from,from+420) + (clean.length>from+420 ? "…" : "");
    items.push({...row,text:excerpt});
  }
  const last = items[0];
  const suggestion = search || !last ? null : last.speaker === "Staff"
    ? "Check for a customer reply before following up on the last staff message."
    : items.some(item=>item.id===last.id && item.topic===3)
      ? "Review the customer’s latest concern or change before proceeding."
      : items.some(item=>item.id===last.id && item.topic===2)
        ? "Check the latest quote and confirm the scope before replying."
        : "Review the latest customer message and check whether a reply is needed.";
  return {sections,items,suggestion};
}

export function wikiBrief(items:Evidence[], budget:number, maxChars = 3800) {
  const facts = new Map<string,{item:Evidence; labels:string[]}>();
  for (const item of items) {
    const entry = facts.get(item.id) ?? {item,labels:[]};
    if (item.topic) entry.labels.push(sections[item.topic]);
    facts.set(item.id,entry);
  }
  const lines:string[] = [];
  for (const {item,labels} of facts.values()) {
    const heading = labels.length ? labels.join(", ") : sections[0];
    const line = fitTextTokens(`[${item.time} · ${item.speaker} · ${heading}] ${item.text}`, Math.min(350,budget));
    if (!line || budget < 60 || line.length + 1 > maxChars) break;
    lines.push(line);
    maxChars -= line.length + 1;
    budget -= estimateTextTokens(line) + 1;
  }
  return lines.join("\n");
}

export function requirementsBrief(items: Evidence[], chinese: boolean) {
  const labels = chinese
    ? ["近期訊息", "需求", "價錢及預算", "更改及疑問", "決定", "時間及跟進", "圖片", "語音", "影片", "文件"]
    : sections;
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
  const missing = chinese ? "未能從近期紀錄確認具體要求。" : "No clear requirements found in recent records.";
  return lines.length ? lines.slice(0,6).join("\n") : [missing, ...recent.slice(0,2)].join("\n");
}
