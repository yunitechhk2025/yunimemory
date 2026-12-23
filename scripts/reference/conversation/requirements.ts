import {assistantIntent} from "./assistant-intent.ts";
import {insightRequest} from "./metric.ts";
import {activityRequest,type Activity} from "./activity.ts";
import {systemIntent,businessNote} from "./system-knowledge.ts";
import {languageRequest,oneTurn} from "../language.ts";
import { normalizeNumberAAlias } from "../../../src/number-a.ts";

function customerWording(text:string) {
  return text.replace(/[ \t]+/gu," ")
    .replace(/\b(?:(?:my|our|the) )?(?:customer|client)(?: (?:called|named))?(?: *[:,：，] *| +)(?=\S)/iu,"customer ")
    .replace(/(?:(?:(?:我們|我们|我哋|我)(?:的|嘅)? *)?客[戶户人]|我(?:哋)?(?:個|个|的|嘅)客) *[：:，,]? */u,"客戶 ");
}

function customerName(value?:string) {
  const name=value?.trim().replace(/^(?:customer |client |客戶\s*)/iu,"")
    .replace(/^["“「『](.+)["”」』]$/u,"$1").trim();
  if(!name || /^(?:customer|client|list|profile|service|support|database|info|details|overview|status|name|客戶|資料|资料|信息|名單|名单|number[ _-]*[ab]|[號号][碼码]\s*[ab])$/iu.test(name)
    || /\b(?:and|or)\b|[、，,]|\s[和同與与]\s/iu.test(name)) return;
  return name;
}

export function requirementsRequest(content: string | null) {
  if (!content || content.length > 180) return;
  const text = customerWording(content.trim().replace(/[。！!？?.]+$/u, "").trim());
  const zh = /^(?:請|请|麻煩你?|麻烦你?)?\s*(?:幫我|帮我)?\s*(?:總結|总结|整理|歸納|归纳)(?:一下|吓|下)?\s*(?:客戶|客户)?\s*([^。！？\r\n]{1,80}?)\s*(?:嘅|的)\s*(?:要求|需求|需要)(?:呀|吖|啊|啦|喇)?$/u.exec(text);
  const en = /^(?:please )?(?:summari[zs]e|sum up) (?:customer )?(.{1,80}?)(?:['’]s|(?<=s)['’]) (?:requirements|needs|requests)$/iu.exec(text);
  const target = customerName((zh ?? en)?.[1]);
  if (!target || /^(?:我|你|佢|他|她|大家|我們|我们|我哋|客戶|客户|所有客戶|所有客户|my|our|their|his|her|customer)$/iu.test(target)) return;
  return { target, chinese: Boolean(zh) };
}

type CustomerRequest =
  | Activity
  | { kind:"source" | "recent"; chinese:boolean; direction?:"inbound"|"outbound" }
  | { kind:"messages" | "chat" | "requirements"; target:string; chinese:boolean; latestOnly?:boolean; day?: "today"|"yesterday" };

const source = /^(?:在|從|从|查)?\s*(?:number\s*a(?![a-z])|a號碼|a号码|號碼\s*a|号码\s*a|whatsapp)(?:\s*(?:的|嘅|上|入面|里面|裡面))?[\s:：,，]*/iu;
const otherService = /\b(?:gmail|google|drive|e-?mail|outlook|slack|calendar)\b|郵件|邮件|電郵|电邮|雲端硬碟|云端硬盘|日曆|日历/iu;

export function latestMessageOnly(text:string) {
  return /\b(?:last|latest) message\b|最[後后]一[條条](?:訊息|消息|信息|讯息)/iu.test(text);
}

export function messageDay(text:string) {
  if (/\byesterday\b|昨天|昨日|尋日|噚日/iu.test(text)) return "yesterday";
  if (/\btoday\b|今天|今日/iu.test(text)) return "today";
}

export function customerRequest(content: string | null): CustomerRequest | undefined {
  if (!content || assistantIntent(content) || content.length > 300 || systemIntent(content) || languageRequest(content)) return;
  const raw = normalizeNumberAAlias(content.trim().replace(/[。！!？?.]+$/u,"").trim());
  const chinese = /\p{Script=Han}/u.test(raw);
  const activity=insightRequest(raw) ?? activityRequest(raw);
  if(activity) return activity;
  if (source.test(raw) && /^(?:信息|訊息|消息|資料|资料|messages?|info)?$/iu.test(raw.replace(source,""))) {
    return {kind:"source",chinese};
  }
  const text = customerWording(raw.replace(source,"").replace(/^(?:信息|訊息|消息)\s*[\n:：,，]\s*/u,"")
    .replace(/\s+(?:on|from|in) (?:whatsapp|number\s*a)$/iu,"").trim());
  const requirements = requirementsRequest(text);
  if (requirements) return {kind:"requirements",...requirements};
  if (otherService.test(text) || /[\r\n]/u.test(text)) return;
  const compact = text.replace(/\s+/gu,"");
  if (/^(?:幫我|帮我)?(?:睇下|看看|查下)?(?:numbera|whatsapp)?(?:最近|近期)有咩客[呀啊呢]?$/iu.test(compact)) return {kind:"recent",chinese};
  if (/(?:最近|近期|最新|剛剛|刚刚)/u.test(compact) && /客[户戶人]/u.test(compact)
      && /(?:联[系络]|聯[繫絡]|接觸|接触|搵|找|對話|对话|聊天|訊息|消息|信息|名單|名单|資料|资料|客[戶户人][嗎吗呀啊呢]?$)/u.test(compact)
      && !/(?:提醒|安排|建立|新增|刪除|删除|發送|发送|記住|记住)/u.test(compact)) {
    const contact = /(?:联[系络]|聯[繫絡]|搵|找)(?:了|過|过|咗)?/u;
    return {kind:"recent",chinese,direction:!contact.test(compact) ? undefined :
      /^(?:我|我們|我们|我哋)/u.test(compact.split(contact)[1]) ? "inbound" : "outbound"};
  }
  if (/^(?:(?:please |can (?:you|i) )?(?:show (?:me )?|list |see |tell me (?:about )?)?(?:my |our |the )?(?:recent|latest|last) (?:customer|client)(?:s| chats| messages| contacts)|(?:(?:which|what) (?:customers|clients)|who) (?:(?:did (?:i|we) |have (?:i|we) )(?:recently )?(?:contact|message|contacted|messaged)|(?:contacted|messaged) (?:me|us))(?: recently| last)?|(?:customers|clients) (?:i|we) (?:recently )?contacted(?: recently)?)$/iu.test(text)) {
    return {kind:"recent",chinese,direction:/ (?:me|us)(?: recently| last)?$/iu.test(text) ? "inbound" :
      /\b(?:contact|message|contacted|messaged)\b/iu.test(text) ? "outbound" : undefined};
  }

  const zh = text.replace(/^(?:請|请|麻煩|麻烦)?\s*(?:幫我|帮我)?\s*(?:查一下|看一下|睇下|看看|查看|查下)?\s*(?:客戶|客户)?\s*/u,"");
  const incoming = /^(.{1,80}?)\s*(?:最近|剛剛|刚刚|之前|上次|最後|最后|今天|今日|昨日|昨天|尋日|噚日)?\s*(?:(?:給|给|向|俾|畀)我(?:們|们|哋)?)?\s*(?:發|发|傳|传|講|讲|說|说|回覆|回复|send)(?:了|過|过|咗)?\s*(?:(?:給|给|俾|畀)我)?\s*(?:什麼|什么|哪些|咩|乜嘢)(?:樣的|样的|嘅)?\s*(?:消息|信息|訊息|讯息|嘢|內容|内容|話|话)?\s*(?:(?:給|给|俾|畀)我)?(?:呀|啊|呢|嗎|吗)?$/iu.exec(zh)
    ?? /^(?:what(?: messages?)? (?:did|has) (.{1,80}?) (?:recently )?(?:send|sent|say|said|write|written|tell|text|message)(?: (?:to )?(?:me|us))?(?: recently| last| yesterday| today)?)$/iu.exec(text)
    ?? /^(.{1,80}?)\s*(?:的|嘅)?\s*最[後后]一[條条](?:訊息|消息|信息|讯息)(?:係咩|是什麼|是什么)?$/u.exec(zh)
    ?? /^(?:what (?:was|is) |show (?:me )?)?(?:customer |client )?(.{1,80}?)['’]s (?:last|latest) message$/iu.exec(text)
    ?? /^(?:please )?(?:(?:show|give|list|read|find)(?: me)? )?(?:the )?(?:(?:latest|recent|last) )?messages? from (.{1,80})$/iu.exec(text);
  const chat = /^(.{1,80}?)\s*(?:嘅|的)\s*(?:聊天[記记][錄录]|[對对][話话]|消息|訊息|信息)$/u.exec(zh)
    ?? /^(?:show (?:me )?)?(?:my |our |the )?(?:chat|conversation|chat history) with (.{1,80})$/iu.exec(text);
  const target = customerName((incoming ?? chat)?.[1]);
  if (!target || /^(?:我|你|佢|他|她|我哋|我们|我們|客戶|客户|i|you|they|he|she|we|my|his|her|their|them|him)$/iu.test(target)) return;
  const day=incoming && messageDay(text);
  const latestOnly=incoming && latestMessageOnly(text);
  return {kind:incoming ? "messages" : "chat",target,chinese,...(day && {day}),...(latestOnly && {latestOnly})};
}

export function privateRequest(content: string | null, boss = true) {
  content=oneTurn(content)?.question ?? content;
  return Boolean(businessNote(content) || systemIntent(content)) || /^\s*\/(?:archive|wiki)(?:\s|$)/iu.test(content ?? "") || Boolean(customerRequest(content)) || (boss && Boolean(customerQuestion(content)));
}

function overviewName(en:string,zh:string,introduced:string) {
  const info =
    /^(?:(?:what(?: are the)?|do (?:you|we) have|can i (?:get|have|see)) )?(?:(?:any|all|more|some) )?(?:customer |client )?(?:info(?:rmation)?|details?|profile|background|overview|summary|records?)(?: (?:do (?:we|you|i) have|is available))? (?:about|on|for|of) (?:customer |client )?(.{1,80})$/iu.exec(en)
    ?? /^(?:customer |client )?(.{1,80}?)(?:['’]s)? (?:info(?:rmation)?|details|profile|background|overview|summary|records?)$/iu.exec(en)
    ?? /^(?:about|what about(?= (?:customer|client) )|what do (?:we|you|i) know about|what do (?:we|you) have on|who is|who['’]s) (?:customer |client )?(.{1,80})$/iu.exec(en)
    ?? /^(.{1,80}?)\s*(?:的|嘅)?\s*(?:客[户戶])?(?:資料|资料|信息|背景|檔案|档案|簡介|简介|係邊個|是誰|是谁)$/u.exec(zh);
  const correction = /^(?:i (?:mean|meant)|i['’]m referring to) (?:customer |client )?(.{1,80})$/iu.exec(en)
    ?? /^我(?:是說|是说|係講|指的是|指嘅係|說的是|说的是)\s*(.{1,80})$/u.exec(zh);
  const label=/^(?:customer |client )(.{1,80})$/iu.exec(en) ?? /^客戶 (.{1,80})$/u.exec(introduced);
  const name=customerName((info ?? correction ?? label)?.[1]);
  if (!name || /^(?:(?:the|my|our|your|this|that|these|those|tomorrow|today|yesterday|next|last|what|how|why|when|where|it|a|an)\b|我的|你的|呢個|这个)/iu.test(name)) return;
  if (correction && !/^[\p{L}\p{M}’'·-]+(?: [\p{L}\p{M}’'·-]+){0,3}$/u.test(name)) return;
  return name;
}

export function customerQuestion(content:string|null) {
  if (!content || assistantIntent(content) || systemIntent(content) || languageRequest(content) || content.length>500 || /\bcustomer (?:service|support)\b/iu.test(content) || otherService.test(content) || /^\s*\//u.test(content)) return;
  const text = normalizeNumberAAlias(content.trim());
  if (/\b(?:draft|remind|create|delete|remember|schedule|forget)\b|記住|记住|提醒|安排會議|安排会议|刪除|删除|草稿|發送|发送|发消息|發消息/iu.test(text)) return;
  if (/^(?:please )?(?:summari[sz]e|tell me about|explain|analyse|analyze) (?:this|these|the|my|our|your|what|how|why|whether|a|an)\b/iu.test(text) &&
      !/\b(?:customers?|clients?|whatsapp)\b/iu.test(text)) return;
  if (/\b(?:meetings?|appointments?|agenda|attending|attendees|priorities|focus on|to-dos?|briefing)\b|會議|会议|日程|行程|待辦|待办|開會|开会/iu.test(text) &&
      !/\b(?:whatsapp|number\s*a)\b/iu.test(text) &&
      !/^(?:what |when |where )?(?:did|does|has|will) .{1,80} (?:say|agree|confirm|request|ask|want|mention)\b|(?:確認|确认|說過|说过|講過)/iu.test(text)) return;
  const explicit = /客[戶户人]|\b(?:customers?|clients?)\b|number\s*a(?![a-z])|whatsapp/iu.test(text);
  if (/^(?:can you (?:read|access|see|check)|(?:請問|请问)?你?(?:而家|现在|現在)?(?:能不能|可唔可以|可不可以|可以|能否|能|睇唔睇到|讀唔讀到))/iu.test(text)
      && /number\s*a(?![a-z])|whatsapp|a號碼|a号码/iu.test(text)) return;
  const query = customerWording(text.replace(source,"").replace(/[。！!？?.]+$/u,"").trim());
  const introduced = query.replace(/^(?:請問|请问|請|请|麻煩|麻烦)?\s*(?:幫我|帮我|我想知道)?\s*(?:查一下|看一下|睇下|看看|查看|查下|總結|总结|分析|介紹|介绍|關於|关于|跟進一下|跟进一下)?\s*(?:一下|下)?\s*/u,"");
  const zh=introduced.replace(/^(?:客戶|customer) /iu,"");
  const en=query.replace(/\s+(?:on|from|in) (?:whatsapp|number\s*a)$/iu,"").replace(/^(?:please |can you |could you )?(?:check |show me |tell me |give me )?(?:what(?:['’]s| is) )?(?:(?:the|an) )?/iu,"");
  const status =
    /^(?:(?:current|latest) )?(?:status|progress|updates|any updates|latest|news|update(?= (?:on|for|of|with) ))(?: (?:update|report))?(?: (?:on|for|of|with|from)|:)?\s+(?:customer |client )?(.{1,80})$/iu.exec(en)
    ?? /^(?:customer |client )?(.{1,80}?)(?:['’]s)?\s+(?:(?:latest|current|follow[- ]up) )?(?:status|progress|update|updates|status update)$/iu.exec(en)
    ?? /^how(?:['’]s| is) (.{1,80}?) (?:doing|going|progressing)$/iu.exec(en)
    ?? /^how(?:['’]s| is) (?:customer |client )?([\p{L}’'-]+(?: [\p{L}’'-]+){0,3}?)(?: recently| lately)?$/iu.exec(en)
    ?? /^(?:where (?:are we|do we stand) with) (?:customer |client )?(.{1,80})$/iu.exec(en)
    ?? /^(.{1,80}?)\s*(?:的|嘅)?\s*(?:最新|最近|目前|而家|现在|現在)?\s*(?:跟[進进])?\s*(?:狀態|状态|情況|情况|近況|近况|[進进][展度]|最新消息|最近點|最近怎么样|最近怎樣|而家點)(?:怎麼樣|怎么样|如何|點樣|點|如何了)?(?:了|呀|啊|呢|嗎|吗)?$/u.exec(zh);
  if (status && /\b(?:calculated|made|used|defined|different|measured|determined|after|before|about|conversation|case|system|server|order|ticket|payment|weather|project|flight|service|delivery|invoice|shipping|application|account|task|sync|subscription|booking|connection)\b/iu.test(status[1]) && !explicit) return;
  if (status && /^(?:(?:my|your|our|the|a|an|it|this|that|today|tomorrow|everyone|everything|business|work|life|traffic|send|check|show|what|how|why|when)\b|(?:request|job|health|customer|client)$|我[的嘅]|訂單|订单|付款|系統|系统)/iu.test(status[1])) return;
  const subject = status ??
    /^(.{1,80}?)\s*(?:的|嘅)?\s*(?:預算|预算|報價|报价|價錢|价格|付款|訂單|订单|交貨|交货|跟進|跟进|進度|进度|要求|需求|資料|资料|情況|情况|需要|想要|想買|想买|想做|有沒|有没|有冇|幾時|什么时候|什麼時候|幾多|幾錢|最近|之前|上次|說過|说过|講過|確認|确认|回覆|回复|同意|決定|决定|有咩|有什麼|有什么|係邊個|是谁|是誰)/u.exec(zh)
    ?? /^(?:what(?:'s| is| was| are| were)? |how much (?:is |was )?|tell me about |summari[zs]e |show me )?(?:the )?(?:customer |client )?(.{1,80}?)['’]s (?:budget|needs?|orders?|quote|price|status|details|payment|delivery|requests?|history|requirements?|concerns?|deadline|latest|next steps?)/iu.exec(query)
    ?? /^(?:(?:what|when|how|how much|which \w+) )?(?:did|does|has|is|was|will|would|can) (?:customer |client )?(.{1,80}?) (?:agree|need|want|ask|request|say|tell|decide|confirm|pay|paid|reply|respond|order|book|change|cancel|accept|expect|mention|looking|interested|waiting|discuss|approve|send|sent|complain)\w*\b/iu.exec(query)
    ?? /^(?:summari[zs]e|how (?:do|should) (?:i|we) follow up with|what did (?:we|i) (?:offer|promise|quote|tell)|what did (?:we|i) discuss with) (?:customer |client )?(.{1,80})$/iu.exec(query);
  const profile = !status ? overviewName(en,zh,introduced) : undefined;
  const overview = Boolean(profile && (!subject || subject[1].trim()===profile));
  const target = customerName(subject?.[1] ?? profile);
  if (target && /^(?:今天|今日|聽日|明天|昨天|昨日|我今天|我今日|你|我|佢|她|他|我們|我们|我哋|你們|你们|my|your|our|the|i|us|you|he|she|it|we|they|his|her|their|him|them|this|that|your staff)$/iu.test(target)) return;
  if (!target && !explicit) return;
  const phones = text.match(/\+[1-9](?:[ -]?[0-9]){5,14}/gu);
  const conflict = phones && (phones.length!==1 || phones[0]!==target);
  const whatsAppOnly = overview || source.test(text) || /\s+(?:on|from|in) (?:whatsapp|number\s*a)$/iu.test(text);
  return {text,overview,status:Boolean(status),whatsAppOnly,target:conflict ? undefined : target,chinese:/\p{Script=Han}/u.test(text)};
}

export const outsideArchiveLookup = `NOT EXISTS (
  SELECT 1 FROM agent_runs lookup
  WHERE lookup.conversation_id=a.conversation_id AND lookup.archive_grant IS NOT NULL
    AND lookup.trigger_message_id>=a.message_id AND NOT EXISTS (
      SELECT 1 FROM agent_runs prior WHERE prior.conversation_id=a.conversation_id
        AND prior.trigger_message_id>=a.message_id AND prior.trigger_message_id<lookup.trigger_message_id)
)`;
