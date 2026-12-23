import { previousFocus, followUp, type CustomerRef } from "./follow-up.ts";
import { customerRequest, customerQuestion, messageDay } from "./requirements.ts";
import { recentCustomers, resolveCustomer, customerMessages, customerEvidence, customerRequirements, consoleReader, type CustomerAccess } from "./customer-chats.ts";
import { customerWiki, wikiBrief } from "../sales-wiki.ts";
import { archiveRows, maskLoginPair } from "../number-a-archive.ts";
import { config } from "../config.ts";
import { pool } from "../db.ts";
import { redactSensitive } from "../sensitive.ts";

export const archiveHelp = "/wiki +852XXXXXXXX [keyword] · /archive +852XXXXXXXX [keyword] · 請輸入完整客戶電話連國碼，可加關鍵字。";
export type ArchiveResult = { runId: string; grant: string; phone: string; text: string; customer?:CustomerRef; analysis?:Awaited<ReturnType<typeof customerEvidence>> };

const permissionZh = "呢個帳號未有查閱其他客戶對話嘅權限，請聯絡管理員。";
const permissionEn = "This account needs permission to read customer conversations. Please ask your administrator.";

async function explainFailure(conversation: string, previous: string, chinese: boolean) {
  const {rows:[last]} = await pool.query(
    `SELECT r.error,r.output FROM agent_runs r
     WHERE r.conversation_id=$1 AND r.trigger_message_id=$2 AND r.delivery_state='sent'
       AND r.delivery_source='boss-api' AND r.finished_at > now()-interval '15 minutes'`,
    [conversation,previous]);
  if (last?.output === permissionZh || last?.output === permissionEn) {
    return chinese ? "你可以同我對話，但查其他客戶嘅 WhatsApp 紀錄要管理員另外授權。今次冇讀取客戶資料。"
      : "You can chat with me, but reading another customer’s records requires separate admin approval. No customer records were retrieved.";
  }
  if (last?.error?.startsWith("Tool read failed: ")) {
    return chinese ? "頭先查詢失敗，未能取得資料。呢一步只係查詢，冇修改資料。"
      : "The lookup failed. That step only reads information and made no changes.";
  }
  if (last?.error === "Tool execution stopped before completion" && last.output?.startsWith("I couldn't verify the last action.")) {
    return chinese ? "頭先未能確認結果。如果想查客戶要求，請再講一次客戶姓名或完整電話號碼。"
      : "I couldn’t confirm the result. For customer requirements, please give the customer’s name or international phone number.";
  }
}

export async function archiveCommand(runId: string, run: {
  conversationId: string; triggerMessageId: string; waId: string; afterId: string;
}): Promise<string | ArchiveResult | undefined> {
  const {rows} = await pool.query<{content:string|null; trusted:boolean}>(
    `SELECT a.content,(m.source='webhook' AND m.type IN ('text','audio')) AS trusted
     FROM ai_messages a JOIN messages m ON m.id=a.message_id
     WHERE a.conversation_id=$1 AND a.direction='inbound' AND a.message_id>$2 AND a.message_id<=$3
     ORDER BY a.message_id DESC LIMIT 21`,
    [run.conversationId, run.afterId, run.triggerMessageId]);
  const single = rows.length===1 ? rows[0].content?.trim() : undefined;
  const explicit = rows.some(row=>/^\s*\/(?:archive|wiki)(?:\s|$)/iu.test(row.content ?? ""));
  const parsed = rows.map(row=>customerRequest(row.content));
  const questions = parsed.filter(r=>r && r.kind!=="source");
  const source = parsed.find(r=>r?.kind==="source");
  const request = questions[0] ?? source;
  const fragment = source && rows.length===2 ? rows[parsed[0]===source ? 1 : 0].content : null;
  const open = questions.length ? undefined : customerQuestion(source ? fragment : single ?? null);
  if (open && source) open.whatsAppOnly=true;
  if (single && /^(?:什麼意思|什么意思|咩意思|咩意思呀|what do you mean)[？?。!！.]*$/iu.test(single)) {
    return explainFailure(run.conversationId,run.afterId,/\p{Script=Han}/u.test(single));
  }
  const follow=followUp(single);
  if (!explicit && !request && !open && !follow) return;
  const phone = config.archiveId;
  const denied = "Customer search is unavailable for this account. 此帳號未獲授權或查閱功能未啟用。";
  if (!phone || !(config.agent.humanHistoryLimit > 0)) return follow ? undefined : denied;

  const { rows: [access] } = await pool.query(
    `SELECT b.archive_grant,m.reply_to_wa_message_id,
       (SELECT prior.wa_message_id FROM messages prior WHERE prior.conversation_id=cv.id
          AND prior.id<m.id ORDER BY prior.id DESC LIMIT 1) AS preceding
     FROM boss_numbers b JOIN contacts c ON c.wa_id=b.wa_id
     JOIN conversations cv ON cv.contact_id=c.id JOIN messages m ON m.conversation_id=cv.id
     JOIN agent_runs r ON r.conversation_id=cv.id AND r.trigger_message_id=m.id
     WHERE b.wa_id=$1 AND cv.channel='agent'
       AND cv.business_phone_number_id=$2 AND cv.id=$3 AND m.id=$4 AND m.direction='inbound'
       AND m.type IN ('text','audio') AND r.id=$5 AND r.status='running'`,
    [run.waId, config.channels.agent?.phoneNumberId, run.conversationId, run.triggerMessageId, runId]);
  if (!access?.archive_grant || (!explicit && !rows.every(row=>row.trusted))) {
    if (explicit) return denied;
    if (follow && (!access || follow!=="messages")) return;
    if (!request && !access) return;
    return ((request ?? open)?.chinese ?? /\p{Script=Han}/u.test(single ?? "")) ? permissionZh : permissionEn;
  }
  const scope = {runId,sender:run.waId,grant:access.archive_grant,phone};
  const result = (text:string):ArchiveResult => ({runId,grant:scope.grant,phone,text});
  if (!explicit) {
    const chinese = (questions[0] ?? open ?? source)?.chinese;
    if (rows.length>1 && !(rows.length===2 && source && (questions.length===1 || open))) {
      return chinese ? "請每次查詢一位客戶或一個問題。" : "Please ask one customer question at a time.";
    }
    const focus=follow && previousFocus(run,scope.grant,access.preceding,access.reply_to_wa_message_id);
    if (follow && !focus && follow!=="messages" && !access.reply_to_wa_message_id) return;
    const reply = follow && single ? await continueCustomer(scope,single,focus)
      : await customerLookup(scope,request,open,Boolean(chinese));
    return typeof reply==="string" ? reply : {...result(reply.text),...reply};
  }

  const reply = await archiveByPhone(scope,single);
  return reply===archiveHelp ? reply : result(reply);
}

export async function archiveByPhone(scope:CustomerAccess,single?:string) {
  const match = single && /^\/(archive|wiki)[ \t]+\+?([1-9][0-9]{5,14})(?:[ \t]+([^\r\n]{1,80}))?$/iu.exec(single);
  if (!match) return archiveHelp;
  const phone = config.archiveId;
  if (!phone || !(config.agent.humanHistoryLimit>0)) return archiveHelp;
  if (scope===consoleReader && (!config.linked || !config.adminPassword)) return archiveHelp;
  const [, command, target, keyword = ""] = match;
  if (command.toLowerCase() === "wiki") {
    const page = await customerWiki(scope===consoleReader
      ? {kind:"console",target,search:keyword}
      : {kind:"boss",run:scope.runId,sender:scope.sender,grant:scope.grant,target,search:keyword});
    const brief = wikiBrief(page.items,2800,3650);
    const text = `Customer highlights · …${target.slice(-4)} · HKT\n` +
      (page.suggestion ? "Suggested follow-up · "+page.suggestion+"\n" : "") + (brief || "No matching messages. 沒有符合的訊息。");
    return text;
  }
  const params:unknown[] = [phone,target,keyword,Math.min(8,config.agent.humanHistoryLimit)];
  if (scope!==consoleReader) params.push(scope.sender,scope.grant);
  const { rows: messages } = await pool.query(
    `SELECT a.direction, a.content, to_char(a.sent_at AT TIME ZONE 'Asia/Hong_Kong','YYYY-MM-DD HH24:MI') AS time
     FROM (${archiveRows}) a
     WHERE a.source_id=$1 AND a.contact_wa_id=$2
       ${scope===consoleReader ? "" : "AND EXISTS (SELECT 1 FROM boss_numbers WHERE wa_id=$5 AND archive_grant=$6)"}
       AND a.content <> '' AND strpos(lower(a.content),lower($3))>0
     ORDER BY a.sent_at DESC,a.message_id DESC LIMIT $4`,params);
  const lines = messages.reverse().map(row => {
    const body = redactSensitive(maskLoginPair(row.content)).replace(/\s+/gu, " ").trim();
    return `${row.time} ${row.direction === "inbound" ? "客戶" : "店員"} · ${body.length > 380 ? body.slice(0, 379) + "…" : body}`;
  });
  const text = `Customer chat · …${target.slice(-4)} · HKT\n` + (lines.join("\n") || "No matching messages. 沒有符合的訊息。");
  return text;
}


type Lookup = string | Pick<ArchiveResult,"text"|"analysis"|"customer">;

export async function continueCustomer(scope:CustomerAccess,text:string,customer?:CustomerRef):Promise<Lookup> {
  const kind=followUp(text);
  const chinese=/\p{Script=Han}/u.test(text);
  if (!customer || !kind) return chinese ? "你指哪位客戶？" : "Which customer do you mean?";
  if (kind==="messages") {
    return customerLookup(scope,{kind,target:"",chinese,day:messageDay(text)},undefined,chinese,customer);
  }
  const open={text,chinese,overview:false,status:false,whatsAppOnly:true,target:undefined};
  return customerLookup(scope,undefined,open,chinese,customer,kind);
}

export async function customerLookup(scope:CustomerAccess,request:ReturnType<typeof customerRequest>,
  open:ReturnType<typeof customerQuestion>,chinese:boolean,focus?:CustomerRef,mode?:"draft"|"question"|"documents"):Promise<Lookup> {
  if (request?.kind==="recent" || (request?.kind==="source" && !open)) {
    return {text:await recentCustomers(scope,chinese,request?.kind==="recent" ? request.direction : undefined)};
  }
  const named = request && "target" in request ? request : undefined;
  const input = named?.target ?? open?.target;
  const contact = focus ?? (input ? await resolveCustomer(scope,input) : undefined);
  if (!contact) {
    return chinese
      ? "未能確認是哪一位客戶。請提供完整姓名或完整國際電話號碼。"
      : "I couldn’t identify one customer. Please give the full saved name or the phone number with country code.";
  }
  const result = (text:string) => ({text,customer:contact});
  const target = contact.phone;
  const heading = `${contact.label} …${target.slice(-4)} · HKT\n`;
  if (named?.kind==="requirements") {
    const title = named.chinese ? "近期客戶要求摘錄" : "Recent customer request excerpts";
    return result(heading+title+"\n"+await customerRequirements(scope,target,named.chinese));
  }
  if (named) return result(heading+await customerMessages(scope,target,named.chinese,named.kind==="messages",named.day));
  if (!open) return archiveHelp;
  const analysis = await customerEvidence(scope,target,open,mode);
  if (!analysis.evidence && !analysis.context?.facts.length) return result(heading+(chinese?"未找到可查證的訊息。":"No readable messages found."));
  return {customer:contact,text:heading+(analysis.context ? analysis.context.coverage+"\n" : ""),analysis};
}
