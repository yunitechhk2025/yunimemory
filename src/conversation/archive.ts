import { numberADigits } from "../number-a.ts";
import { requirementsRequest } from "./requirements.ts";
import { customerWiki, requirementsBrief, wikiBrief } from "../sales-wiki.ts";
import { archiveRows } from "../number-a-archive.ts";
import { config } from "../config.ts";
import { pool } from "../db.ts";
import { redactSensitive } from "../sensitive.ts";

export const archiveHelp = "Number A · /wiki +852XXXXXXXX [keyword] · /archive +852XXXXXXXX [keyword] · 請輸入完整客戶電話連國碼，可加關鍵字。";
export type ArchiveResult = { runId: string; grant: string; phone: string; text: string };

const permissionZh = "呢個帳號未有 Number A 搜尋權限，未能查閱其他客戶嘅要求。請管理員喺 Settings → Staff & permissions 開啟 Number A search。";
const permissionEn = "This account lacks Number A search permission. Ask an admin to grant access in Settings → Staff & permissions.";

async function resolveCustomer(input: string, sender: string, grant: string) {
  const number = /^\+([1-9][0-9]{5,14})$/u.exec(input.replace(/[ -]/gu, ""));
  if (number) return number[1];
  if (!config.linked || !/\p{L}/u.test(input)) return;
  const { rows } = await pool.query(
    `SELECT c.phone_digits, c.jid=c.phone_digits||'@s.whatsapp.net' AS canonical
     FROM linked_chats c JOIN linked_sessions s ON s.id=c.session_id
     WHERE s.id=$1 AND s.phone=$2 AND NOT c.is_group AND lower(trim(c.saved_name))=lower($3)
       AND EXISTS (SELECT 1 FROM boss_numbers WHERE wa_id=$4 AND archive_grant=$5)
     LIMIT 2`, [config.archiveId, numberADigits, input, sender, grant]);
  if (rows.length === 1 && rows[0].canonical && /^[1-9][0-9]{5,14}$/u.test(rows[0].phone_digits)) {
    return rows[0].phone_digits as string;
  }
}

async function explainFailure(conversation: string, previous: string, chinese: boolean) {
  const {rows:[last]} = await pool.query(
    `SELECT r.error,r.output FROM agent_runs r
     WHERE r.conversation_id=$1 AND r.trigger_message_id=$2 AND r.delivery_state='sent'
       AND r.delivery_source='boss-api' AND r.finished_at > now()-interval '15 minutes'`,
    [conversation,previous]);
  if (last?.output === permissionZh || last?.output === permissionEn) {
    return chinese ? "你可以同我對話，但查其他客戶嘅 WhatsApp 紀錄要管理員另外授權。今次冇讀取客戶資料。"
      : "You can chat with me, but reading another customer’s records requires separate admin approval. No customer records were retrieved.";
  }
  if (last?.error?.startsWith("Tool read failed: ")) {
    return chinese ? "頭先查詢失敗，未能取得資料。呢一步只係查詢，冇修改資料。"
      : "The lookup failed. That step only reads information and made no changes.";
  }
  if (last?.error === "Tool execution stopped before completion" && last.output?.startsWith("I couldn't verify the last action.")) {
    return chinese ? "頭先工具出錯，未能確認結果。如果想查客戶要求，請再講一次客戶姓名，或者輸入 /wiki 加完整國際電話號碼。"
      : "A tool failed before I could confirm the result. For customer requirements, ask again by name or send /wiki with the full international number.";
  }
}

export async function archiveCommand(runId: string, run: {
  conversationId: string; triggerMessageId: string; waId: string; afterId: string;
}): Promise<string | ArchiveResult | undefined> {
  const { rows: [batch] } = await pool.query(
    `SELECT count(*)::int AS size, max(content) AS command,
       bool_or(content ~* '^[[:space:]]*/(archive|wiki)([[:space:]]|$)') AS explicit
     FROM ai_messages WHERE conversation_id=$1 AND direction='inbound'
       AND message_id>$2 AND message_id<=$3`,
    [run.conversationId, run.afterId, run.triggerMessageId]);
  const request = batch.size === 1 ? requirementsRequest(batch.command) : undefined;
  if (!batch.explicit && !request) {
    if (batch.size === 1 && /^(?:什麼意思|什么意思|咩意思|咩意思呀|what do you mean)[？?。!！.]*$/iu.test(batch.command?.trim())) {
      return explainFailure(run.conversationId,run.afterId,/\p{Script=Han}/u.test(batch.command));
    }
    return;
  }
  const phone = config.archiveId;
  const denied = "Number A search is unavailable for this account. 此帳號未獲授權或查閱功能未啟用。";
  if (!phone || !(config.agent.humanHistoryLimit > 0)) return denied;
  const match = batch.explicit && batch.size === 1 && /^\/(archive|wiki)[ \t]+\+?([1-9][0-9]{5,14})(?:[ \t]+([^\r\n]{1,80}))?$/iu.exec(batch.command.trim());
  const { rows: [access] } = await pool.query(
    `SELECT b.archive_grant,m.source FROM boss_numbers b JOIN contacts c ON c.wa_id=b.wa_id
     JOIN conversations cv ON cv.contact_id=c.id JOIN messages m ON m.conversation_id=cv.id
     JOIN agent_runs r ON r.conversation_id=cv.id AND r.trigger_message_id=m.id
     WHERE b.wa_id=$1 AND b.archive_grant IS NOT NULL AND cv.channel='agent'
       AND cv.business_phone_number_id=$2 AND cv.id=$3 AND m.id=$4 AND m.direction='inbound'
       AND m.type IN ('text','audio') AND r.id=$5 AND r.status='running'`,
    [run.waId, config.channels.agent?.phoneNumberId, run.conversationId, run.triggerMessageId, runId]);
  if (!access || (request && access.source !== "webhook")) return request ? (request.chinese ? permissionZh : permissionEn) : denied;
  if (request) {
    const target = await resolveCustomer(request.target,run.waId,access.archive_grant);
    if (!target) return request.chinese
      ? "未能用已儲存嘅姓名確認係邊位客戶。請輸入 /wiki 加完整國際電話號碼，例如 /wiki +852XXXXXXXX。"
      : "I couldn’t identify one customer by saved name. Send /wiki followed by the full international phone number.";
    const page = await customerWiki({kind:"boss",run:runId,sender:run.waId,grant:access.archive_grant,
      target,search:"",requirements:true});
    const title = request.chinese ? "近期客戶要求摘錄" : "Recent customer request excerpts";
    const text = `Number A · …${target.slice(-4)} · ${title} · HKT\n` + requirementsBrief(page.items,request.chinese);
    return {runId,grant:access.archive_grant,phone,text};
  }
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
