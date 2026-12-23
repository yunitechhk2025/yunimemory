import { randomUUID } from "node:crypto";

export type CustomerRef = { phone:string; label:string };
type Focus = { customer:CustomerRef; expires:number };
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

export function startFocus(customer:CustomerRef) {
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

export function rememberDelivered(conversation:string, sender:string, grant:string, trigger:string, reply:string, customer:CustomerRef) {
  save(conversations,conversation,{sender,grant,trigger,reply,customer});
}

export function previousFocus(run:{conversationId:string;waId:string;afterId:string}, grant:string, preceding:string, quote:string|null) {
  const item=conversations.get(run.conversationId);
  if (!item || item.expires<=Date.now() || item.sender!==run.waId || item.grant!==grant ||
      item.trigger!==run.afterId || item.reply!==preceding || (quote && quote!==item.reply)) return;
  return item.customer;
}

export function followUp(text:string|null|undefined) {
  if (!text || text.length>180) return;
  const query=text.trim().replace(/[。！!？?.]+$/u,"").replace(/^(?:please |can you |could you |請|请|麻煩|麻烦)?(?:幫我|帮我)?\s*/iu,"");
  if (/^(?:what (?:did|has|have) (?:he|she|they) (?:recently )?(?:send|sent|say|said|write|written|text|tell|message)(?: (?:to )?(?:me|us))?(?: recently| last| yesterday| today)?|(?:show (?:me )?)?(?:recent |latest )?messages from (?:him|her|them)|[他她佢](?:今日|今天|昨天|昨日|尋日|噚日|最近|上次)?(?:給我|给我|俾我)?(?:發|发|講|讲|傳|传|說|说|send)(?:了|咗)?(?:什麼|什么|咩|乜嘢)(?:消息|訊息|信息|嘢)?(?:給我|给我|俾我)?(?:呀|呢)?)$/iu.test(query)) return "messages";
  if (/^(?:(?:draft|write|prepare) (?:me )?(?:a |the )?(?:follow[- ]?up(?: message| reply)?|reply|response)(?: (?:to|for) (?:him|her|them))?|(?:起草|寫|写|草擬|草拟)(?:一[條条個个封])?(?:跟[進进])?(?:訊息|消息|回覆|回复)|(?:回覆|回复|覆)[他她佢])$/iu.test(query)) return "draft";
  if (/^(?:(?:any |show (?:me )?)?(?:related |relevant |his |her |their )?(?:documents|files)|(?:有冇|有沒有|有没有)?(?:相關|相关)(?:文件|文檔|文档)(?:嗎|吗)?)$/iu.test(query)) return "documents";
  if (/^(?:(?:what(?:'s| is| are| about) )?(?:his|her|their) (?:needs?|requirements?|budget|quote|deadline|next steps?|concerns?|decision|status)|what (?:did|does|do|has|have) (?:he|she|they) (?:need|want|agree to|confirm|decide|ask for|request|promise|accept|pay)|what did (?:i|we) (?:promise|tell|offer) (?:him|her|them)|(?:how should (?:i|we) follow up|what(?:'s| is) (?:still )?(?:open|pending|next)|next steps?)|[他她佢](?:的|嘅)?(?:要求|需求|預算|预算|近況|近况|情況|情况|需要咩|要咩|想要什麼|想要什么|確認咗未|有咩要求|有咩需要)(?:呢|是多少|幾多|多少)?|下一步(?:呢|點做|怎么做)?)$/iu.test(query)) return "question";
}
