import {addDays,hongKongNow} from "../../../src/hk-time.ts";
import {writtenLanguage} from "../language.ts";
import {activityDates,activityPeriod,type Activity,type Period} from "./activity.ts";

export const external=/\b(?:gmail|google|drive|e-?mail|calendar|linked chats?|linked phones?|slack|wechat|outlook|telegram|meetings?|phone calls?)\b|微信|郵件|邮件|電郵|电邮|電話|电话|日曆|日历|会议|會議|雲端硬碟|云端硬盘/iu;
export const unsupportedMetric=/\b(?:amount|paid|paying|revenue|payments?|profit|ROI)\b|金额|金額|[营營]收|[营營][业業][额額]|成交[额額]|付款|收款|收入|(?:sent|sent me|sent us|received|wrote).{0,15}most messages|最多.{0,8}(?:[发發][给給]|收到)|[发發](?:了|来|來)?.{0,5}最多/iu;
export const metrics=["volume","importance","opportunity","risk","promises","trend"] as const;
export type Metric=typeof metrics[number];

export function insightPeriod(text:string,prior?:Period) {
  const today=hongKongNow().date;
  const dates=activityDates(text);
  const comparison=/(?:本月|这个月|這個月|this month).*(?:上[个個]?月|last month)|(?:上[个個]?月|last month).*(?:本月|这个月|這個月|this month)/iu.test(text);
  if(comparison) return activityPeriod("this month");
  if(dates.length) return dates.length===1 ? activityPeriod(dates[0]) : undefined;
  if(/(?:这|這|最近|过去|過去|近)一[个個]月|past month|last 30 days/iu.test(text)) return activityPeriod("last 30 days");
  if(/前天|前日|去年|今年|明天|明日|季度|[一二三四五六七八九十\d]+[天日年月周週号號]|\d+[\/-]\d+|\b(?:last|past|next|this) (?:\w+ )?(?:days?|weeks?|months?|years?|quarters?)\b|\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/iu.test(text)) return;
  return prior ?? {start:addDays(today,-29),end:today};
}

export function insightRequest(text:string,prior?:Activity):Activity|undefined {
  if(text.length>500 || external.test(text) || unsupportedMetric.test(text) || /^(?:\/|记住|記住)|提醒|删除|刪除|[发發][给給送]|[转轉][发發]|[邮郵]件|微信|日[历曆]|\b(?:drive|calendar|gmail|email|send|schedule|remind|remember|delete|translate|write|draft)\b|翻[译譯]|写一|改[写寫]|\+\d/iu.test(text)) return;
  if(!/(?:客[户戶人]|谁|誰|邊個|whats\s*app|生意|[业業][务務]|\b(?:customers?|clients?|who|whom|leads?|chats?)\b)/iu.test(text)) return;
  if(/(?:[客戶户]+|customer|client)\s+[A-Za-z][A-Za-z.-]+/iu.test(text) && !/\b(?:which|what|who|the) (?:customer|client)\b/iu.test(text)) return;
  if(!/谁|誰|哪|邊|客[戶户][群们們]|所有|全部|排名|趋势|趨勢|[业業][务務]|生意|\b(?:who|which|whom|customers|clients|leads|chats|trend|most active)\b/iu.test(text)) return;
  let metric:Metric|undefined;
  if(/聊.{0,5}最多|[沟溝]通.{0,6}最多|最[频頻]繁|(?:對話|对话|[消訊信]息|互[动動]|傾).{0,6}最多|最多.{0,6}(?:消息|聊天|[对對][话話])|(?:chat|talk|sp[eoa]ke?|messag|communicat|interact).{0,35}\bmost\b|most (?:active|messages|frequent)|message volume/iu.test(text)) metric="volume";
  else if(/最重要|最有价值|最有價值|最值得跟[进進]|重要性|most important|highest priority|most valuable|prioriti[sz]e/iu.test(text)) metric="importance";
  else if(/成交机[会會]|成交機會|最.{0,8}成交|[购購][买買]意[向愿願]|商[机機]排名|likely to (?:buy|close|convert)|sales opportunit|closest to (?:closing|a deal)/iu.test(text)) metric="opportunity";
  else if(/流失|失[联聯]|[变變]冷|冷淡|沉默|churn|at risk|gone quiet|went quiet/iu.test(text)) metric="risk";
  else if(/承[诺諾]|答[应應]|promis|commitment/iu.test(text) && /哪些|[谁誰]|什么|什麼|有咩|[追跟]踪|\b(?:what|which|who|our|all)\b/iu.test(text)) metric="promises";
  else if(/趋势|趨勢|[对對]比|[比較较].{0,10}(?:上月|上个月)|[环環]比|trend|compar|vs\.? /iu.test(text)) metric="trend";
  if(!metric || (metric!=="volume" && !/客[户戶人]|生意|[业業][务務]|whats\s*app|\b(?:customers?|clients?|leads?|chats?)\b/iu.test(text))) return;
  const period=insightPeriod(text,prior?.period);
  const language=writtenLanguage(text);
  return {kind:"activity",count:false,filter:"all",metric,period,invalid:!period,language,chinese:language!=="english"};
}
