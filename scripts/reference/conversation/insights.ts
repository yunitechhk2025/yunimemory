import {privatePlan} from "../../../src/llm.ts";
import {authorizedRead} from "./compose.ts";
import {config} from "../../../src/config.ts";
import {pool} from "../../../src/db.ts";
import {permission,type CustomerAccess} from "../../../src/customer/access.ts";
import {addDays,hongKongNow} from "../../../src/hk-time.ts";
import {say,type Language} from "../language.ts";
import {archiveRows,maskLoginPair} from "../../../src/number-a-archive.ts";
import {redactSensitive} from "../../../src/sensitive.ts";
import {type Activity,type Period} from "./activity.ts";

function priorRange({start,end}:Period) {
  const previous=addDays(start,-1);
  if(start.endsWith("-01") && start.slice(0,7)===end.slice(0,7)
    && (end===hongKongNow().date || addDays(end,1).endsWith("-01"))) return {start:previous.slice(0,8)+"01",end:previous};
  const days=1+(Date.parse(end)-Date.parse(start))/86400000;
  return {start:addDays(start,-days),end:previous};
}

type Stats={id:string;name:string; n:number;received:number;days:number;prev:number;last:string;waiting:boolean;
  rank:number; completion:string|null; signal:string|null; promised:string|null; urgent:boolean; commitment:string|null; intent:string|null; history:number};
function safe(text:string) {
  return redactSensitive(maskLoginPair(text)).replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/gu," ").replace(/\s+/gu," ").trim();
}

async function prioritize(scope:CustomerAccess,items:Stats[],metric:string) {
  if(items.length<2 || (metric!=="importance" && metric!=="opportunity")) return;
  const candidates=items.map((item,index)=>({index,customerMessages:item.received,staffMessages:item.n-item.received,
    activeDays:item.days,earlierMessages:item.history,lastActive:item.last,unanswered:item.waiting,urgencyMention:item.urgent,
    purchaseMention:item.signal,staffPromise:item.promised,possibleCompletion:item.completion}));
  const authorized=authorizedRead(scope);
  const decision=await privatePlan([
    {role:"system",content:"Choose which candidate to investigate first. Return JSON only {\"index\":0,\"reason\":\"purchaseMention\"}. "+
      "Use an existing zero-based index and one nonempty evidence field: purchaseMention, unanswered, urgencyMention or staffPromise. "+
      "For opportunity prioritize recent buying signals. For importance balance urgency, outstanding commitments, buying signals, historical depth and two-way engagement. "+
      "Never treat high message count as a purchase or an earlier promise as overdue. If no defensible choice return {}."},
    {role:"user",content:JSON.stringify({metric,candidates})}
  ],authorized);
  if(!await authorized()) throw new Error("Customer access changed");
  if(!decision || typeof decision!=="object" || Object.keys(decision).sort().join(",")!=="index,reason" ||
      !("index" in decision) || !("reason" in decision) || typeof decision.index!=="number" || !Number.isInteger(decision.index)) return;
  const candidate=candidates[decision.index];
  const key=(["purchaseMention","unanswered","urgencyMention","staffPromise"] as const).find(k=>k===decision.reason);
  if(!candidate || !key || !candidate[key] || (key==="staffPromise" && candidate.possibleCompletion)) return;
  items.unshift(...items.splice(decision.index,1));
  return key;
}

export async function insightReport(scope:CustomerAccess,activity:Activity,lang:Language) {
  const metric=activity.metric!,period=activity.period!;
  const previous=priorRange(period);
  const params:unknown[]=[config.archiveId,period.start,addDays(period.end,1),previous.start,metric];
  const {rows:[row]}=await pool.query(`
    WITH allowed AS (SELECT ${permission(scope,params)} AS ok), base AS (
      SELECT contact_wa_id AS id,customer_name AS name,message_id,direction='inbound' AS incoming,sent_at,
        (sent_at AT TIME ZONE 'Asia/Hong_Kong')::date AS day,content
      FROM (${archiveRows}) a WHERE source_id=$1 AND (SELECT ok FROM allowed)
        AND contact_wa_id ~ '^[1-9][0-9]{5,14}$' AND sent_at<=now()
    ), events AS (
      SELECT *,day >= $2::date AND day < $3::date AS current_period,
        incoming AND content ~* '(取消|不需要|不买|不買|不再|不用了|不要了|拒绝|拒絕|cancel|not interested|no longer|declined)' AS declined,
        NOT incoming AND content ~* '(已发|已發|已完成|已寄|已经发|已經發|have sent|already sent|completed)' AS done,
        incoming AND content ~* '(报价|報價|预算|預算|下单|落單|合同|签约|簽約|订购|訂購|确认购买|確認購買|quotation|quote|pricing|budget|contract|purchase order|ready to buy)'
          AND content !~* '(取消|不需要|不用|拒绝|拒絕|不买|不買|不再|不要|无法|cancel|not interested|do not|no budget|no longer|declin)' AS buying,
        NOT incoming AND content ~* '(我会|我會|我们会|我們會|我哋會|我答应|我答應|承诺|承諾|i will|we will|we.ll |i.ll )'
          AND content !~* '(不會|不会|will not|won.t |已经|已經|already)' AS promise
      FROM base WHERE day >= $4::date
    ), stats AS (
      SELECT id,max(name) AS name,count(*) FILTER(WHERE current_period)::int AS n,
        count(*) FILTER(WHERE day<$2::date)::int AS prev,count(DISTINCT day) FILTER(WHERE current_period)::int AS days,
        count(*) FILTER(WHERE current_period AND incoming)::int AS received,
        to_char(max(sent_at) FILTER(WHERE day<$3::date) AT TIME ZONE 'Asia/Hong_Kong','YYYY-MM-DD') AS last,
        max(sent_at) FILTER(WHERE current_period AND incoming) = max(sent_at)
          AND coalesce(max(sent_at) FILTER(WHERE NOT incoming)<max(sent_at),true) AS waiting,
        CASE WHEN max(sent_at) FILTER(WHERE current_period AND buying) >
          coalesce(max(sent_at) FILTER(WHERE declined),'-infinity') THEN max(day) FILTER(WHERE current_period AND buying) END AS signal,
        CASE WHEN max(sent_at) FILTER(WHERE done) > max(sent_at) FILTER(WHERE current_period AND promise)
          THEN max(day) FILTER(WHERE done) END AS completion,
        max(day) FILTER(WHERE current_period AND promise) AS promised,
        bool_or(current_period AND incoming AND content ~* '(urgent|asap|紧急|緊急|尽快|盡快)' AND content !~* '(不急|唔急|不紧急|不緊急|not urgent|no rush)') AS urgent
      FROM events GROUP BY id
    ), eligible AS (
      SELECT *, (CASE WHEN signal IS NOT NULL THEN 4 ELSE 0 END + CASE WHEN waiting THEN 2 ELSE 0 END +
        CASE WHEN urgent THEN 2 ELSE 0 END + CASE WHEN promised IS NOT NULL AND completion IS NULL THEN 1 ELSE 0 END +
        CASE WHEN received>0 AND received<n THEN 1 ELSE 0 END) AS score
      FROM stats WHERE CASE $5 WHEN 'risk' THEN prev>0 AND n<prev
        WHEN 'opportunity' THEN signal IS NOT NULL WHEN 'promises' THEN promised IS NOT NULL ELSE n>0 END
    ), ranked AS (
      SELECT *,dense_rank() OVER(ORDER BY
        CASE $5 WHEN 'importance' THEN score WHEN 'opportunity' THEN score WHEN 'risk' THEN prev-n
          WHEN 'promises' THEN promised-$2::date ELSE n END DESC) AS rank
      FROM eligible
    ), shortlist AS (
      SELECT * FROM ranked ORDER BY rank,days DESC,n DESC,id LIMIT CASE WHEN $5 IN ('importance','opportunity') THEN 8 ELSE 3 END
    )
    SELECT (SELECT ok FROM allowed) AS authorized,
      (SELECT count(*) FROM ranked WHERE rank=1)::int AS ties,
      count(*) FILTER(WHERE n>0)::int AS customers,count(*) FILTER(WHERE prev>0)::int AS previous_customers,
      coalesce(sum(n),0)::int AS messages,coalesce(sum(prev),0)::int AS previous_messages,
      (SELECT to_char(max(sent_at) AT TIME ZONE 'Asia/Hong_Kong','YYYY-MM-DD') FROM base) AS latest,
      (SELECT json_agg(details ORDER BY rank,days DESC,n DESC,id) FROM (
        SELECT s.*,
          (SELECT count(*) FROM base b WHERE b.id=s.id AND b.day<$2::date) AS history,
          (SELECT left(content,200) FROM events e WHERE e.id=s.id AND e.promise AND e.day=s.promised ORDER BY sent_at DESC,message_id DESC LIMIT 1) AS commitment,
          (SELECT left(content,200) FROM events e WHERE e.id=s.id AND e.buying AND e.day=s.signal ORDER BY sent_at DESC,message_id DESC LIMIT 1) AS intent
        FROM shortlist s) details) AS items FROM stats`,params);
  if(!row.authorized) throw new Error("Customer access changed");
  const items:Stats[]=row.items??[];
  const reason=await prioritize(scope,items,metric);
  items.splice(3);
  const local=(en:string,zh:string,hk:string)=>say(lang,en,zh,hk);
  const range=(p:Period)=>p.start+" – "+p.end;
  const lines=["WhatsApp · "+range(period)+" HKT"];
  const facts={metric,period,reason,...(metric==="trend" && {previous,contacts:row.customers,messages:row.messages,previousContacts:row.previous_customers,
    previousMessages:row.previous_messages}),...(!reason && row.ties>1 && metric!=="trend" && {tiedLeaders:row.ties}),top:items.map(({n,received,days,prev,waiting,signal,promised,urgent,history})=>
      ({n,received,days,prev,waiting,signal,promised,urgent,history}))};
  if(metric==="trend"){
    for(const [p,n,m] of [[period,row.customers,row.messages],[previous,row.previous_customers,row.previous_messages]] as const)
      lines.push(range(p)+" · "+n+local(" contacts, "," 位客户，"," 位客戶，")+m+local(" messages"," 条消息"," 條訊息"));
    lines.push(local("Compare coverage and period lengths before inferring growth.","请留意两段时间的长度和同步覆盖范围，消息量不代表营收。","請留意兩段時間的長度和同步覆蓋範圍，訊息量不代表營收。"));
  } else if(!items.length) lines.push(local("I found no matching evidence in synced chats.","在已同步的对话中没有找到相应证据。","在已同步的對話中沒有找到相應證據。"));
  else {
    const label={
      volume:local("Most messages exchanged by the team","团队收发消息最多的客户","團隊收發訊息最多的客戶"),
      importance:local("Suggested follow-up priority, not confirmed deal value","建议优先跟进，实际成交价值待核实","建議優先跟進，實際成交價值待核實"),
      opportunity:local("Buying signals to verify, not confirmed sales","有购买意向线索，需核实最新决定","有購買意向線索，需核實最新決定"),
      promises:local("Possible team commitments, completion unverified","团队可能作出的承诺，履行情况待核实","團隊可能作出的承諾，履行情況待核實"),
      risk:local("Lower message volume compared with ","消息量下降，需确认原因。对比期为","訊息量下降，需確認原因。對比期為")+range(previous)
    }[metric];
    lines.push(label);
    if(!reason && row.ties>1) lines.push(local("Tied for first","并列第一","並列第一")+" · "+row.ties);
    for(const item of items) {
      const name=safe(item.name??"").slice(0,55)+" …"+item.id.slice(-4);
      lines.push("• "+name+" · "+(metric==="risk"?item.prev+" → ":"")+item.n+local(" messages"," 条消息"," 條訊息")+
        " · "+item.days+local(" active days"," 天有互动"," 天有互動")+" · "+local("last ","最近 ","最近 ")+item.last);
      if(metric==="volume" || metric==="risk") continue;
      const flags=[item.waiting && local("No later team reply seen","未见后续团队回复","未見後續團隊回覆"),
        item.urgent && local("Urgency mentioned","提到紧急需求","提到緊急需求"),
        item.received>0 && item.received<item.n && local("Two-way chat","双向沟通","雙向溝通")].filter(Boolean);
      if(flags.length) lines.push(flags.join(" · "));
      if(item.intent && metric!=="promises") lines.push(item.signal+" "+local("Customer","客户","客戶")+" · "+safe(item.intent).slice(0,90));
      if(item.completion) lines.push(item.completion+" · "+local("Later completion wording found. Verify it refers to this promise.","后续有完成相关表述，需核对是否对应这项承诺。","後續有完成相關表述，需核對是否對應這項承諾。"));
      if(item.commitment) lines.push(item.promised+" "+local("Team","团队","團隊")+" · "+safe(item.commitment).slice(0,90));
    }
  }
  if(!row.latest || row.latest<period.end) lines.push(local("Latest available message","最新已同步消息","最新已同步訊息")+" · "+(row.latest??"—"));
  return {text:lines.join("\n"),activity:{...activity,total:row.customers},facts,names:items.map(item=>safe(item.name??"").slice(0,55)+" …"+item.id.slice(-4))};
}
