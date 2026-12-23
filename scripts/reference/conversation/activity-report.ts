import {compose,authorizedRead} from "./compose.ts";
import {insightReport} from "./insights.ts";
import {pool} from "../../../src/db.ts";
import {config} from "../../../src/config.ts";
import {archiveRows} from "../../../src/number-a-archive.ts";
import {permission,type CustomerAccess} from "../../../src/customer/access.ts";
import {say,type Language} from "../language.ts";
import {redactSensitive} from "../../../src/sensitive.ts";
import {addDays} from "../../../src/hk-time.ts";
import type {Activity} from "./activity.ts";

export async function activityReport(scope:CustomerAccess,activity:Activity,override?:Language) {
  const lang=override ?? activity.language;
  const local=(en:string,cn:string,hk:string)=>say(lang,en,cn,hk);
  if(activity.ambiguous) return {activity,text:local(
    "Do you mean the two-way chats or the customers still awaiting a team reply?",
    "你指的是双向沟通的客户，还是未见团队回复的客户？",
    "你指的是雙向溝通的客戶，還是未見團隊回覆的客戶？")};
  if(activity.invalid) return {text:local("Please give a valid start and end date in YYYY-MM-DD format.",
    "请用 YYYY-MM-DD 提供有效的起止日期。","請用 YYYY-MM-DD 提供有效的起止日期。")};
  const authorize=authorizedRead(scope);
  if(activity.metric && activity.period) {
    const report=await insightReport(scope,activity,lang);
    const names=report.names;
    const lead=await compose({...report.facts,messagesForFirst:report.facts.top[0]?.n},lang,authorize,activity.metric==="trend"?[]:names);
    if(!await authorize()) throw new Error("Customer access changed");
    return {activity:report.activity,text:lead ? lead+"\n"+report.text : report.text};
  }
  const {filter,period,count,offset=0,priority=false}=activity;
  const size=Math.min(8,config.agent.humanHistoryLimit);
  const params:unknown[]=[config.archiveId,period?.start,period && addDays(period.end,1),filter,count?0:priority?1:size,offset,priority,[...activity.within??[],filter]];
  const {rows:[row]}=await pool.query(`
    WITH allowed AS (SELECT ${permission(scope,params)} AS ok),
    archive AS (
      SELECT contact_wa_id AS id, customer_name AS name, direction, sent_at,
        CASE WHEN $7 AND direction='inbound' AND content ~* '(urgent|asap|紧急|緊急|急需|尽快|盡快|今日内|今天内|今日內)'
          AND content !~* '(not urgent|no rush|不急|唔急|不用急|不紧急|不緊急)' THEN sent_at END AS urgency_signal,
        (sent_at >= coalesce($2::date::timestamp AT TIME ZONE 'Asia/Hong_Kong','-infinity') AND
         sent_at < coalesce($3::date::timestamp AT TIME ZONE 'Asia/Hong_Kong','infinity')) AS inside
      FROM (${archiveRows}) a WHERE source_id=$1 AND (SELECT ok FROM allowed)
        AND contact_wa_id ~ '^[1-9][0-9]{5,14}$' AND sent_at<=now()
    ), stats AS (
      SELECT id, max(name) AS name, max(urgency_signal) AS urgent_at, min(sent_at) AS first_at,
        max(sent_at) FILTER (WHERE inside) AS last_at,
        max(sent_at) FILTER (WHERE inside AND direction='inbound') AS received,
        max(sent_at) FILTER (WHERE inside AND direction='outbound') AS sent,
        max(sent_at) AS latest, max(sent_at) FILTER (WHERE direction='outbound') AS last_sent
      FROM archive GROUP BY id HAVING bool_or(inside)
    ), selected AS (
      SELECT *, received=latest AND (last_sent IS NULL OR last_sent<latest) AS waiting,
        CASE $4 WHEN 'inbound' THEN received WHEN 'outbound' THEN sent WHEN 'new' THEN first_at ELSE last_at END AS stamp
      FROM stats WHERE NOT EXISTS (
        SELECT 1 FROM unnest($8::text[]) AS criteria(f)
        WHERE (CASE f
        WHEN 'all' THEN true
        WHEN 'inbound' THEN received IS NOT NULL
        WHEN 'outbound' THEN sent IS NOT NULL
        WHEN 'both' THEN received IS NOT NULL AND sent IS NOT NULL
        WHEN 'waiting' THEN received=latest AND (last_sent IS NULL OR last_sent<latest)
        WHEN 'new' THEN $2::date IS NULL OR first_at >= $2::date::timestamp AT TIME ZONE 'Asia/Hong_Kong'
        ELSE false END) IS NOT TRUE
      )
    )
    SELECT (SELECT ok FROM allowed) AS authorized, count(*)::int AS total,
      (SELECT to_char(max(sent_at) AT TIME ZONE 'Asia/Hong_Kong','YYYY-MM-DD HH24:MI') FROM archive) AS latest_message,
      count(*) FILTER (WHERE received IS NOT NULL AND sent IS NOT NULL)::int AS both,
      count(*) FILTER (WHERE waiting)::int AS waiting,
      (SELECT json_agg(page) FROM (
        SELECT name, CASE WHEN $7 THEN id END AS phone, urgent_at=latest AS urgent,
          right(id,4) AS suffix,to_char(CASE WHEN $7 THEN received ELSE stamp END AT TIME ZONE 'Asia/Hong_Kong','YYYY-MM-DD HH24:MI') AS time
        FROM selected WHERE NOT $7 OR waiting
        ORDER BY CASE WHEN $7 THEN urgent_at=latest END DESC NULLS LAST,
          CASE WHEN $7 THEN received END ASC,stamp DESC,id LIMIT $5 OFFSET $6
      ) page) AS items FROM selected`,params);
  if(!row.authorized) throw new Error("Customer access changed");
  const range=period ? period.start+(period.end===period.start?"":" – "+period.end)+" HKT" :
    local("All synced chats","全部已同步对话","全部已同步對話");
  const label={
    all:local("Distinct customer contacts","有往来的客户","有往來的客戶"),
    inbound:local("Customers who messaged the team","发来消息的客户","發來訊息的客戶"),
    outbound:local("Customers the team messaged","团队发过消息的客户","團隊發過訊息的客戶"),
    waiting:local("Latest message from customer, no later team reply seen","最新消息来自客户，未见后续团队回复","最新訊息來自客戶，未見後續團隊回覆"),
    new:local("First seen in synced chats","首次出现在同步记录中的客户","首次出現在同步紀錄中的客戶"),
    both:local("Two-way conversations","双向沟通","雙向溝通")
  }[filter];
  const lines=[`WhatsApp · ${range}`,`${label} · ${row.total}`];
  if(activity.within?.length) lines.push(local("Filtered within the previous group.","仅限上一轮筛选的客户。","只限上一輪篩選的客戶。"));
  if(!count && row.total && filter==="all") {
    lines.push(local(`Two-way chats · ${row.both}\nLatest message from customer, no later team reply seen · ${row.waiting}`,
      `双向沟通 · ${row.both}\n最新消息来自客户，未见后续团队回复 · ${row.waiting}`,
      `雙向溝通 · ${row.both}\n最新訊息來自客戶，未見後續團隊回覆 · ${row.waiting}`));
  }
  if(priority && row.total) {
    lines.push(!row.waiting ? local("No unanswered customer message found in this group.","这组客户中没有查到尚未回复的消息。","這組客戶中沒有查到尚未回覆的訊息。")
      : row.items[0].urgent ? local("Review first · The latest unanswered message contains urgency wording. Confirm the deadline.",
        "建议优先查看。客户末条消息提到时间紧迫，未见团队回复，请先核实期限。","建議優先查看。客戶末條訊息提到時間緊迫，未見團隊回覆，請先核實期限。")
      : local("Review first · Earliest last message among customers still awaiting a reply. Deal value is unknown.",
        "建议优先查看。未见回复的客户中，这位客户的末条消息时间最早。成交价值尚不明确。","建議優先查看。未見回覆的客戶中，這位客戶的末條訊息時間最早。成交價值尚不明確。"));
  }
  for(const item of row.items ?? []) {
    const name=redactSensitive(item.name??"").replace(/\s+/gu," ").trim().slice(0,60);
    lines.push(`• ${item.time} · ${name} …${item.suffix}`);
  }
  if(!priority && !count && offset+size<row.total) lines.push(local("Say “more” for the next page.","回复「更多」查看下一页。","回覆「更多」查看下一頁。"));
  if(offset && !row.items) lines.push(local("No more matches.","没有更多结果。","沒有更多結果。"));
  if(!row.total) lines.push(local("No matching synced conversations found.","已同步的对话中未找到匹配记录。","已同步的對話中未找到符合紀錄。"));
  if(row.latest_message && (!period || row.latest_message.slice(0,10)<period.end)) {
    lines.push(local("Latest synced message","最新已同步消息","最新已同步訊息")+" · "+row.latest_message+" HKT");
  }
  if(!offset && !activity.ambiguous){
    const lead=await compose({filter,period,priority,total:row.total,waiting:row.waiting,both:row.both,
      within:activity.within,latest:row.latest_message,format:count?"count":"list"},lang,authorize);
    if(!await authorize()) throw new Error("Customer access changed");
    if(lead) {
      lines.unshift(lead);
    }
  }
  if(priority && row.items?.length) {
    const item=row.items[0];
    return {text:lines.join("\n"),customer:{phone:String(item.phone),label:redactSensitive(item.name??"").replace(/\s+/gu," ").trim().slice(0,60)}};
  }
  return {text:lines.join("\n"),activity:{...activity,pageSize:size,both:row.both,waiting:row.waiting,total:row.total}};
}
