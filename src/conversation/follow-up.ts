import type {Activity} from "./activity.ts";
import { randomUUID } from "node:crypto";

export type CustomerRef = { phone:string; label:string };
export type Clarification = {
  pending:"messages"|"chat"|"requirements"|"overview"|"status";
  latestOnly?:boolean;
  day?:"today"|"yesterday";
  chinese:boolean;
  whatsAppOnly:boolean;
};
export type CustomerFocus = CustomerRef | Clarification | Activity;
type Focus = { customer:CustomerFocus; expires:number };
const lifetime=15*60_000;
const tabs = new Map<string,Focus>();
const conversations = new Map<string,Focus & {sender:string; grant:string; trigger:string; reply:string}>();

function save<T extends Focus>(cache:Map<string,T>, key:string, entry:Omit<T,"expires">) {
  cache.delete(key);
  if (cache.size >= 1024) cache.delete(cache.keys().next().value!);
  const item = {...entry,expires:Date.now()+lifetime} as T;
  cache.set(key,item);
  setTimeout(()=>{
    if (cache.get(key)===item) cache.delete(key);
  },lifetime).unref();
}

export function startFocus(customer:CustomerFocus) {
  const token=randomUUID();
  save(tabs,token,{customer});
  return token;
}

export function takeFocus(token?:string) {
  if (!token) return;
  const entry=tabs.get(token);
  tabs.delete(token);
  if (entry && entry.expires>Date.now()) return entry.customer;
}

export function rememberDelivered(conversation:string, sender:string, grant:string, trigger:string, reply:string, customer:CustomerFocus) {
  save(conversations,conversation,{sender,grant,trigger,reply,customer});
}

export function previousFocus(run:{conversationId:string;waId:string;afterId:string}, grant:string, preceding:string, quote:string|null) {
  const item=conversations.get(run.conversationId);
  if (!item || item.expires<=Date.now() || item.sender!==run.waId || item.grant!==grant ||
      item.trigger!==run.afterId || item.reply!==preceding || (quote && quote!==item.reply)) return;
  return item.customer;
}

export function standaloneName(text?:string) {
  if (!text || text.length>100) return;
  const name=text.trim().replace(/^(?:請|请|幫我|帮我)?(?:介紹|介绍|查|查看|看|睇)(?:一下|下)\s*/u,"").replace(/[。！？.!?]+$/u,"").trim().replace(/[ \t]+/gu," ");
  if (name.length<2 || name.length>80) return;
  if (/^(?:hi|hello|hey|thanks?|thank you|ok(?:ay)?|yes|no|stop|cancel|help|continue|good (?:morning|evening|night)|你好|多謝|謝謝|谢谢|好[的呀]|繼續|继续)$/iu.test(name)) return;
  if (/^(?:(?:please|can|could|would|will you|who|what|why|where|when|how|plan|prepare|draft|remind|write|create|delete|schedule|remember|summari[zs]e|translate|send|email|check|show|tell|list) |今天|今日|明天|聽日|幫我|帮我|請|请|提醒|安排|記住|记住|發送|发送)/iu.test(name)) return;
  if (/^\p{L}[\p{L}\p{M}’'·-]*(?: \p{L}[\p{L}\p{M}’'·-]*){0,4}$/u.test(name) || /^\+[1-9](?:[ -]?[0-9]){5,14}$/u.test(name)) return name;
}

export function followUp(text:string|null|undefined) {
  if (!text || text.length>180) return;
  const query=text.trim().replace(/[。！!？?.]+$/u,"").replace(/^(?:please |can you |could you |請|请|麻煩|麻烦)?(?:幫我|帮我)?\s*/iu,"");
  if (/^(?:(?:what (?:was|is) |show (?:me )?)?(?:his|her|their) (?:last|latest) message|(?:show (?:me )?)?(?:the )?(?:last|latest) message from (?:him|her|them)|[佢他她](?:的|嘅)?最[後后]一[條条](?:訊息|消息|信息|讯息)(?:係咩|是什麼|是什么)?)$/iu.test(query)) return "messages";
  if (/^(?:what (?:did|has|have) (?:he|she|they) (?:recently )?(?:send|sent|say|said|write|written|text|tell|message)(?: (?:to )?(?:me|us))?(?: recently| last| yesterday| today)?|(?:show (?:me )?)?(?:recent |latest )?messages from (?:him|her|them)|[他她佢](?:今日|今天|昨天|昨日|尋日|噚日|最近|上次)?(?:給我|给我|俾我)?(?:發|发|講|讲|傳|传|說|说|send)(?:了|咗)?(?:什麼|什么|咩|乜嘢)(?:消息|訊息|信息|嘢)?(?:給我|给我|俾我)?(?:呀|呢)?)$/iu.test(query)) return "messages";
  if (/^(?:(?:draft|write|prepare) (?:me )?(?:a |the )?(?:follow[- ]?up(?: message| reply)?|reply|response)(?: (?:to|for) (?:him|her|them))?|(?:起草|寫|写|草擬|草拟|准备|準備)(?:一[條条個个封])?(?:跟[進进])?(?:訊息|消息|回覆|回复)|(?:回覆|回复|覆)[他她佢])$/iu.test(query)) return "draft";
  if (/^(?:(?:any |show (?:me )?)?(?:related |relevant |his |her |their )?(?:documents|files)|(?:有冇|有沒有|有没有)?(?:相關|相关)(?:文件|文檔|文档)(?:嗎|吗)?)$/iu.test(query)) return "documents";
  if (/^(?:(?:what(?:'s| is| are| about) )?(?:his|her|their) (?:needs?|requirements?|budget|quote|deadline|next steps?|concerns?|decision|status)|what (?:did|does|do|has|have) (?:he|she|they) (?:need|want|agree to|confirm|decide|ask for|request|promise|accept|pay)|what did (?:i|we) (?:promise|tell|offer) (?:him|her|them)|(?:how should (?:i|we) follow up|what(?:'s| is) (?:still )?(?:open|pending|next)|next steps?)|[他她佢](?:的|嘅)?(?:要求|需求|預算|预算|近況|近况|情況|情况|需要咩|要咩|想要什麼|想要什么|確認咗未|有咩要求|有咩需要)(?:呢|是多少|幾多|多少)?|下一步(?:呢|點做|怎么做)?)$/iu.test(query)) return "question";
}
