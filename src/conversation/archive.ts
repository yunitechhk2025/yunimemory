import { customerWiki, wikiBrief } from "../sales-wiki.ts";
import { archiveRows } from "../number-a-archive.ts";
import { config } from "../config.ts";
import { pool } from "../db.ts";
import { redactSensitive } from "../sensitive.ts";

export const archiveHelp = "Number A · /wiki +852XXXXXXXX [keyword] · /archive +852XXXXXXXX [keyword] · 請輸入完整客戶電話連國碼，可加關鍵字。";
export type ArchiveResult = { runId: string; grant: string; phone: string; text: string };

export async function archiveCommand(runId: string, run: {
  conversationId: string; triggerMessageId: string; waId: string; afterId: string;
}): Promise<string | ArchiveResult | undefined> {
  const { rows: [batch] } = await pool.query(
    `SELECT count(*)::int AS size, max(content) AS command
     FROM ai_messages WHERE conversation_id=$1 AND direction='inbound'
       AND message_id>$2 AND message_id<=$3
     HAVING bool_or(content ~* '^[[:space:]]*/(archive|wiki)([[:space:]]|$)')`,
    [run.conversationId, run.afterId, run.triggerMessageId]);
  if (!batch) return;
  const phone = config.archiveId;
  const denied = "Number A search is unavailable for this account. 此帳號未獲授權或查閱功能未啟用。";
  if (!phone || !(config.agent.humanHistoryLimit > 0)) return denied;
  const match = batch.size === 1 && /^\/(archive|wiki)[ \t]+\+?([1-9][0-9]{5,14})(?:[ \t]+([^\r\n]{1,80}))?$/iu.exec(batch.command.trim());
  const { rows: [access] } = await pool.query(
    `SELECT b.archive_grant FROM boss_numbers b JOIN contacts c ON c.wa_id=b.wa_id
     JOIN conversations cv ON cv.contact_id=c.id JOIN messages m ON m.conversation_id=cv.id
     JOIN agent_runs r ON r.conversation_id=cv.id AND r.trigger_message_id=m.id
     WHERE b.wa_id=$1 AND b.archive_grant IS NOT NULL AND cv.channel='agent'
       AND cv.business_phone_number_id=$2 AND cv.id=$3 AND m.id=$4 AND m.direction='inbound'
       AND m.type IN ('text','audio') AND r.id=$5 AND r.status='running'`,
    [run.waId, config.channels.agent?.phoneNumberId, run.conversationId, run.triggerMessageId, runId]);
  if (!access) return denied;
  if (!match) return archiveHelp;
  const [, command, target, keyword = ""] = match;
  if (command.toLowerCase() === "wiki") {
    const page = await customerWiki({kind:"boss",run:runId,sender:run.waId,grant:access.archive_grant,target,search:keyword});
    const brief = wikiBrief(page.items,2800,3650);
    const text = `Number A · Customer wiki · …${target.slice(-4)} · HKT\n` +
      (page.suggestion ? "Suggested follow-up · "+page.suggestion+"\n" : "") + (brief || "No matching messages. 沒有符合的訊息。");
    return { runId, grant:access.archive_grant, phone, text };
  }
  const { rows } = await pool.query(
    `SELECT a.direction, a.content, to_char(a.sent_at AT TIME ZONE 'Asia/Hong_Kong','YYYY-MM-DD HH24:MI') AS time
     FROM (${archiveRows}) a
     WHERE a.source_id=$1 AND a.contact_wa_id=$2
       AND EXISTS (SELECT 1 FROM boss_numbers WHERE wa_id=$3 AND archive_grant=$4)
       AND a.content <> '' AND strpos(lower(a.content),lower($5))>0
     ORDER BY a.sent_at DESC,a.message_id DESC LIMIT $6`,
    [phone, target, run.waId, access.archive_grant, keyword, Math.min(8, config.agent.humanHistoryLimit)]);
  const lines = rows.reverse().map(row => {
    const body = redactSensitive(row.content).replace(/\s+/gu, " ").trim();
    return `${row.time} ${row.direction === "inbound" ? "客戶" : "店員"} · ${body.length > 380 ? body.slice(0, 379) + "…" : body}`;
  });
  const text = `Number A · …${target.slice(-4)} · HKT\n` + (lines.join("\n") || "No matching messages. 沒有符合的訊息。");
  return { runId, grant: access.archive_grant, phone, text };
}
