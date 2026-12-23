import type {Activity} from "./activity.ts";
import { randomUUID } from "node:crypto";

type Subject = {requested?:import("../intelligence/model.ts").Plan["topic"];range?:import("./activity.ts").Period;whatsAppOnly?:boolean};
export type CustomerRef = Subject & { phone:string; label:string };
export type Clarification = Subject & {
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
