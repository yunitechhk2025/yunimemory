import { pool } from "../db.ts";
import { config } from "../config.ts";
import { addDays,hongKongNow } from "../hk-time.ts";
import { languages } from "../language.ts";
import { sendText } from "../integrations/whatsapp.ts";
import { redactSensitive } from "../sensitive.ts";
import { type ReportAccess } from "../customer/access.ts";
import { dates,filters,member,reports } from "./model.ts";
import { groupEvidence,allowed } from "./evidence.ts";
import { renderEvidence } from "./orchestrator.ts";
import { numberADigits,numberASession } from "../number-a.ts";

let busy=false;
let next=0;
export function tickReports() {
  if(busy || Date.now()<next || !config.linked) return;
  busy=true;
  next=Date.now()+60000;
  void runReports().catch(()=>console.error("Scheduled report check failed")).finally(()=>{busy=false});
}

export async function runReports(now=new Date(),send=sendText) {
  const channel=config.channels.agent;
  if(!channel?.accessToken || !config.linked || config.archiveId!==numberASession) return;
  const hk=hongKongNow(now);
  const day=["Sun","Mon","Tue","Wed","Thu","Fri","Sat"].indexOf(hk.weekday);
  const {rows}=await pool.query(`WITH watermark AS (
      SELECT max(m.id) AS last FROM linked_messages m JOIN linked_chats c ON c.session_id=m.session_id AND c.jid=m.chat_jid
      JOIN linked_sessions s ON s.id=c.session_id WHERE s.id=$1 AND s.phone=$2 AND NOT c.is_group
      AND c.jid=c.phone_digits||'@s.whatsapp.net' AND NOT m.from_me AND m.sent_at<=now()
    ) SELECT j.*,j.owner_since::text AS epoch,w.last FROM yuni_reports j CROSS JOIN watermark w
      JOIN boss_numbers b ON b.wa_id=j.owner AND b.created_at=j.owner_since AND j.grant_id=b.archive_grant
      WHERE j.enabled AND (j.weekday IS NULL OR j.weekday=$3)
       AND ((NOT j.event AND j.minute<=$4 AND j.minute>$4-15 AND
        (j.created_at AT TIME ZONE 'Asia/Hong_Kong')<=$5::date+j.minute*interval '1 minute')
        OR (j.event AND w.last IS NOT NULL AND w.last>coalesce(j.last_observed,0)))`,
       [numberASession,numberADigits,day,hk.minutes,hk.date]);
  for(const job of rows) {
    if(!member(job.report,reports)||!member(job.language,languages)||!member(job.audience,filters)) continue;
    const scope:ReportAccess={job:job.id,owner:job.owner,epoch:job.epoch,grant:job.grant_id,phone:numberASession};
    const authorize=allowed(scope);
    const slot=job.event?"event-"+job.last:hk.date;
    if(job.event && job.last_observed===null) {
      await pool.query("UPDATE yuni_reports SET last_observed=$2 WHERE id=$1 AND last_observed IS NULL",[job.id,job.last]);
      continue;
    }
    const claim=await pool.query(`INSERT INTO yuni_report_runs(report_id,slot,state)
      SELECT id,$2,'claimed' FROM yuni_reports WHERE id=$1 AND enabled ON CONFLICT DO NOTHING RETURNING slot`,[job.id,slot]);
    if(!claim.rowCount) continue;
    const finish=async(state:string)=>pool.query("UPDATE yuni_report_runs SET state=$3 WHERE report_id=$1 AND slot=$2",[job.id,slot,state]);
    let attempted=false;
    try{
      if(job.event) await pool.query("UPDATE yuni_reports SET last_observed=$2 WHERE id=$1 AND last_observed<$2",[job.id,job.last]);
      if(!await authorize()){await finish("skipped");continue}
      const report=job.report;
      const period=dates(job.period_selector,hk.date);
      if(period===false){await finish("skipped");continue}
      const e=await groupEvidence(scope,{kind:"activity",report,filter:job.audience,language:job.language,
        count:report==="count",chinese:job.language!=="english",period,afterMessage:job.event?String(job.last_observed):undefined},"Review the requested customer report and recommend next steps.");
      if(job.event && (!e.scope || !("kind" in e.scope) || !e.scope.waiting)){await finish("skipped");continue}
      const text=redactSensitive(await renderEvidence("Scheduled review of "+report,job.language,e,authorize));
      if(!await authorize()){await finish("skipped");continue}
      attempted=true;
      const sent=await send(channel,job.owner,text);
      if(!sent.waMessageId) throw Error("Unknown delivery");
      await pool.query(`INSERT INTO messages(wa_message_id,conversation_id,direction,type,text_body,sent_at,raw,sender_type,source)
        VALUES($1,$2,'outbound','text','[Number A private lookup]',now(),'{}','agent','archive-api')
        ON CONFLICT DO NOTHING`,[sent.waMessageId,job.conversation_id]);
      await finish("sent");
    }catch{await finish(attempted?"unknown":"failed")}
  }
}
