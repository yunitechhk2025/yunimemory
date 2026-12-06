// Answers users on the agent WhatsApp number with an LLM.
import { config } from "./config.ts";
import { pool } from "./db.ts";
import { sendText } from "./whatsapp.ts";

const WHATSAPP_TEXT_LIMIT = 4096;
const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
const LLM_TIMEOUT_MS = 60_000;

const TYPE_LABELS: Record<string, string> = {
  audio: "一段语音",
  image: "一张图片",
  video: "一段视频",
  document: "一个文件",
  sticker: "一个贴纸",
  location: "一个位置",
};

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

async function callLlm(messages: ChatMessage[]): Promise<string> {
  const { baseUrl, apiKey, model } = config.agent;
  if (!baseUrl || !apiKey) throw new Error("LLM_BASE_URL and LLM_API_KEY must be set");
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model, messages }),
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`LLM call failed: ${res.status} ${await res.text()}`);
  const result = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  const content = result.choices?.[0]?.message?.content?.trim();
  if (!content) throw new Error("LLM response had no content");
  return content;
}

/** True while a voice note in the batch is still being downloaded or transcribed. */
async function audioStillProcessing(conversationId: string, afterId: string): Promise<boolean> {
  const transcribing = Boolean(config.transcribe.apiKey);
  const { rowCount } = await pool.query(
    `SELECT 1 FROM messages m JOIN media md ON md.message_id = m.id
     WHERE m.conversation_id = $1 AND m.direction = 'inbound' AND m.id > $2 AND md.kind = 'audio'
       AND (md.status = 'pending'
            OR (md.status = 'stored' AND $3 AND md.transcribe_attempts < $4
                AND NOT EXISTS (SELECT 1 FROM transcripts t WHERE t.media_id = md.id)))
     LIMIT 1`,
    [conversationId, afterId, transcribing, config.transcribe.maxAttempts],
  );
  return (rowCount ?? 0) > 0;
}

async function buildPrompt(conversationId: string, upToMessageId: string): Promise<ChatMessage[]> {
  const { rows } = await pool.query(
    `SELECT direction, type, content FROM ai_messages
     WHERE conversation_id = $1 AND message_id <= $2
     ORDER BY sent_at DESC, message_id DESC LIMIT $3`,
    [conversationId, upToMessageId, config.agent.historyLimit],
  );
  const history: ChatMessage[] = rows.reverse().map((row) => ({
    role: row.direction === "inbound" ? "user" : "assistant",
    content: row.content ?? `[用户发送了${TYPE_LABELS[row.type] ?? "一条消息"}，暂时无法读取内容]`,
  }));
  const staffChat = await humanChannelContext(conversationId, upToMessageId);
  return [
    { role: "system", content: config.agent.systemPrompt },
    ...(staffChat ? [{ role: "system" as const, content: staffChat }] : []),
    ...history,
  ];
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
  const lines = rows.reverse().map((row) => {
    const speaker = row.direction === "inbound" ? "客户" : "店员";
    return `[${row.time}] ${speaker}：${row.content ?? `[${TYPE_LABELS[row.type] ?? "一条消息"}，无法读取内容]`}`;
  });
  return (
    "以下是这位客户之前在本店人工客服号码上与店员的聊天记录（香港时间），仅作为背景参考，不要逐字复述。" +
    "回答时请与这些记录保持一致，不要重复询问客户已经提供过的信息；" +
    "店员在记录中已经答应客户的事情（如价格、预约、优惠），相关时应予以承认和跟进。" +
    "不要自称店员，也不要承诺记录中店员没有确认过的事情。\n\n" +
    lines.join("\n")
  );
}

async function answer(run: {
  conversationId: string;
  waId: string;
  afterId: string;
  triggerMessageId: string;
  lastInboundAt: Date;
}): Promise<void> {
  const channel = config.channels.agent!;
  if (await audioStillProcessing(run.conversationId, run.afterId)) return;

  // Claiming the trigger message guarantees at most one reply per batch,
  // even if Meta redelivers the webhook or the worker is restarted.
  const claim = await pool.query(
    `INSERT INTO agent_runs (conversation_id, trigger_message_id, status, model)
     VALUES ($1, $2, 'running', $3)
     ON CONFLICT (trigger_message_id) DO NOTHING RETURNING id`,
    [run.conversationId, run.triggerMessageId, config.agent.model],
  );
  if (claim.rowCount === 0) return;
  const runId = claim.rows[0].id;
  const started = Date.now();

  if (started - run.lastInboundAt.getTime() > SERVICE_WINDOW_MS) {
    await pool.query(
      `UPDATE agent_runs SET status = 'skipped', error = $2, finished_at = now() WHERE id = $1`,
      [runId, "Outside the 24-hour customer service window"],
    );
    return;
  }

  const prompt = await buildPrompt(run.conversationId, run.triggerMessageId);
  let reply: string;
  let llmError: string | null = null;
  try {
    reply = await callLlm(prompt);
  } catch (err) {
    llmError = String(err);
    reply = config.agent.fallbackReply;
    console.error(`agent run ${runId} LLM call failed:`, err);
  }
  reply = reply.slice(0, WHATSAPP_TEXT_LIMIT);

  try {
    const sent = await sendText(channel, run.waId, reply);
    const saved = await pool.query(
      `INSERT INTO messages
         (wa_message_id, conversation_id, direction, type, text_body, sent_at, raw, sender_type, source)
       VALUES ($1, $2, 'outbound', 'text', $3, now(), $4, 'agent', 'api')
       ON CONFLICT (wa_message_id) DO NOTHING RETURNING id`,
      [sent.waMessageId, run.conversationId, reply, JSON.stringify(sent.request)],
    );
    await pool.query(
      `UPDATE conversations SET last_message_at = now() WHERE id = $1`,
      [run.conversationId],
    );
    await pool.query(
      `UPDATE agent_runs
       SET status = $2, input = $3, output = $4, reply_message_id = $5, error = $6,
           latency_ms = $7, finished_at = now()
       WHERE id = $1`,
      [runId, llmError ? "failed" : "replied", JSON.stringify(prompt), reply,
       saved.rows[0]?.id ?? null, llmError, Date.now() - started],
    );
  } catch (err) {
    await pool.query(
      `UPDATE agent_runs
       SET status = 'failed', input = $2, output = $3, error = $4, latency_ms = $5, finished_at = now()
       WHERE id = $1`,
      [runId, JSON.stringify(prompt), reply, String(err), Date.now() - started],
    );
    console.error(`agent run ${runId} could not send reply:`, err);
  }
}

/** Replies once to every agent-number conversation that has unanswered user messages. */
export async function replyToAgentConversations(): Promise<void> {
  const phoneNumberId = config.channels.agent?.phoneNumberId;
  if (!phoneNumberId) return;
  // Matching the number too: never reply to customers of any other business number.
  const { rows } = await pool.query(
    `SELECT cv.id AS conversation_id, c.wa_id, p.after_id,
            max(m.id) AS trigger_message_id, max(m.sent_at) AS last_inbound_at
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
      lastInboundAt: row.last_inbound_at,
    });
  }
}
