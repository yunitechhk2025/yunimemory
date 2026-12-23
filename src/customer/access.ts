import { config } from "../config.ts";
import { numberADigits,numberASession } from "../number-a.ts";

export const consoleReader = Symbol("authenticated admin");
export type ReportAccess = {job:string;owner:string;epoch:string;grant:string;phone:string};
export type CustomerAccess = { runId:string; sender:string; grant:string; phone:string } | typeof consoleReader;

export function permission(a:CustomerAccess|ReportAccess, params:unknown[]) {
  if (!(config.agent.humanHistoryLimit>0)) return "FALSE";
  if (a===consoleReader) {
    if (!config.linked || config.archiveId!==numberASession || !config.adminPassword) return "FALSE";
    return `EXISTS (SELECT 1 FROM linked_sessions WHERE id=$1 AND phone=$${params.push(numberADigits)})`;
  }
  if (a.phone!==config.archiveId) return "FALSE";
  if ("job" in a) return `EXISTS (
    SELECT 1 FROM yuni_reports j JOIN boss_numbers b ON b.wa_id=j.owner AND b.created_at=j.owner_since AND b.archive_grant=j.grant_id
    JOIN conversations cv ON cv.id=j.conversation_id JOIN contacts c ON c.id=cv.contact_id AND c.wa_id=j.owner
    WHERE cv.channel='agent' AND cv.business_phone_number_id=$${params.push(config.channels.agent?.phoneNumberId)}
    AND j.enabled AND j.id=$${params.push(a.job)} AND b.wa_id=$${params.push(a.owner)}
    AND b.created_at=$${params.push(a.epoch)} AND b.archive_grant=$${params.push(a.grant)}
    AND EXISTS (SELECT 1 FROM messages x WHERE x.conversation_id=cv.id AND x.direction='inbound'
      AND x.source='webhook' AND x.created_at>=b.created_at AND x.sent_at BETWEEN clock_timestamp()-interval '24 hours' AND clock_timestamp()))`;
  return `EXISTS (
    SELECT 1 FROM agent_runs r
    JOIN messages m ON m.id=r.trigger_message_id AND m.conversation_id=r.conversation_id
    JOIN conversations cv ON cv.id=m.conversation_id JOIN contacts k ON k.id=cv.contact_id
    JOIN boss_numbers b ON b.wa_id=k.wa_id
    WHERE r.id=$${params.push(a.runId)} AND r.status='running' AND cv.channel='agent'
      AND cv.business_phone_number_id=$${params.push(config.channels.agent?.phoneNumberId)}
      AND m.direction='inbound' AND m.type IN ('text','audio') AND m.source='webhook'
      AND b.wa_id=$${params.push(a.sender)} AND b.archive_grant=$${params.push(a.grant)}
  )`;
}
