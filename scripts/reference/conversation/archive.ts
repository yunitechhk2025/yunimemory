import {authorizedRead,phrase} from "./compose.ts";
import {assistantIntent,explainAssistant} from "./assistant-intent.ts";
import {semanticCandidate,planLookup} from "./planner.ts";
import {activityFollowUp,type Activity} from "./activity.ts";
import {activityReport} from "./activity-report.ts";
import {languageRequest, say, writtenLanguage, isSimplified, type Language} from "../language.ts";
import {systemIntent,explainSystem} from "./system-knowledge.ts";
import { previousFocus, followUp, standaloneName, type CustomerFocus, type Clarification, type CustomerRef } from "./follow-up.ts";
import { customerRequest, customerQuestion, messageDay, latestMessageOnly } from "./requirements.ts";
import { recentCustomers, resolveCustomer, customerMessages, customerEvidence, customerRequirements, consoleReader, type CustomerAccess } from "./customer-chats.ts";
import { customerWiki, wikiBrief, followUpSuggestion } from "../../../src/sales-wiki.ts";
import { archiveRows, maskLoginPair } from "../../../src/number-a-archive.ts";
import { config } from "../../../src/config.ts";
import { pool } from "../../../src/db.ts";
import { redactSensitive } from "../../../src/sensitive.ts";

export const archiveHelp = "/wiki +852XXXXXXXX [keyword] · /archive +852XXXXXXXX [keyword] · 請輸入完整客戶電話連國碼，可加關鍵字。";
export type ArchiveResult = { runId: string; grant: string; phone: string; text: string; activity?:Activity; customer?:CustomerRef; clarification?:Clarification; analysis?:Awaited<ReturnType<typeof customerEvidence>> };

const permissionZh = "呢個帳號未有查閱其他客戶對話嘅權限，請聯絡管理員。";
const permissionSimple="此账号没有查阅其他客户对话的权限，请联系管理员。";
const permissionEn = "This account needs permission to read customer conversations. Please ask your administrator.";

async function explainFailure(conversation: string, previous: string, chinese: boolean, lang?:Language) {
  const {rows:[last]} = await pool.query(
    `SELECT r.error,r.output FROM agent_runs r
     WHERE r.conversation_id=$1 AND r.trigger_message_id=$2 AND r.delivery_state='sent'
       AND r.delivery_source='boss-api' AND r.finished_at > now()-interval '15 minutes'`,
    [conversation,previous]);
  if ([permissionZh,permissionEn,permissionSimple].includes(last?.output)) {
    if(isSimplified(lang)) return "查阅其他客户的对话需要管理员授权。刚才没有读取客户资料。";
    return chinese ? "你可以同我對話，但查其他客戶嘅 WhatsApp 紀錄要管理員另外授權。今次冇讀取客戶資料。"
      : "You can chat with me, but reading another customer’s records requires separate admin approval. No customer records were retrieved.";
  }
  if (last?.error?.startsWith("Tool read failed: ")) {
    if(isSimplified(lang)) return "刚才查询失败，没有取得资料，也没有修改记录。";
    return chinese ? "頭先查詢失敗，未能取得資料。呢一步只係查詢，冇修改資料。"
      : "The lookup failed. That step only reads information and made no changes.";
  }
  if (last?.error === "Tool execution stopped before completion" && /^(?:I couldn't verify the last action\.|未能确认上一步操作|未能確認上一步操作)/u.test(last.output ?? "")) {
    if(isSimplified(lang)) return "刚才未能确认结果。请先核对状态，再决定是否重试。";
    return chinese ? "頭先未能確認結果。如果想查客戶要求，請再講一次客戶姓名或完整電話號碼。"
      : "I couldn’t confirm the result. For customer requirements, please give the customer’s name or international phone number.";
  }
}

type Turn = {conversationId:string; triggerMessageId:string; waId:string; afterId:string};

export async function inboundTurn(run:Turn) {
  const {rows} = await pool.query<{content:string|null; trusted:boolean}>(
    `SELECT a.content,(m.source='webhook' AND m.type IN ('text','audio')) AS trusted
     FROM ai_messages a JOIN messages m ON m.id=a.message_id
     WHERE a.conversation_id=$1 AND a.direction='inbound' AND a.message_id>$2 AND a.message_id<=$3
     ORDER BY a.message_id DESC LIMIT 21`,
    [run.conversationId, run.afterId, run.triggerMessageId]);
  return rows;
}

export async function archiveCommand(runId:string,run:Turn,lang?:Language,inbound?:Awaited<ReturnType<typeof inboundTurn>>): Promise<string | ArchiveResult | undefined> {
  const rows=inbound ?? await inboundTurn(run);
  const single = rows.length===1 ? rows[0].content?.trim() : undefined;
  if(single && rows[0].trusted) {
    const intent=systemIntent(single);
    if(intent) return explainSystem(intent,lang ?? writtenLanguage(single));
    const request=languageRequest(single);
    if(request && !request.save) return say(request.lang,"I’ll use English for this reply only.","这次我会用简体中文回复。","這次我會用繁體中文回覆。","今次我會用廣東話答你。");
  }
  const retry=single && rows[0].trusted && assistantIntent(single)==="retry";
  const explicit = rows.some(row=>/^\s*\/(?:archive|wiki)(?:\s|$)/iu.test(row.content ?? ""));
  const parsed = rows.map(row=>customerRequest(row.content));
  const questions = parsed.filter(r=>r && r.kind!=="source");
  const source = parsed.find(r=>r?.kind==="source");
  const request = questions[0] ?? source;
  const fragment = source && rows.length===2 ? rows[parsed[0]===source ? 1 : 0].content : null;
  const open = questions.length ? undefined : customerQuestion(source ? fragment : single ?? null);
  if (open && source) open.whatsAppOnly=true;
  if (single && /^(?:什麼意思|什么意思|咩意思|咩意思呀|what do you mean)[？?。!！.]*$/iu.test(single)) {
    return explainFailure(run.conversationId,run.afterId,lang ? lang!=="english" : /\p{Script=Han}/u.test(single),lang);
  }
  const follow=followUp(single);
  const step=single && (!request || (request.kind==="activity" && !request.period)) && activityFollowUp(single);
  const name=!retry && !explicit && !request && !open && !follow ? standaloneName(single) : undefined;
  const candidate=single && rows[0].trusted && semanticCandidate(single,true);
  if (!retry && !explicit && !request && !open && !follow && !name && !step && !candidate) return;
  const phone = config.archiveId;
  const denied = lang ? say(lang,"Customer search is unavailable for this account.","此账号暂时无法查阅客户对话。","此帳號暫時無法查閱客戶對話。") : "Customer search is unavailable for this account. 此帳號未獲授權或查閱功能未啟用。";
  if (!phone || !(config.agent.humanHistoryLimit > 0)) return follow || name ? undefined : denied;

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
    if(retry) return explainAssistant("retry",lang ?? writtenLanguage(single!),false);
    if (name && !semanticCandidate(single)) return;
    if(candidate && !request && !open && !semanticCandidate(single)) return;
    if (explicit) return denied;
    if (follow && (!access || follow!=="messages")) return;
    if (!request && !access && (open || !candidate)) return;
    const language=lang ?? (request?.kind==="activity" ? request.language : candidate && !open && !request ? writtenLanguage(single!) : undefined);
    if(language) return say(language,permissionEn,permissionSimple,permissionZh);
    return ((request ?? open)?.chinese ?? /\p{Script=Han}/u.test(single ?? "")) ? permissionZh : permissionEn;
  }
  if(!lang && single && writtenLanguage(single)==="simplified") lang="simplified";
  const scope = {runId,sender:run.waId,grant:access.archive_grant,phone};
  const result = (text:string):ArchiveResult => ({runId,grant:scope.grant,phone,text});
  if (!explicit) {
    const chinese = lang ? lang!=="english" : (questions[0] ?? open ?? source)?.chinese;
    if (rows.length>1 && !(rows.length===2 && source && (questions.length===1 || open))) {
      if(isSimplified(lang)) return "请每次查询一位客户或一个问题。";
      return chinese ? "請每次查詢一位客戶或一個問題。" : "Please ask one customer question at a time.";
    }
    const focus=(retry || follow || name || step || candidate) ? previousFocus(run,scope.grant,access.preceding,access.reply_to_wa_message_id) : undefined;
    if(retry) {
      if(focus && "kind" in focus) {
        const report=await activityReport(scope,focus,lang ?? focus.language);
        return {...result(report.text),...report};
      }
      return explainAssistant("retry",lang ?? writtenLanguage(single!),true);
    }
    if(step && single && focus && "kind" in focus) {
      const next=activityFollowUp(single,focus);
      if(next) {
        const report=await activityReport(scope,next,lang);
        return {...result(report.text),...report};
      }
    }
    if(step && !request && !name && !follow && !open) return;
    if (follow && !focus && follow!=="messages" && !access.reply_to_wa_message_id) return;
    const semantic=single && candidate ? await semanticLookup(scope,single,focus,request,open,lang) : undefined;
    if(!semantic && !name && !follow && !request && !open) return;
    const reply = semantic ?? (name ? await lookupStandalone(scope,name,focus,lang)
      : follow && single ? await continueCustomer(scope,single,focus,lang)
      : await customerLookup(scope,request,open,Boolean(chinese),undefined,undefined,lang));
    if (!reply) return;
    return typeof reply==="string" ? reply : {...result(reply.text),...reply};
  }

  const reply = await archiveByPhone(scope,single,lang);
  if (reply!==archiveHelp) return result(reply);
  return lang ? say(lang,"Please include the full phone number with country code.","请输入带国家代码的完整电话号码。","請輸入包含國家碼的完整電話號碼。") : archiveHelp;
}

export async function archiveByPhone(scope:CustomerAccess,single?:string,lang?:Language) {
  const match = single && /^\/(archive|wiki)[ \t]+\+?([1-9][0-9]{5,14})(?:[ \t]+([^\r\n]{1,80}))?$/iu.exec(single);
  if (!match) return archiveHelp;
  const phone = config.archiveId;
  if (!phone || !(config.agent.humanHistoryLimit>0)) return archiveHelp;
  if (scope===consoleReader && (!config.linked || !config.adminPassword)) return archiveHelp;
  const [, command, target, keyword = ""] = match;
  const empty=lang ? say(lang,"No matching messages.","没有符合的消息。","沒有符合的訊息。") : "No matching messages. 沒有符合的訊息。";
  if (command.toLowerCase() === "wiki") {
    const page = await customerWiki(scope===consoleReader
      ? {kind:"console",target,search:keyword}
      : {kind:"boss",run:scope.runId,sender:scope.sender,grant:scope.grant,target,search:keyword});
    const brief = wikiBrief(page.items,2800,3650,lang);
    const suggestion=page.suggestion && followUpSuggestion(page.items,lang);
    const text = `${say(lang,"Customer highlights","客户摘要","客戶摘要")} · …${target.slice(-4)} · HKT\n` +
      (suggestion ? say(lang,"Suggested follow-up","建议跟进","建議跟進")+" · "+suggestion+"\n" : "") + (brief || empty);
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
    return `${row.time} ${row.direction === "inbound" ? say(lang ?? "traditional","Customer","客户","客戶") : say(lang ?? "traditional","Staff","同事","店員")} · ${body.length > 380 ? body.slice(0, 379) + "…" : body}`;
  });
  const text = `${say(lang,"Customer chat","客户对话","客戶對話")} · …${target.slice(-4)} · HKT\n` + (lines.join("\n") || empty);
  return text;
}


type Lookup = string | Pick<ArchiveResult,"text"|"analysis"|"customer"|"clarification"|"activity">;

async function clarify(scope:CustomerAccess,clarification:Clarification,lang?:Language) {
  const language=lang ?? (clarification.chinese?"traditional":"english");
  const fallback=clarificationText(clarification,language);
  return {text:await phrase("clarify",language,authorizedRead(scope),fallback.text),clarification};
}

function clarificationText(clarification:Clarification,lang:Language) {
  if (isSimplified(lang)) return {text:"你指的是哪位客户？可以提供保存的完整姓名或带国家代码的电话号码。",clarification};
  const text=clarification.chinese
    ? "你指的是哪位客戶？可以提供儲存的完整姓名或帶國家碼的電話號碼。"
    : "I couldn’t identify one customer. Please give the full saved name or the phone number with country code.";
  return {text,clarification};
}

export async function lookupStandalone(scope:CustomerAccess,name:string,focus?:CustomerFocus,lang?:Language):Promise<Lookup|undefined> {
  const pending=focus && "pending" in focus ? focus : undefined;
  if (!pending && name.startsWith("+")) return;
  const contact=await resolveCustomer(scope,name);
  if (contact===undefined) return;
  const chinese=lang ? lang!=="english" : pending?.chinese ?? /\p{Script=Han}/u.test(name);
  if (!contact) return clarify(scope,pending ?? {pending:"overview",chinese,whatsAppOnly:true},lang);
  if (pending && pending.pending!=="overview" && pending.pending!=="status") {
    return customerLookup(scope,{kind:pending.pending,target:name,chinese,day:pending.day,latestOnly:pending.latestOnly},undefined,chinese,contact,undefined,lang);
  }
  const status=pending?.pending==="status";
  const open={text:status ? (chinese ? "最新狀態" : "Current customer status") : name,
    target:name,chinese,overview:!status,status,whatsAppOnly:pending?.whatsAppOnly ?? true};
  return customerLookup(scope,undefined,open,chinese,contact,undefined,lang);
}

export async function continueCustomer(scope:CustomerAccess,text:string,customer?:CustomerFocus,lang?:Language):Promise<Lookup> {
  const kind=followUp(text);
  const chinese=lang ? lang!=="english" : /\p{Script=Han}/u.test(text);
  if (!customer || "pending" in customer || "kind" in customer || !kind) return isSimplified(lang) ? "你指哪位客户？" : chinese ? "你指哪位客戶？" : "Which customer do you mean?";
  if (kind==="messages") {
    return customerLookup(scope,{kind,target:"",chinese,day:messageDay(text),latestOnly:latestMessageOnly(text)},undefined,chinese,customer,undefined,lang);
  }
  const open={text,chinese,overview:false,status:false,whatsAppOnly:true,target:undefined};
  return customerLookup(scope,undefined,open,chinese,customer,kind,lang);
}

export async function customerLookup(scope:CustomerAccess,request:ReturnType<typeof customerRequest>,
  open:ReturnType<typeof customerQuestion>,chinese:boolean,focus?:CustomerRef,mode?:"draft"|"question"|"documents",lang?:Language):Promise<Lookup> {
  if(request?.kind==="activity") return activityReport(scope,request,lang);
  const language=lang ?? (open ? writtenLanguage(open.text) : chinese ? "traditional":"english");
  if (request?.kind==="recent" || (request?.kind==="source" && !open)) {
    const text=await recentCustomers(scope,chinese,request?.kind==="recent" ? request.direction : undefined,lang);
    const introduction=text.includes("…") && await phrase("recent",language,authorizedRead(scope),"");
    return {text:introduction ? introduction+"\n"+text : text};
  }
  const named = request && "target" in request ? request : undefined;
  const input = named?.target ?? open?.target;
  const contact = focus ?? (input ? await resolveCustomer(scope,input) : undefined);
  if (!contact) {
    return clarify(scope,{pending:named?.kind ?? (open?.status ? "status" : "overview"),
      day:named?.day,latestOnly:named?.latestOnly,chinese,whatsAppOnly:!open?.status || open.whatsAppOnly},language);
  }
  const result = (text:string) => ({text,customer:contact});
  const target = contact.phone;
  const heading = `${contact.label} …${target.slice(-4)} · HKT\n`;
  if (named) {
    const requirements=named.kind==="requirements";
    const body=requirements ? await customerRequirements(scope,target,chinese,lang)
      : await customerMessages(scope,target,chinese,named.kind==="messages",named.day,lang,named.latestOnly);
    const title=requirements ? say(language,"Recent customer request excerpts","近期客户要求摘录","近期客戶要求摘錄") : "";
    const lead=/\d{4}-\d\d-\d\d \d\d:\d\d/u.test(body)
      ? await phrase(named.kind,language,authorizedRead(scope),title) : title;
    return result(heading+(lead?lead+"\n":"")+body);
  }
  if (!open) return archiveHelp;
  const analysis = await customerEvidence(scope,target,{...open,chinese},mode,lang);
  if (!analysis.evidence && !analysis.context?.facts.length) return result(heading+(isSimplified(lang)?"未找到可核实的消息。":chinese?"未找到可查證的訊息。":"No readable messages found."));
  return {customer:contact,text:heading+(analysis.context ? analysis.context.coverage+"\n" : ""),analysis};
}

export async function semanticLookup(scope:CustomerAccess,text:string,focus:CustomerFocus|undefined,
  request:ReturnType<typeof customerRequest>,open:ReturnType<typeof customerQuestion>,lang?:Language):Promise<Exclude<Lookup,string>|undefined> {
  if(!semanticCandidate(text,!!focus) || followUp(text) || request?.kind==="activity" || request?.kind==="source") return;
  if(request?.kind==="recent" && !/优先|重要|先跟|優先|紧急|未回|未覆|還沒|还没|urgent|priority/iu.test(text)) return;
  const language=lang ?? writtenLanguage(text);
  const chinese=language!=="english";
  const clarify={text:say(language,"Which customer or group should I check, and for which dates?",
    "想查哪位客户，还是某段时间内的一组客户？","想查哪位客戶，還是某段時間內的一組客戶？")};
  try {
    const target=request && "target" in request ? request.target : open?.target;
    if(target && await resolveCustomer(scope,target)!==undefined) return;
    if(!request && !open){
      const name=standaloneName(text);
      if(name && await resolveCustomer(scope,name)!==undefined) return;
    }
    const plan=await planLookup(scope,text,focus);
    if(!plan) return target && !/[谁誰哪]|[为為]什[么麼]|怎么|怎麼|what|which|why/iu.test(target) ? undefined : clarify;
    if(plan.activity) return await activityReport(scope,plan.activity,language);
    const customer=plan.customer ?? (plan.name ? await resolveCustomer(scope,plan.name) : undefined);
    if(!customer) return {text:say(language,"Please give the full saved name or international phone number.",
      "请提供完整姓名或带国家代码的电话号码。","請提供完整姓名或帶國家碼的電話號碼。"),
      clarification:{pending:"overview",whatsAppOnly:true,chinese}};
    const {task}=plan;
    const named=task==="messages" || task==="latest" || task==="chat" || task==="requirements";
    const reply=await customerLookup(scope,named?{kind:task==="latest"?"messages":task,target:"",chinese,
      day:messageDay(text),latestOnly:task==="latest"}:undefined,
      named?undefined:{text,chinese,target:undefined,status:false,overview:task==="overview",whatsAppOnly:true},
      chinese,customer,task==="draft"?"draft":undefined,language);
    return typeof reply==="string"?{text:reply}:reply;
  } catch {
    return {text:say(language,"I couldn’t verify the customer records. Please try again.",
      "暂时无法核实客户记录，请稍后再试。","暫時無法核實客戶紀錄，請稍後再試。")};
  }
}
