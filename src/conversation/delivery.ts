import {elapsed,failure,StageError} from "../diagnostics.ts";
import { checkpoint } from "./follow-up.ts";
import { activeRevision } from "../customer/store.ts";
import { currentWikiVersions } from "../boss-wiki.ts";
import type { ArchiveResult } from "./archive.ts";
import { config } from "../config.ts";
import { pool } from "../db.ts";
import { sendText } from "../integrations/whatsapp.ts";

type ArchiveDelivery = Omit<ArchiveResult,"analysis"> & {analysis?:Pick<NonNullable<ArchiveResult["analysis"]>,"context">};
type WikiReply = {runId:string; versions:string[]; text:string};

export async function deliverPrepared(id: string, send = sendText, privateReply?: ArchiveDelivery | WikiReply | {runId:string; ownerSince:string; text:string}): Promise<void> {
  const archive = privateReply && "grant" in privateReply ? privateReply : undefined;
  const wiki = privateReply && "versions" in privateReply ? privateReply : undefined;
  const memory=privateReply && "ownerSince" in privateReply ? privateReply : undefined;
  const channel = config.channels.agent;
  if (!channel) return;
  const allowed = !privateReply || (privateReply.runId === id && (archive
    ? archive.phone === config.archiveId && Boolean(archive.grant) && config.agent.humanHistoryLimit > 0
    : Boolean(memory?.ownerSince || wiki?.versions.length)));
  const { rows: [run] } = await pool.query(
    `UPDATE agent_runs r SET delivery_state = 'sending'
     FROM conversations cv JOIN contacts c ON c.id = cv.contact_id
     JOIN messages m ON m.conversation_id = cv.id
     WHERE r.id = $1 AND $4::boolean AND r.status = 'running' AND r.delivery_state = 'ready'
       AND r.reply_message_id IS NULL AND length(r.output) BETWEEN 1 AND 4096
       AND r.conversation_id = cv.id AND r.trigger_message_id = m.id AND m.direction = 'inbound'
       AND r.delivery_phone = $2 AND cv.business_phone_number_id = $2 AND cv.channel = 'agent'
       AND c.wa_id = r.delivery_recipient AND r.delivery_deadline > clock_timestamp()
       AND (r.delivery_source IN ('boss-api', 'demo-api')) =
           EXISTS (SELECT 1 FROM boss_numbers b WHERE b.wa_id = c.wa_id)
       AND (r.ai_owner_since IS NULL OR EXISTS(SELECT 1 FROM boss_numbers owner
         WHERE owner.wa_id=c.wa_id AND owner.created_at=r.ai_owner_since))
       AND (($7::timestamptz IS NULL AND r.rule_owner_since IS NULL) OR
         (r.delivery_source='boss-api' AND r.rule_owner_since=$7 AND m.source='webhook' AND m.type IN ('text','audio')
          AND EXISTS(SELECT 1 FROM boss_numbers b WHERE b.wa_id=c.wa_id AND b.created_at=$7)))
       AND (($5::bigint[] IS NULL AND r.boss_wiki_versions IS NULL) OR
         (r.delivery_source='boss-api' AND r.boss_wiki_versions=$5 AND m.source='webhook'
           AND m.type IN ('text','audio') AND $5 <@ ${currentWikiVersions}))
       AND ($6::uuid IS NULL OR (m.source='webhook' AND m.type IN ('text','audio') AND $6 IN (${activeRevision})))
       AND (($3::uuid IS NULL AND r.archive_grant IS NULL) OR
         (r.delivery_source='boss-api' AND r.archive_grant=$3 AND EXISTS (
           SELECT 1 FROM boss_numbers b WHERE b.wa_id=c.wa_id AND b.archive_grant=$3)))
     RETURNING r.conversation_id, r.trigger_message_id, r.output, r.delivery_source, r.delivery_recipient`,
    [id, channel.phoneNumberId, archive?.grant ?? null, allowed, wiki?.versions ?? null,archive?.analysis?.context?.revision ?? null,memory?.ownerSince ?? null],
  );
  if (!run) {
    await pool.query(
      `UPDATE agent_runs SET status = 'skipped', delivery_state = 'skipped', finished_at = now(),
         stage_timings=stage_timings || jsonb_build_object('stage','delivery','ms',0,'reason',
           CASE WHEN delivery_deadline<=clock_timestamp() THEN 'window' ELSE 'access' END),
         error = 'Reply authorization or service window expired'
       WHERE id = $1 AND status = 'running' AND delivery_state = 'ready'`, [id]);
    return;
  }
  const start=performance.now();
  let confirmed=false;
  try {
    const sent = await send(channel, run.delivery_recipient, privateReply?.text ?? run.output);
    if (!sent.waMessageId) throw new StageError("not_confirmed","Missing WhatsApp message ID");
    confirmed=true;
    await pool.query(
      `WITH saved AS (
         INSERT INTO messages (wa_message_id, conversation_id, direction, type, text_body, sent_at, raw, sender_type, source)
         VALUES ($2, $3, 'outbound', 'text', $4, now(), $5, 'agent', $6) RETURNING id
       ), admin_reply AS (
         INSERT INTO admin_agent_replies (message_id, body)
         SELECT id, $8::text FROM saved WHERE $8::text IS NOT NULL
       ), remembered AS (
         UPDATE agent_turn_memory SET subject=$9::jsonb,expires_at=clock_timestamp()+interval '15 minutes'
         WHERE run_id=$1 AND grant_id=$10::uuid AND $9::jsonb IS NOT NULL
       ), touched AS (
         UPDATE conversations SET last_message_at = now() WHERE id = $3
       )
       UPDATE agent_runs SET status = CASE WHEN error IS NULL THEN 'replied' ELSE 'failed' END,
         delivery_state = 'sent', reply_message_id = saved.id, finished_at = now(),
         stage_timings=stage_timings || $7::jsonb,
         latency_ms = (extract(epoch FROM now() - created_at) * 1000)::int
       FROM saved WHERE agent_runs.id = $1`,
      [id, sent.waMessageId, run.conversation_id, run.output, JSON.stringify(privateReply ? {} : sent.request), memory ? "memory-api" : wiki ? "wiki-api" : archive ? "archive-api" : run.delivery_source,
        JSON.stringify({stage:"delivery",ms:elapsed(start)}),
        privateReply?.text ?? null,archive?.task?checkpoint(archive.task):null,archive?.grant],
    );
  } catch (err) {
    await pool.query(
      `UPDATE agent_runs SET status = 'failed', delivery_state = 'unknown', finished_at = now(),
         stage_timings=stage_timings || $2::jsonb,latency_ms=round(extract(epoch FROM now()-created_at)*1000)::int,
         error = 'WhatsApp delivery unconfirmed. Check before retrying.'
       WHERE id = $1 AND delivery_state = 'sending'`, [id,JSON.stringify({stage:confirmed?"receipt":"delivery",
        ms:elapsed(start),reason:confirmed?"storage":failure(err),http:err instanceof StageError?err.http:undefined})]);
    console.error(`Agent run ${id} delivery unconfirmed`);
  }
}

export async function resumePrepared(send = sendText, activeConversations: string[] = []): Promise<void> {
  const { rows } = await pool.query(
    "SELECT id FROM agent_runs WHERE delivery_state = 'ready' AND status = 'running' AND conversation_id <> ALL($1::bigint[]) ORDER BY id LIMIT 10",
    [activeConversations]);
  for (const row of rows) await deliverPrepared(row.id, send);
}
