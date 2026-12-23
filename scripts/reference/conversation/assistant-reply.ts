import {pool} from "../../../src/db.ts";
import {config} from "../../../src/config.ts";
import {say,type Language} from "../language.ts";
import {compose,phrase} from "./compose.ts";
import {explainAssistant,recurringDelivery,scheduleNote,type AssistantIntent} from "./assistant-intent.ts";

export async function assistantReply(runId:string,waId:string,intent:AssistantIntent,lang:Language) {
  const params=[runId,waId,config.channels.agent?.phoneNumberId];
  const owner=`FROM agent_runs r JOIN messages m ON m.id=r.trigger_message_id AND m.conversation_id=r.conversation_id
    JOIN conversations cv ON cv.id=r.conversation_id JOIN contacts c ON c.id=cv.contact_id JOIN boss_numbers b ON b.wa_id=c.wa_id
    WHERE r.id=$1 AND r.status='running' AND m.direction='inbound' AND m.source='webhook' AND m.type IN ('audio','text')
      AND m.created_at>=b.created_at AND c.wa_id=$2 AND cv.channel='agent' AND cv.business_phone_number_id=$3`;
  const {rows:[access]}=await pool.query(`SELECT b.created_at::text AS since,b.archive_grant IS NOT NULL AS granted,
    ARRAY(SELECT rule FROM boss_rules WHERE boss_wa_id=b.wa_id AND $4='rules' ORDER BY id) AS rules ${owner}`,[...params,intent]);
  const granted=Boolean(access?.granted && config.archiveId && config.agent.humanHistoryLimit>0);
  const fallback=explainAssistant(intent,lang,granted);
  if(!access || intent==="uncertain") return {text:fallback};
  const rules:string[]=access.rules;
  const authorized=async()=>Boolean((await pool.query("SELECT 1 "+owner+" AND b.created_at=$4",[...params,access.since])).rowCount);
  if(intent!=="rules") {
    if(!granted && (intent==="access" || intent==="explain")) return {text:fallback};
    return {text:await phrase(intent,lang,authorized,fallback)};
  }
  const heading=await compose({topic:"personal rules list",total:rules.length},lang,authorized);
  const lines=[heading ?? say(lang,"Your saved preferences","你保存的长期规则","你儲存的長期規則")+" · "+rules.length];
  if(rules.some(recurringDelivery)) lines.push(scheduleNote(lang));
  for(const [i,rule] of rules.entries()) {
    if(lines.join("\n").length+rule.length>3910) {
      lines.push(say(lang,"More rules omitted due to message length.","其余规则超出消息长度，未显示。","其餘規則超出訊息長度，未顯示。"));
      break;
    }
    lines.push((i+1)+". "+rule);
  }
  return {text:lines.join("\n"),ownerSince:String(access.since)};
}
