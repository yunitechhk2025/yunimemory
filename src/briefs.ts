import {conversationLanguage} from "./conversation/reply-language.ts";
import {say,type Language} from "./language.ts";
import { redactSensitive } from "./sensitive.ts";
// Morning brief at 08:30 and an optional Friday 18:00 wrap, Asia/Hong_Kong.
// One row per boss per Hong Kong date, so a restart later that day does not send again.
// Outside the 24-hour WhatsApp window the row records a skip. No paid templates.
import { buildFridayText, buildMorningText, type MailLine, type ScheduleEvent } from "./brief-text.ts";
import { config } from "./config.ts";
import { pool } from "./db.ts";
import { eventsOnHongKongDate, unreadMailForBrief } from "./google.ts";
import {
  FRIDAY_BRIEF_MINUTES,
  hkDateLabel,
  hongKongNow,
  MORNING_BRIEF_MINUTES,
  nextMonday,
  type HkNow,
} from "./hk-time.ts";
import { completeChat } from "./llm.ts";
import { plainWhatsApp } from "./plain-whatsapp.ts";
import { listOpenTodos } from "./todos.ts";
import { sendText } from "./integrations/whatsapp.ts";

const WINDOW_MS = 24 * 60 * 60 * 1000;
const TEXT_LIMIT = 4096;
const TODOS_IN_BRIEF = 15;

type BriefKind = "morning" | "friday";

let backoffUntil = 0;

const PHRASE_SYSTEM =
  "將下面呢份資料改寫成一條短嘅廣東話 WhatsApp 訊息，畀老闆睇。" +
  "只可以根據資料寫，唔好加新事實，唔好寫任何電郵地址，唔好話已經發咗電郵或者會發電郵。" +
  "如果資料有時間撞車或者跨區車程，必須寫清楚。用分段，保持簡短。" +
  "用普通句子。唔好用標題、粗體、星號列表或者井號，訊息裡唔好出現 * 或 #。";

export async function briefSettings(): Promise<{ morning: boolean; friday: boolean }> {
  const { rows } = await pool.query(
    "SELECT morning_enabled, friday_enabled FROM brief_settings WHERE id = 1",
  );
  return {
    morning: rows[0]?.morning_enabled ?? true,
    friday: rows[0]?.friday_enabled ?? false,
  };
}

export async function saveBriefSettings(input: { morning: boolean; friday: boolean }): Promise<void> {
  await pool.query(
    `INSERT INTO brief_settings (id, morning_enabled, friday_enabled)
     VALUES (1, $1, $2)
     ON CONFLICT (id) DO UPDATE
       SET morning_enabled = EXCLUDED.morning_enabled,
           friday_enabled = EXCLUDED.friday_enabled,
           updated_at = now()`,
    [input.morning, input.friday],
  );
}

/** Called from the existing worker loop. Does nothing before 08:30 Hong Kong time. */
export async function sendDueBriefs(now = new Date()): Promise<void> {
  if (Date.now() < backoffUntil) return;
  const hk = hongKongNow(now);
  const kinds: BriefKind[] = [];
  if (hk.minutes >= MORNING_BRIEF_MINUTES) kinds.push("morning");
  if (hk.weekday === "Fri" && hk.minutes >= FRIDAY_BRIEF_MINUTES) kinds.push("friday");
  if (kinds.length === 0) return;

  const settings = await briefSettings();
  const due = kinds.filter((kind) => (kind === "morning" ? settings.morning : settings.friday));
  if (due.length === 0) return;

  try {
    for (const kind of due) await deliver(kind, hk);
  } catch (err) {
    backoffUntil = Date.now() + 60_000;
    const message = err instanceof Error ? err.message : String(err);
    console.error("brief failed:", message.slice(0, 300));
  }
}

async function deliver(kind: BriefKind, hk: HkNow): Promise<void> {
  const channel = config.channels.agent;
  if (!channel?.phoneNumberId || !channel.accessToken) return;
  const { rows } = await pool.query(
    `SELECT wa_id FROM boss_numbers b
     WHERE NOT EXISTS (
       SELECT 1 FROM brief_deliveries d
       WHERE d.kind = $1 AND d.wa_id = b.wa_id AND d.hk_date = $2::date
     )
     ORDER BY wa_id`,
    [kind, hk.date],
  );
  if (rows.length === 0) return;

  const facts=kind==="morning" ? await morningFacts(hk.date) : await fridayFacts(hk.date);
  const rendered=new Map<Language,string>();
  let sent = 0;
  let skipped = 0;
  for (const row of rows) {
    const waId=String(row.wa_id);
    const window=await serviceWindow(waId,channel.phoneNumberId);
    const lang=window.ok ? await conversationLanguage(waId,window.conversationId,true) ?? "cantonese" : "cantonese";
    if(window.ok && !rendered.has(lang)) {
      const text=lang==="cantonese" ? await phrase(facts(lang)) : stripEmails(facts(lang));
      rendered.set(lang,plainWhatsApp(text).slice(0,TEXT_LIMIT));
    }
    const outcome = await deliverOne(channel, kind, hk.date, waId, rendered.get(lang) ?? "",window.ok ? window.conversationId : undefined);
    if (outcome === "sent") sent += 1;
    else if (outcome === "skipped") skipped += 1;
  }
  if (sent || skipped) console.log(`brief ${kind} ${hk.date}: sent ${sent}, skipped ${skipped}`);
}

async function deliverOne(
  channel: NonNullable<typeof config.channels.agent>,
  kind: BriefKind,
  hkDate: string,
  waId: string,
  text: string,
  expectedConversation?:string,
): Promise<"sent" | "skipped" | "retry"> {
  const window = await serviceWindow(waId, channel.phoneNumberId);
  if(window.ok && (window.conversationId!==expectedConversation || !text)) return "retry";
  const status = window.ok ? "sent" : "skipped";
  const claim = await pool.query(
    `INSERT INTO brief_deliveries (kind, wa_id, hk_date, status, reason)
     SELECT $1, $2, $3::date, $4, $5 WHERE EXISTS (SELECT 1 FROM boss_numbers WHERE wa_id=$2)
     ON CONFLICT DO NOTHING
     RETURNING wa_id`,
    [kind, waId, hkDate, status, window.ok ? null : window.reason],
  );
  if ((claim.rowCount ?? 0) === 0) return "retry";
  if (!window.ok) return "skipped";
  try {
    const screenedText = redactSensitive(text);
    const sent = await sendText(channel, waId, screenedText);
    try {
      await pool.query(
        `INSERT INTO messages
           (wa_message_id, conversation_id, direction, type, text_body, sent_at, raw, sender_type, source)
         VALUES ($1, $2, 'outbound', 'text', $3, now(), $4, 'agent', 'boss-api')
         ON CONFLICT (wa_message_id) DO NOTHING`,
        [sent.waMessageId, window.conversationId, screenedText, JSON.stringify(sent.request)],
      );
      await pool.query(`UPDATE conversations SET last_message_at = now() WHERE id = $1`, [window.conversationId]);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`brief ${kind} was sent but not stored:`, message.slice(0, 300));
    }
    return "sent";
  } catch (err) {
    await pool.query(
      `DELETE FROM brief_deliveries WHERE kind = $1 AND wa_id = $2 AND hk_date = $3::date`,
      [kind, waId, hkDate],
    );
    backoffUntil = Date.now() + 60_000;
    const message = err instanceof Error ? err.message : String(err);
    console.error(`brief ${kind} send failed:`, message.slice(0, 300));
    return "retry";
  }
}

async function serviceWindow(
  waId: string,
  phoneNumberId: string,
): Promise<{ ok: true; conversationId: string } | { ok: false; reason: string }> {
  const { rows } = await pool.query(
    `SELECT cv.id AS conversation_id, max(m.sent_at) AS last_inbound
     FROM conversations cv
     JOIN contacts c ON c.id = cv.contact_id JOIN boss_numbers b ON b.wa_id=c.wa_id
     LEFT JOIN messages m ON m.conversation_id = cv.id AND m.direction = 'inbound'
     WHERE c.wa_id = $1 AND cv.channel = 'agent' AND cv.business_phone_number_id = $2
     GROUP BY cv.id`,
    [waId, phoneNumberId],
  );
  const row = rows[0];
  if (!row?.last_inbound) return { ok: false, reason: "No inbound message on the agent number" };
  const last = row.last_inbound instanceof Date ? row.last_inbound : new Date(row.last_inbound);
  if (Date.now() - last.getTime() > WINDOW_MS) {
    return { ok: false, reason: "Outside the 24-hour customer service window" };
  }
  return { ok: true, conversationId: String(row.conversation_id) };
}

function briefProblem(problem:string,lang:Language) {
  if(problem==="未讀郵件只列出其中一部分") return say(lang,"Only some unread mail is shown.","仅列出部分未读邮件。",problem);
  if(problem==="未讀郵件暫時讀唔到") return say(lang,"Unread mail unavailable.","无法读取未读邮件。","無法讀取未讀郵件。",problem);
  return say(lang,"Calendar unavailable.","无法读取日历。","無法讀取日曆。",problem);
}

async function morningFacts(hkDate: string) {
  const problems: string[] = [];
  const events = await loadEvents(hkDate, "日曆暫時讀唔到", problems);
  const mail = await loadMail(problems);
  const todos = await listOpenTodos(TODOS_IN_BRIEF);
  return (lang:Language)=>buildMorningText({
    dateLabel: lang==="english" ? hkDate : hkDateLabel(hkDate),
    events,
    mail: mail.items,
    todos: todos.items,
    todoTotal: todos.total,
    problems: [...problems, ...(mail.more ? ["未讀郵件只列出其中一部分"] : [])].map(p=>briefProblem(p,lang)),
  },lang);
}

async function fridayFacts(hkDate: string) {
  const problems: string[] = [];
  const monday = nextMonday(hkDate);
  const events = await loadEvents(monday, "星期一嘅日曆暫時讀唔到", problems);
  const todos = await listOpenTodos(TODOS_IN_BRIEF);
  return (lang:Language)=>buildFridayText({
    dateLabel: lang==="english" ? hkDate : hkDateLabel(hkDate),
    mondayLabel: lang==="english" ? monday : hkDateLabel(monday),
    mondayEvents: events,
    todos: todos.items,
    todoTotal: todos.total,
    problems:problems.map(p=>briefProblem(p,lang)),
  },lang);
}

async function loadEvents(isoDate: string, problem: string, problems: string[]): Promise<ScheduleEvent[]> {
  try {
    return await eventsOnHongKongDate(isoDate);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("brief calendar failed:", message.slice(0, 300));
    problems.push(problem);
    return [];
  }
}

async function loadMail(problems: string[]): Promise<{ items: MailLine[]; more: boolean }> {
  try {
    return await unreadMailForBrief();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("brief mail failed:", message.slice(0, 300));
    problems.push("未讀郵件暫時讀唔到");
    return { items: [], more: false };
  }
}

function usablePhrase(facts: string, text: string): boolean {
  if (text.length < 8) return false;
  if (!/\p{Script=Han}/u.test(text)) return false;
  if (facts.includes("時間重疊") && !/重疊|撞車|撞/.test(text)) return false;
  if (facts.includes("預留行車時間") && !/車|跨區|路程/.test(text)) return false;
  if (/已(經)?(發送|发送|寄出)|email has been sent/i.test(text)) return false;
  return true;
}

async function phrase(facts: string): Promise<string> {
  const safe = stripEmails(facts);
  try {
    const result = await completeChat([
      { role: "system", content: PHRASE_SYSTEM },
      { role: "user", content: safe },
    ]);
    const text = stripEmails(result.text.trim());
    if (usablePhrase(safe, text)) return text;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("brief phrasing failed:", message.slice(0, 200));
  }
  return safe;
}

function stripEmails(text: string): string {
  return text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "…");
}
