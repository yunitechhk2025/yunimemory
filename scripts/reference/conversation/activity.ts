import {addDays,hongKongNow,nextMonday} from "../../../src/hk-time.ts";
import {writtenLanguage,type Language} from "../language.ts";

export type Period={start:string;end:string};
export type Activity = {
  kind:"activity";
  afterMessage?:string;
  report?:import("../../../src/intelligence/model.ts").Report;
  metric?:import("./metric.ts").Metric;
  filter:"all"|"inbound"|"outbound"|"waiting"|"new"|"both";
  period?:Period;
  count:boolean;
  chinese:boolean;
  language:Language;
  invalid?:boolean;
  offset?:number;
  pageSize?:number;
  waiting?:number;
  both?:number;
  total?:number;
  ambiguous?:boolean;
  priority?:boolean;
  within?:Activity['filter'][];
};

const relative = [
  ["today","今天","今日"],["yesterday","昨天","昨日","尋日","噚日"],
  ["this week","本周","這周","这周","本週","今個星期","今个星期","這星期","这个星期"],
  ["last week","上周","上週","上星期","上個星期","上个星期"],
  ["this month","本月","今個月","今个月","这个月","這個月"],
  ["last month","上月","上個月","上个月"]
];
export function activityPeriod(label:string,today=hongKongNow().date):Period|undefined {
  const monday=addDays(nextMonday(today),-7);
  const month=today.slice(0,8)+"01";
  const day=(start:string,end=start)=>({start,end});
  switch(relative.findIndex(names=>names.includes(label))) {
    case 0:return day(today);
    case 1:return day(addDays(today,-1));
    case 2:return day(monday,today);
    case 3:return day(addDays(monday,-7),addDays(monday,-1));
    case 4:return day(month,today);
    case 5:return day(addDays(month,-1).slice(0,8)+"01",addDays(month,-1));
  }
  const last=/^(?:last |past |最近|過去|过去)(\d{1,3})(?: days?|天|日)$/u.exec(label);
  if(last && +last[1]>0) return day(addDays(today,1-Number(last[1])),today);
  const dates=label.match(/\d{4}-\d\d-\d\d/gu);
  if(dates && dates.every(d=>addDays(d,0)===d) && dates[0]<=dates.at(-1)!) return day(dates[0],dates.at(-1));
}

const dateToken = new RegExp([
  "(?:from |between |on |從|从)?[0-9]{4}-[0-9]{2}-[0-9]{2}(?:(?: to | and | through |至|到| – )[0-9]{4}-[0-9]{2}-[0-9]{2})?",
  "(?:(?:last|past) [0-9]{1,3} days?|(?:最近|過去|过去)[0-9]{1,3}[天日])",
  ...relative.flat()
].join("|"),"u");
export function activityDates(text:string) {
  return Array.from(text.toLowerCase().matchAll(new RegExp(dateToken.source,"gu")),m=>m[0]);
}
function clean(input:string) {
  return input.toLowerCase().trim().replace(/[。！!？?.]+$/u,"").replace(/[’]/gu,"'")
    .replace(/\s+/gu," ").replace(/^(?:(?:(?:please |can you |could you )?(?:tell me ))|please |can you |could you |请问|請問|幫我睇下|帮我看看|請|请)/u,"")
    .replace(/(?:\b(?:on|via|over|in|through) |(?:通过|通過|透过|透過|使用|用|在|喺)\s*)?(?:whats\s*app(?:\s*(?:business|商[業业]版))?|number a)(?![a-z])(?:\s*(?:上(?!周|週|个|個|星期|月)|里|裡|入面))?[:：,，]?/u," ").trim();
}

function chineseActivity(text:string) {
  return text.replace(/我(?:哋|們|们)/gu,"我")
    .replace(/(?:哪(?:些|[几幾][个個位]?)|邊啲|(?:多少|幾多|几|幾)[个個位]?)客[戶户人]?|誰|邊個/u,"谁")
    .replace(/^(我?)都?有?(?=[跟同和與与谁])/u,"$1")
    .replace(/(?:有[過过]|[進进]行[過过了]?)(?=交流|[沟溝]通|[对對][话話])/u,"")
    .replace(/(?:聊[过過了]?天|傾[過咗]?偈|[沟溝]通|聊|傾|[对對][话話]|交流)[過了过咗]?/u,"聊");
}

export function activityRequest(input:string):Activity|undefined {
  let text=clean(input);
  const language=writtenLanguage(input);
  const chinese=language!=="english";
  text=text.replace(/\b(?:in|during|over) (?:the )?(?=(?:past|last) \d+ days?)/u,"");
  const token=text.match(dateToken)?.[0];
  const period=token ? activityPeriod(token) : undefined;
  if(token) text=text.replace(token," ");
  text=text.replace(/^(?:in|during|over) (?:the )?$/u,"").replace(/\s+(?:during|in|over)\s*$/u,"");
  text=text.trim().replace(/\s+/gu,chinese ? "" : " ").replace(/[呀啊呢嗎吗]$/u,"");
  if(chinese) text=text.replace(/[,，]/gu,"");
  const count=/^(?:how many |(?:what(?:'s| is) )?(?:the )?(?:total |number of )|.*(?:多少|幾多|(?<!哪)[几幾][个個位]))/u.test(text);
  function result(filter:Activity["filter"]):Activity {
    return {kind:"activity",filter,period,count,chinese,language,...(token && !period && {invalid:true})};
  }
  if(/^(?:我的|我們的|我们的|我哋嘅)?客[戶户]有(?:多少|幾多|幾|几)[个個位]?$/u.test(text)) return result("all");
  if(/^(?:how many (?:custom|(?:active )?customers?|clients?|customer contacts?|custumers?|costumers?)(?: do (?:i|we) have| are there| in total)?|(?:what(?:'s| is) )?(?:the )?(?:total (?:number of )?|number of )(?:customers|clients)|(?:list|show)(?: me)? (?:all |my |our )?(?:customers|clients))$/u.test(text)
    || /^(?:我|我們|我们|我哋)?(?:一共|總共|总共)?(?:有|擁有|拥有)?(?:多少|幾多|几个|幾個)(?:個|个|位)?客[戶户人]?(?:總數|总数)?$/u.test(text)) return result("all");
  if(/^(?:(?:how many|which|list|show(?: me)?) new (?:customers|clients)(?: do (?:i|we) have| are there)?|which (?:customers|clients) are new)$/u.test(text)
    || /^(?:我|我們|我们|我哋)?(?:有|新增了?)?(?:哪[些几]|哪些|邊啲|幾多|多少|几个|幾個)(?:個|个|位)?新客[戶户人]?$/u.test(text)) return {...result("new"),count:count && !/哪几个|哪幾個/u.test(text)};
  if(/^(?:(?:who|which customers|how many customers) (?:is waiting for a reply|are waiting for a reply|needs? a reply|haven't received a reply|haven't (?:i|we) (?:answered|replied to))|(?:show|list)(?: me)? (?:unanswered chats|customers awaiting a reply))$/u.test(text)
    || /^(?:(?:我|我们|我們|我哋)?(?:還沒|还没|未)(?:回覆|回复|覆)(?:哪些客[户戶]|邊啲客|谁|誰|邊個)|(?:哪些客[戶户]|邊啲客[戶户]?|誰|谁|邊個)(?:等緊回覆|在等回复|未覆|在等回覆))$/u.test(text)) return result("waiting");
  const pending=chineseActivity(text).replace(/^(?:帮我查一下|帮我查查|帮我看下|看看|查一下|现在|而家|呃|嗯)/u,"")
    .replace(/(?:没有|沒有|未曾|没|沒|未)(?:回[复覆]?|覆)[过過咗]?/u,"未回");
  if(/^(?:谁(?:的|嘅)?(?:消息|信息|訊息|留言)我?(?:还|還|仲)?未回|我?(?:还|還|仲)?未回(?:给|給)?谁(?:的|嘅)?(?:消息|信息|訊息|留言)?|(?:有)?谁(?:的|嘅)?(?:消息|信息|訊息|留言)(?:还|還|仲)?未回)$/u.test(pending)
    || /^whose messages? (?:have|haven't) (?:i|we) (?:not )?(?:answered|replied to)(?: yet)?$/u.test(text) && /haven't|not /u.test(text)) return result("waiting");
  if(!token && !/whats\s*app|customers|clients|客[戶户]/iu.test(input)) return;
  const en=text.replace(/^who (?:have|has) (i|we) (?:been )?(messaged|contacted|chatted with|talked to)$/u,(_,subject,action)=>"who did "+subject+" "+action.replace("messaged","message").replace("contacted","contact").replace("chatted","chat").replace("talked","talk"))
    .replace(/^(?:which|how many) (?:customers|clients) /u,"who ");
  const zh=chineseActivity(text);
  if(/^who did (?:i|we) (?:talk to|speak (?:with|to)|chat with|communicate with|chat to|interact with)$/u.test(en)
    || /^(?:我?[跟同和與与]谁|谁[跟同和與与]我)聊(?:一共多少位)?$/u.test(zh)
    || /^[跟同和與与]我聊的客[户戶]有哪些$/u.test(zh)) return result("all");
  if(/^who (?:messaged|contacted|texted|wrote to|reached out to|sent (?:a )?messages? to) (?:me|us)$/u.test(en)
    || (/whats\s*app/iu.test(input) && zh==="谁我")
    || /^谁(?:主[动動])?(?:(?:联系|聯絡|聯繫|搵|找|發消息給|发消息给|发信息给|發訊息俾)(?:過|过|咗|了)?我(?:哋|們|们)?|(?:给|給|俾)我(?:哋|們|们)?[发發](?:了|咗)?(?:消息|訊息|信息))$/u.test(zh)) return result("inbound");
  if(/^who did (?:i|we) (?:message|contact|text|reach out to)$/u.test(en)
    || /^我(?:主[动動])?(?:联系|聯絡|聯繫|搵|找)(?:過|过|咗|了)?谁$/u.test(zh)) return result("outbound");
}

export function refineActivity(prior:Activity,next:Activity):Activity {
  const within=new Set(prior.within);
  if(prior.filter!=="all") within.add(prior.filter);
  within.delete(next.filter);
  return {...next,within:[...within]};
}

export function activityFollowUp(input:string,prior?:Activity):Activity|undefined {
  prior ??= {kind:"activity",filter:"all",count:false,language:"english",chinese:false};
  const text=clean(input);
  const detected=writtenLanguage(input);
  const language=prior.chinese && detected==="traditional" && !/[邊個幾兩雙尋噚頁週覆]/u.test(input)
    ? prior.language : detected;
  const next={...prior,language,chinese:language!=="english",offset:0,ambiguous:false,priority:false};
  const period=text.replace(/^(?:what about |how about |那|咁)/u,"").replace(/呢$/u,"");
  if(period.match(dateToken)?.[0]===period) {
    const range=activityPeriod(period);
    return {...next,period:range,invalid:!range};
  }
  if(prior.metric && /^(?:哪[个個位]最重要|who is most important)$/u.test(text)) return {...next,metric:"importance"};
  if(prior.metric) return;
  if(/^(?:show more|more|next|next page|还有呢|還有呢|下一頁|下一页|更多)$/u.test(text)) return {...next,count:false,offset:(prior.offset??0)+(prior.count?0:prior.pageSize??8)};
  if(/^(?:who|which ones|show me|show them|list them|哪[几些]个?|哪幾個|邊幾個|邊啲|是誰|是谁)$/u.test(text)) return {...next,count:false};
  if(/^(?:who (?:is waiting|needs a reply)|哪些(?:还没|還沒|未)回[覆复]|邊啲未覆)$/u.test(text)) return refineActivity(prior,{...next,count:false,filter:"waiting"});
  if(/^(?:哪[个個位]最重要|先跟[进進]哪[个個位]|邊個最急|who (?:comes first|should (?:i|we) (?:prioriti[sz]e|reply to first)))$/u.test(text)) return {...next,count:false,priority:true};
  const subset=/^(?:which |哪|邊)(one|two|three|four|five|six|seven|eight|nine|ten|[一二三四五六七八九十]|\d+)[个個]?$/u.exec(text.replace(/[两兩]/u,"二"));
  if(subset) {
    const n=Number(subset[1]) || "一二三四五六七八九十".indexOf(subset[1])+1 ||
      "one two three four five six seven eight nine ten".split(" ").indexOf(subset[1])+1;
    const group=!prior.count && prior.filter==="all" && n!==prior.total;
    if(group && n===prior.waiting && n===prior.both) return {...next,ambiguous:true};
    const filter=group && n===prior.waiting ? "waiting" : group && n===prior.both ? "both" : prior.filter;
    return refineActivity(prior,{...next,count:false,filter});
  }
  if(/^(?:both ways|two-way|雙向|双向)$/u.test(text)) return refineActivity(prior,{...next,count:false,filter:"both"});
}
