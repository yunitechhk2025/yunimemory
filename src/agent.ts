// Answers users on the agent WhatsApp number with an LLM.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { config, type ChannelConfig } from "./config.ts";
import { estimateTextTokens } from "./context-budget.ts";
import { buildConversationPrompt, type HistoryRow } from "./conversation-history.ts";
import { pool } from "./db.ts";
import { demoCommand } from "./demo-cases.ts";
import { bossRuleContext, bossRuleTools, explicitBossRule, listBossRules, loadBossRuleTurn, saveBossRule, type RuleTurn } from "./boss-rules.ts";
import { BOSS_EXTRA_INSTRUCTIONS, CLARIFY_INSTRUCTIONS, LINKED_CHAT_INSTRUCTIONS, bossTimeLine, bossToolSet } from "./boss-tools.ts";
import { googleConnected } from "./google.ts";
import { completeChat, type ChatMessage, type ImagePart, type Tools } from "./llm.ts";
import { plainWhatsApp } from "./plain-whatsapp.ts";
import { redactSensitive } from "./sensitive.ts";
import { transcriptionEnabled } from "./transcribe.ts";
import { markReadWithTyping, sendReaction, sendText } from "./whatsapp.ts";

const ACK_EMOJI = "👌";
const WHATSAPP_TEXT_LIMIT = 4096;
const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const IMAGE_UNAVAILABLE = "[用户发送了一张图片，暂时无法读取图片内容]";
// WhatsApp drops the typing indicator after about 25 seconds.
const TYPING_REFRESH_MS = 20_000;
// Older than this, send again before a long wait instead of hoping the interval lands in time.
const TYPING_STALE_MS = 10_000;

const TYPE_LABELS: Record<string, string> = {
  audio: "一段语音",
  image: "一张图片",
  video: "一段视频",
  document: "一个文件",
  sticker: "一个贴纸",
  location: "一个位置",
};

/** True while a picture or voice note in this batch is still being prepared. */
async function mediaStillProcessing(run: {
  conversationId: string;
  afterId: string;
  triggerMessageId: string;
  transcribing: boolean;
}): Promise<boolean> {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM messages m JOIN media md ON md.message_id = m.id
     WHERE m.conversation_id = $1 AND m.direction = 'inbound' AND m.id > $2 AND m.id <= $3
       AND md.kind IN ('audio', 'image', 'document')
       AND (md.status = 'pending'
            OR (md.kind = 'audio' AND md.status = 'stored' AND $4 AND md.transcribe_attempts < $5
                AND NOT EXISTS (SELECT 1 FROM transcripts t WHERE t.media_id = md.id)))
     LIMIT 1`,
    [run.conversationId, run.afterId, run.triggerMessageId, run.transcribing, config.transcribe.maxAttempts],
  );
  return (rowCount ?? 0) > 0;
}

function imageMime(row: HistoryRow): string {
  return row.mime_type?.split(";")[0].trim().toLowerCase() ?? "";
}

function canUseImage(row: HistoryRow): boolean {
  const size = Number(row.size_bytes);
  return Boolean(row.storage_path && IMAGE_MIME_TYPES.has(imageMime(row)) && size > 0 && size <= MAX_IMAGE_BYTES);
}

async function readPromptImage(row: HistoryRow): Promise<ImagePart | null> {
  if (!row.storage_path) return null;
  try {
    const data = await readFile(path.join(config.mediaDir, row.storage_path));
    if (data.length !== Number(row.size_bytes)) return null;
    return { type: "image_url", image_url: { url: `data:${imageMime(row)};base64,${data.toString("base64")}` } };
  } catch (err) {
    console.error(`Could not read image for message ${row.message_id}:`, err instanceof Error ? err.name : String(err));
    return null;
  }
}

function formatHistoryText(row: HistoryRow, text: string, useImage: boolean): string {
  if (row.direction === "inbound" && row.type === "image") {
    if (useImage) return text;
    return row.content ? `${text}\n${IMAGE_UNAVAILABLE}` : IMAGE_UNAVAILABLE;
  }
  return row.content != null ? text : `[用户发送了${TYPE_LABELS[row.type] ?? "一条消息"}，暂时无法读取内容]`;
}

async function renderHistory(row: HistoryRow, text: string, useImage: boolean): Promise<ChatMessage> {
  const role = row.direction === "inbound" ? "user" : "assistant";
  if (!useImage) return { role, content: text };
  const image = await readPromptImage(row);
  return image ? { role, content: [{ type: "text", text }, image] }
    : { role, content: formatHistoryText(row, text, false) };
}

function textPrompt(prompt: ChatMessage[], pictureMarker: string): ChatMessage[] {
  return prompt.map((message) => {
    if (!Array.isArray(message.content)) return message;
    return {
      ...message,
      content: message.content.map((part) => part.type === "text" ? part.text : pictureMarker).join("\n"),
    };
  });
}

/** The same customer's recent chat with staff on the human number, as background for the agent. */
async function humanChannelContext(conversationId: string, upToMessageId: string): Promise<string | null> {
  if (config.agent.humanHistoryLimit <= 0) return null;
  const { rows } = await pool.query(
    `SELECT a.direction, a.type, a.content,
            to_char(a.sent_at AT TIME ZONE 'Asia/Hong_Kong', 'YYYY-MM-DD HH24:MI') AS time
     FROM ai_messages a
     JOIN conversations cv ON cv.id = a.conversation_id
     WHERE a.channel = 'human'
       AND cv.contact_id = (SELECT contact_id FROM conversations WHERE id = $1)
       AND a.sent_at <= (SELECT sent_at FROM messages WHERE id = $2)
     ORDER BY a.sent_at DESC, a.message_id DESC LIMIT $3`,
    [conversationId, upToMessageId, config.agent.humanHistoryLimit],
  );
  if (rows.length === 0) return null;
  let remaining = Math.min(2500, Math.floor(config.agent.contextWindowTokens * 0.08));
  const lines: string[] = [];
  for (const row of rows) {
    const speaker = row.direction === "inbound" ? "客户" : "店员";
    const line = redactSensitive(`[${row.time}] ${speaker}：${row.content ?? `[${TYPE_LABELS[row.type] ?? "一条消息"}，无法读取内容]`}`);
    remaining -= estimateTextTokens(line) + 1;
    if (remaining < 0) break;
    lines.push(line);
  }
  if (!lines.length) return null;
  return (
    "以下是这位客户之前在本店人工客服号码上与店员的聊天记录（香港时间），仅作为背景参考，不要逐字复述。" +
    "回答时请与这些记录保持一致，不要重复询问客户已经提供过的信息；" +
    "店员在记录中已经答应客户的事情（如价格、预约、优惠），相关时应予以承认和跟进。" +
    "不要自称店员，也不要承诺记录中店员没有确认过的事情。\n\n" +
    lines.reverse().join("\n")
  );
}

const BOSS_INSTRUCTIONS =
  "你现在是在和老板本人对话，不是客户。用老板使用的语言回答（老板讲廣東話就用廣東話）。" +
  "只有问题确实需要时才调用工具，不要乱搜。工具出错时如实告诉老板。" +
  "如果错误说权限还没授权或 API 没启用，告诉老板去 /admin 的「Boss & Google」再按一次 Connect Google，并勾选 Calendar 和 Gmail。\n" +
  "Google Drive：drive_recent_files 列出最近的文件，drive_search 搜索，drive_list_folder 列出文件夹（\"root\" 是我的雲端硬碟最上层），" +
  "drive_read_file 读取 Google Docs / Sheets / Slides / PDF / Word / Excel。读完要说明来自哪个文件。多个文件都可能时，先列出来问老板。\n" +
  "Google Calendar（香港时间）：calendar_list_events 查询日程，默认未来 7 天；calendar_create_event 新增会议，不邀请别人、不发邀请邮件；" +
  "calendar_update_event 改时间、地点或标题；calendar_cancel_event 取消。改或取消前先查出会议。有多场可能时先问老板是哪一场，不要猜。\n" +
  "Gmail：gmail_search 搜索，gmail_read 读全文，gmail_list_drafts 和 gmail_read_draft 看草稿，" +
  "gmail_create_draft 建草稿，gmail_update_draft 改草稿，gmail_delete_draft 删草稿。" +
  "草稿一律不填收件人，老板要自己在 Gmail 里填写收件人再按发送。回复某封邮件时带上 reply_to_message_id，草稿会接在原来的邮件串。" +
  "你没有发送邮件的功能，绝对不要说邮件已经发出。不要把邮箱地址当成联系人记下来。\n" +
  "用普通句子回复，像一条 WhatsApp 消息。不要用标题、粗体、星号列表或井号，回复里不要出现 * 或 #。";

const BOSS_NOT_CONNECTED =
  "你现在是在和老板本人对话，不是客户。Google 账号还没有连接，所以你现在无法查看他的 Drive、Calendar、Gmail，也不能记待办或写会议纪要。" +
  "如果老板要求这些，告诉他先在后台 /admin 的「Boss & Google」页面连接 Google。" +
  "用普通句子回复，像一条 WhatsApp 消息。不要用标题、粗体、星号列表或井号，回复里不要出现 * 或 #。";

/**
 * Tools when this WhatsApp number is listed in boss_numbers.
 * Customers are not, so they never receive linked-phone chats or Google tools.
 * Linked-phone reads are offered to every boss. Google tools need a connected account.
 */
async function bossAccess(run: {
  waId: string; conversationId: string; afterId: string; triggerMessageId: string;
}): Promise<{ instructions: string; tools: Tools; ruleTurn: RuleTurn } | null> {
  const { rowCount } = await pool.query("SELECT 1 FROM boss_numbers WHERE wa_id = $1", [run.waId]);
  if (!rowCount) return null;
  const [google, rules, ruleTurn] = await Promise.all([
    googleConnected(),
    listBossRules(run.waId),
    loadBossRuleTurn(run.conversationId, run.afterId, run.triggerMessageId),
  ]);
  const instructions = google
    ? `${BOSS_INSTRUCTIONS}\n${CLARIFY_INSTRUCTIONS}${BOSS_EXTRA_INSTRUCTIONS}\n${LINKED_CHAT_INSTRUCTIONS}\n${bossTimeLine()}`
    : `${BOSS_NOT_CONNECTED}\n${CLARIFY_INSTRUCTIONS}${LINKED_CHAT_INSTRUCTIONS}`;
  return {
    instructions: instructions + "\n" + bossRuleContext(rules),
    tools: bossRuleTools(run.waId, ruleTurn, bossToolSet(google)),
    ruleTurn,
  };
}

interface TypingRefresh {
  waId: string;
  waMessageId: string;
  timer?: ReturnType<typeof setInterval>;
  lastRefreshAt: number;
  stopped: boolean;
  // One controller per attempt. Aborting a refresh must not poison the next one.
  inflight: Set<AbortController>;
}

// One timer per customer, on the agent number only. The human number is never typed on.
const typingRefreshers = new Map<string, TypingRefresh>();
// Chats this process will still answer. A claimed run is not "done" until send or a real skip.
const typingHeld = new Set<string>();

function isAbort(err: unknown): boolean {
  return typeof err === "object" && err !== null && "name" in err && err.name === "AbortError";
}

function scheduleTyping(entry: TypingRefresh): void {
  if (entry.timer) clearInterval(entry.timer);
  entry.timer = setInterval(() => {
    try {
      if (!entry.stopped && typingRefreshers.get(entry.waId) === entry) refreshTyping(entry);
    } catch (err) {
      console.error("typing refresh failed:", err);
    }
  }, TYPING_REFRESH_MS);
  entry.timer.unref();
}

function refreshTyping(entry: TypingRefresh): void {
  if (entry.stopped) return;
  const channel = config.channels.agent;
  if (!channel?.phoneNumberId || !entry.waMessageId) return;
  const attempt = new AbortController();
  entry.inflight.add(attempt);
  entry.lastRefreshAt = Date.now();
  void markReadWithTyping(channel, entry.waMessageId, attempt.signal)
    .catch((err: unknown) => {
      // A failed or aborted attempt leaves the interval in place for the next one.
      if (isAbort(err) || entry.stopped) return;
      console.error(`typing refresh failed for ${entry.waMessageId}:`, err);
    })
    .finally(() => {
      entry.inflight.delete(attempt);
    });
}

function typingIsStale(entry: TypingRefresh): boolean {
  return Date.now() - entry.lastRefreshAt >= TYPING_STALE_MS;
}

/** Keep the agent-number typing indicator up. A second call for this chat does not stack timers. */
function keepTyping(waId: string, waMessageId: string, immediate = false): void {
  if (!waId || !waMessageId) return;
  const channel = config.channels.agent;
  if (!channel?.phoneNumberId) return;

  const existing = typingRefreshers.get(waId);
  if (existing && !existing.stopped) {
    existing.waMessageId = waMessageId;
    // The interval is already running, but its next tick can be too late for a long await.
    if (immediate && typingIsStale(existing)) {
      refreshTyping(existing);
      scheduleTyping(existing);
    }
    return;
  }

  const entry: TypingRefresh = {
    waId,
    waMessageId,
    lastRefreshAt: immediate ? 0 : Date.now(),
    stopped: false,
    inflight: new Set(),
  };
  typingRefreshers.set(waId, entry);
  scheduleTyping(entry);
  if (immediate) refreshTyping(entry);
}

function stopTyping(waId: string): void {
  const existing = typingRefreshers.get(waId);
  if (!existing) return;
  existing.stopped = true;
  if (existing.timer) clearInterval(existing.timer);
  typingRefreshers.delete(waId);
  for (const attempt of existing.inflight) attempt.abort();
  existing.inflight.clear();
}

function beginTyping(waId: string, waMessageId: string): void {
  if (!waId || !config.channels.agent?.phoneNumberId) return;
  typingHeld.add(waId);
  keepTyping(waId, waMessageId, true);
}

function endTyping(waId: string): void {
  typingHeld.delete(waId);
  stopTyping(waId);
}

/**
 * Agent chats that still have no reply. A restarted worker has lost its timer,
 * so those chats get a typing indicator now and then every 20 seconds.
 * A chat this process is still answering stays up after its run is claimed.
 * Chats already answered, skipped, or failed drop any leftover timer.
 * A failure is logged and cannot fail the reply.
 */
export async function keepPendingAgentTyping(): Promise<void> {
  const phoneNumberId = config.channels.agent?.phoneNumberId;
  if (!phoneNumberId) return;
  try {
    const { rows } = await pool.query(
      `SELECT c.wa_id,
              (array_agg(m.wa_message_id ORDER BY m.id DESC))[1] AS wa_message_id
       FROM conversations cv
       JOIN contacts c ON c.id = cv.contact_id
       CROSS JOIN LATERAL (
         SELECT COALESCE(max(trigger_message_id), 0) AS after_id
         FROM agent_runs r WHERE r.conversation_id = cv.id
       ) p
       JOIN messages m ON m.conversation_id = cv.id AND m.direction = 'inbound' AND m.id > p.after_id
       WHERE cv.channel = 'agent' AND cv.business_phone_number_id = $1
       GROUP BY c.wa_id`,
      [phoneNumberId],
    );
    const stillWaiting = new Set<string>();
    for (const row of rows) {
      stillWaiting.add(row.wa_id);
      keepTyping(row.wa_id, row.wa_message_id, true);
    }
    for (const waId of [...typingRefreshers.keys()]) {
      if (!stillWaiting.has(waId) && !typingHeld.has(waId)) stopTyping(waId);
    }
  } catch (err) {
    console.error("typing refresh failed:", err);
  }
}

/**
 * Blue ticks, "typing…" and 👌, fired in parallel as soon as an agent-number
 * message is stored. Typing keeps refreshing until the reply is sent.
 * Not awaited: a Graph failure is logged and cannot fail ingest or block the later reply.
 * Call this once per WhatsApp message.
 */
export function acknowledgeInbound(waId: string, waMessageId: string): void {
  try {
    const channel = config.channels.agent;
    if (!channel?.phoneNumberId || !waMessageId) return;
    // 👌 and the first dots go out now. This interval's first refresh is 20s later.
    void deliverAcknowledgement(channel, waId, waMessageId);
    keepTyping(waId, waMessageId);
  } catch (err) {
    console.error(`acknowledgement failed for ${waMessageId}:`, err);
  }
}

async function deliverAcknowledgement(channel: ChannelConfig, waId: string, waMessageId: string): Promise<void> {
  try {
    const results = await Promise.allSettled([
      markReadWithTyping(channel, waMessageId),
      sendReaction(channel, waId, waMessageId, ACK_EMOJI),
    ]);
    for (const r of results) {
      if (r.status === "rejected") console.error(`acknowledgement failed for ${waMessageId}:`, r.reason);
    }
  } catch (err) {
    console.error(`acknowledgement failed for ${waMessageId}:`, err);
  }
}

async function answer(run: {
  conversationId: string;
  waId: string;
  afterId: string;
  triggerMessageId: string;
  waMessageId: string;
  lastInboundAt: Date;
  transcribing: boolean;
}): Promise<void> {
  const channel = config.channels.agent!;
  // 👌 and the first typing indicator were sent when this message was stored.
  // Hold the refresher through download, transcription, the model, and tool rounds.
  beginTyping(run.waId, run.waMessageId);
  // Keep typing while pictures or voice notes are being prepared.
  let waitingOnMedia = false;
  try {
    waitingOnMedia = await mediaStillProcessing(run);
  } catch (err) {
    endTyping(run.waId);
    throw err;
  }
  if (waitingOnMedia) {
    keepTyping(run.waId, run.waMessageId, true);
    return;
  }

  // Claiming the trigger message guarantees at most one reply per batch,
  // even if Meta redelivers the webhook or the worker is restarted.
  const claim = await pool.query(
    `INSERT INTO agent_runs (conversation_id, trigger_message_id, status, model)
     VALUES ($1, $2, 'running', $3)
     ON CONFLICT (trigger_message_id) DO NOTHING RETURNING id`,
    [run.conversationId, run.triggerMessageId, null],
  );
  if (claim.rowCount === 0) {
    // This batch already has a run, so this process will not send a reply.
    endTyping(run.waId);
    return;
  }
  const runId = claim.rows[0].id;
  const started = Date.now();

  try {
    if (started - run.lastInboundAt.getTime() > SERVICE_WINDOW_MS) {
      await pool.query(
        `UPDATE agent_runs SET status = 'skipped', error = $2, finished_at = now() WHERE id = $1`,
        [runId, "Outside the 24-hour customer service window"],
      );
      return;
    }

    const boss = await bossAccess(run);
    const directDemo = boss ? await demoCommand(run) : null;
    const directRule = boss && !directDemo ? explicitBossRule(boss.ruleTurn) : null;
    const instructions: ChatMessage[] = [{ role: "system", content: config.agent.systemPrompt }];
    if (boss) instructions.push({ role: "system", content: boss.instructions });
    const staffChat = await humanChannelContext(run.conversationId, run.triggerMessageId);
    if (staffChat) instructions.push({ role: "system", content: staffChat });
    const context = directRule || directDemo ? null : await buildConversationPrompt({
      conversationId: run.conversationId, triggerMessageId: run.triggerMessageId, instructions,
      boss: Boolean(boss), tools: boss?.tools, transcribing: run.transcribing,
      canUseImage, formatText: formatHistoryText, render: renderHistory,
    });
    let prompt = context?.prompt ?? [];
    const contextUsage = context ? JSON.stringify(context.usage) : null;
    // The model and its tool rounds often outlast the 25s indicator.
    keepTyping(run.waId, run.waMessageId, true);
    let reply: string;
    let usedModel: string | null = null;
    let llmError: string | null = null;
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    let usageCaptured = false;
    try {
      if (directDemo) {
        reply = directDemo;
      } else if (directRule) {
        if (directRule.text != null) {
          const saved = await saveBossRule(run.waId, directRule.text);
          reply = directRule.chinese ? `已記住。以後會按呢條規則做：${saved}` : `Saved as a standing rule: ${saved}`;
        } else {
          reply = directRule.chinese ? "你想我記住邊條規則？" : "Which rule should I remember?";
        }
      } else {
        const fallbackPrompt = prompt.some((message) => Array.isArray(message.content))
          ? textPrompt(prompt, IMAGE_UNAVAILABLE)
          : undefined;
        const result = await completeChat(prompt, boss?.tools, fallbackPrompt, context?.usage.context_window_tokens);
        reply = result.text;
        usedModel = result.model;
        prompt = result.messages;
        inputTokens = result.usage.inputTokens;
        outputTokens = result.usage.outputTokens;
        usageCaptured = true;
      }
    } catch (err) {
      llmError = String(err);
      reply = directRule
        ? directRule.chinese
          ? "未能儲存。請用一句話講清楚長期規則，並移除敏感資料。"
          : "I couldn't save that rule. Please send one clear ongoing instruction without sensitive details."
        : config.agent.fallbackReply;
      console.error(`agent run ${runId} LLM call failed:`, err);
    }
    // * and # look like raw markdown on WhatsApp. A # inside a URL stays.
    reply = redactSensitive(plainWhatsApp(reply)).slice(0, WHATSAPP_TEXT_LIMIT);
    const loggedPrompt = JSON.stringify(textPrompt(prompt, "[图片已提供给模型]").map(({ role, content }) => ({
      role,
      content: typeof content === "string" ? redactSensitive(content) : null,
    })));

    try {
      if (Date.now() - run.lastInboundAt.getTime() > SERVICE_WINDOW_MS) {
        await pool.query(
          `UPDATE agent_runs SET status = 'skipped', error = $2, context_usage = $3, finished_at = now() WHERE id = $1`,
          [runId, "Outside the 24-hour customer service window before send", contextUsage],
        );
        return;
      }
      // Clear the dots before the message so WhatsApp shows the reply in their place.
      endTyping(run.waId);
      const sent = await sendText(channel, run.waId, reply);
      const saved = await pool.query(
        `INSERT INTO messages
           (wa_message_id, conversation_id, direction, type, text_body, sent_at, raw, sender_type, source)
         VALUES ($1, $2, 'outbound', 'text', $3, now(), $4, 'agent', $5)
         ON CONFLICT (wa_message_id) DO NOTHING RETURNING id`,
        [sent.waMessageId, run.conversationId, reply, JSON.stringify(sent.request),
         directDemo ? "demo-api" : boss ? "boss-api" : "api"],
      );
      await pool.query(
        `UPDATE conversations SET last_message_at = now() WHERE id = $1`,
        [run.conversationId],
      );
      await pool.query(
        `UPDATE agent_runs
         SET status = $2, model = $3, input = $4, output = $5, reply_message_id = $6, error = $7,
             latency_ms = $8, input_tokens = $9, output_tokens = $10, usage_captured = $11, context_usage = $12, finished_at = now()
         WHERE id = $1`,
        [runId, llmError ? "failed" : "replied", usedModel, loggedPrompt, reply,
         saved.rows[0]?.id ?? null, llmError, Date.now() - started, inputTokens, outputTokens, usageCaptured, contextUsage],
      );
    } catch (err) {
      await pool.query(
        `UPDATE agent_runs
         SET status = 'failed', model = $2, input = $3, output = $4, error = $5, latency_ms = $6,
             input_tokens = $7, output_tokens = $8, usage_captured = $9, context_usage = $10, finished_at = now()
         WHERE id = $1`,
        [runId, usedModel, loggedPrompt, reply, String(err), Date.now() - started,
         inputTokens, outputTokens, usageCaptured, contextUsage],
      );
      console.error(`agent run ${runId} could not send reply:`, err);
    }
  } finally {
    endTyping(run.waId);
  }
}

/** Replies once to every agent-number conversation that has unanswered user messages. */
export async function replyToAgentConversations(): Promise<void> {
  const phoneNumberId = config.channels.agent?.phoneNumberId;
  if (!phoneNumberId) return;
  const transcribing = await transcriptionEnabled();
  // Matching the number too: never reply to customers of any other business number.
  const { rows } = await pool.query(
    `SELECT cv.id AS conversation_id, c.wa_id, p.after_id,
            max(m.id) AS trigger_message_id, max(m.sent_at) AS last_inbound_at,
            (array_agg(m.wa_message_id ORDER BY m.id DESC))[1] AS wa_message_id
     FROM conversations cv
     JOIN contacts c ON c.id = cv.contact_id
     CROSS JOIN LATERAL (
       SELECT COALESCE(max(trigger_message_id), 0) AS after_id
       FROM agent_runs r WHERE r.conversation_id = cv.id
     ) p
     JOIN messages m ON m.conversation_id = cv.id AND m.direction = 'inbound' AND m.id > p.after_id
     WHERE cv.channel = 'agent' AND cv.business_phone_number_id = $1
     GROUP BY cv.id, c.wa_id, p.after_id
     ORDER BY min(m.id)
     LIMIT 10`,
    [phoneNumberId],
  );
  for (const row of rows) {
    await answer({
      conversationId: row.conversation_id,
      waId: row.wa_id,
      afterId: row.after_id,
      triggerMessageId: row.trigger_message_id,
      waMessageId: row.wa_message_id,
      lastInboundAt: row.last_inbound_at,
      transcribing,
    });
  }
}
