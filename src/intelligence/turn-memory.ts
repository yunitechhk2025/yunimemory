import {pool} from "../db.ts";
import {config} from "../config.ts";
import {redactSensitive} from "../sensitive.ts";
import {maskLoginPair} from "../number-a-archive.ts";
import {fitTextTokens,estimateTextTokens} from "../context-budget.ts";
import type {Owner} from "./owner.ts";
import {directReply,type Thread,type Exchange,type SubjectState} from "../conversation/follow-up.ts";
import {numberADigits} from "../number-a.ts";
import {permission,type CustomerAccess} from "../customer/access.ts";

export function screened(text:string) {
  return redactSensitive(text.split("\n").map(maskLoginPair).join("\n")).trim();
}

export function recentMessages(turns:Exchange[]) {
  let remaining=Math.min(6000,Math.floor(config.agent.contextWindowTokens/5));
  const messages=[];
  for(const turn of turns.slice(-8).reverse()){
    const question=fitTextTokens(turn.question,remaining);
    if(!question) break;
    remaining-=estimateTextTokens(question)+10;
    const answer=turn.answer && fitTextTokens(turn.answer,remaining);
    if(answer) {
      messages.unshift({role:"assistant" as const,content:answer});
      remaining-=estimateTextTokens(answer)+10;
    }
    messages.unshift({role:"user" as const,content:question,status:turn.status});
  }
  return messages;
}

export async function beginTurn(o:Owner) {
  const stored=await pool.query(`INSERT INTO agent_turn_memory(run_id,after_id,grant_id,archive_id)
    SELECT $1,$2,$3,$4 WHERE NOT EXISTS (
      SELECT 1 FROM messages m WHERE m.conversation_id=$5 AND m.direction='inbound' AND m.id>$2 AND m.id<=$6
      AND (m.created_at<$7 OR m.source IS DISTINCT FROM 'webhook' OR m.type NOT IN ('text','audio')
        OR m.raw #>> '{context,forwarded}'='true' OR m.raw #>> '{context,frequently_forwarded}'='true'))`,
    [o.id,o.afterId,o.grant,config.archiveId,o.conversationId,o.triggerMessageId,o.epoch]);
  return stored.rowCount===1;
}

export async function loadThread(o:Owner):Promise<Thread> {
  const {rows}=await pool.query(`WITH eligible AS NOT MATERIALIZED (
    SELECT r.id,r.status,r.delivery_state,r.trigger_message_id,r.reply_message_id,r.ai_route,
      t.after_id,t.subject,t.expires_at,cv.id AS conversation,c.wa_id AS sender,b.archive_grant AS grant,
      out.wa_message_id AS reply,out.source,out.id>$3 AS late,
      reply_copy.body AS previous_reply,
      CASE WHEN out.id<$3 AND r.ai_route='chat' AND out.source='boss-api' THEN out.text_body END AS answer
    FROM agent_runs r JOIN conversations cv ON cv.id=r.conversation_id
    JOIN contacts c ON c.id=cv.contact_id JOIN boss_numbers b ON b.wa_id=c.wa_id
    JOIN agent_turn_memory t ON t.run_id=r.id
    JOIN messages m ON m.id=r.trigger_message_id AND m.conversation_id=cv.id
    LEFT JOIN messages out ON out.id=r.reply_message_id AND out.conversation_id=cv.id AND out.direction='outbound'
      AND out.sender_type='agent' AND out.id>m.id
    LEFT JOIN admin_agent_replies reply_copy ON reply_copy.message_id=out.id
      AND out.source='archive-api' AND out.wa_message_id=$8 AND out.id<$3
      AND r.status='replied' AND r.delivery_state='sent' AND r.archive_grant=b.archive_grant
      AND r.trigger_message_id=$9 AND t.subject IS NOT NULL
      AND (t.subject #>> '{focus,whatsAppOnly}'='true'
        OR coalesce(t.subject #>> '{focus,requested}','') NOT IN ('status','documents'))
    WHERE cv.id=$1 AND b.created_at=$2 AND r.ai_owner_since=b.created_at AND r.trigger_message_id<$3 AND m.direction='inbound' AND m.source='webhook'
      AND cv.channel='agent' AND cv.business_phone_number_id=$4 AND c.wa_id=$5
      AND t.grant_id IS NOT DISTINCT FROM b.archive_grant AND b.archive_grant IS NOT DISTINCT FROM $6::uuid
      AND t.archive_id IS NOT DISTINCT FROM $7 AND t.expires_at>clock_timestamp()
      AND (r.archive_grant IS NULL OR r.archive_grant=b.archive_grant)
      AND (r.status='failed' OR (r.status='replied' AND r.delivery_state='sent' AND out.id IS NOT NULL
        AND r.delivery_recipient=c.wa_id AND r.delivery_phone=cv.business_phone_number_id))
  ), recent AS (
    SELECT * FROM eligible ORDER BY trigger_message_id DESC LIMIT 8
  ), bounded AS (
    SELECT *,false AS original FROM recent
    UNION ALL
    SELECT e.*,true AS original FROM eligible e
    WHERE e.source='archive-api' AND e.status='replied' AND NOT e.late
      AND e.trigger_message_id IN (
        SELECT (subject->>'origin')::bigint FROM recent WHERE source='archive-api'
        UNION SELECT (subject->>'rootId')::bigint FROM recent WHERE source='archive-api'
      )
      AND e.trigger_message_id < (SELECT min(trigger_message_id) FROM recent)
  )
  SELECT r.*,q.question FROM bounded r CROSS JOIN LATERAL (
    SELECT string_agg(content,chr(10) ORDER BY message_id) AS question FROM (
      SELECT a.message_id,a.content FROM ai_messages a JOIN messages m ON m.id=a.message_id
      WHERE a.conversation_id=r.conversation AND a.contact_wa_id=r.sender AND a.direction='inbound'
        AND a.message_id>r.after_id AND a.message_id<=r.trigger_message_id
        AND m.source='webhook' AND m.type IN ('text','audio') AND m.created_at>=$2
        AND m.raw #>> '{context,forwarded}' IS DISTINCT FROM 'true'
        AND m.raw #>> '{context,frequently_forwarded}' IS DISTINCT FROM 'true'
      ORDER BY a.message_id DESC LIMIT 21
    ) batch
  ) q ORDER BY r.trigger_message_id DESC`,
    [o.conversationId,o.epoch,o.triggerMessageId,config.channels.agent?.phoneNumberId,o.waId,o.grant,config.archiveId,o.preceding,o.afterId]);
  const thread:Thread={turns:[],tasks:[]};
  const byId=new Map(rows.map(row=>[row.trigger_message_id,screened(row.question??"")]));
  const roots=new Map(rows.filter(row=>row.source==="archive-api" && row.status==="replied" && !row.late &&
    row.subject?.focus?.phone && row.subject.rootId===row.trigger_message_id).map(row=>[row.trigger_message_id,row]));
  for(const row of rows){
    if(row.original) continue;
    const question=byId.get(row.trigger_message_id);
    if(!question) continue;
    const answered=row.status==="replied" && !row.late;
    thread.turns.unshift({question,status:answered?"answered":row.late?"pending":row.delivery_state==="unknown"?"unconfirmed":"failed",
      private:row.source!=="boss-api",answer:answered && row.answer?screened(row.answer):undefined});
    const state:SubjectState|undefined=row.subject;
    if(!state || !answered || row.source!=="archive-api" || !o.grant || thread.tasks.length>=4) continue;
    const active=directReply(o,{...row,expires:row.expires_at.getTime(),trigger:row.trigger_message_id},Date.now());
    if(o.quote && !active) continue;
    const origin=state.origin??row.trigger_message_id;
    const request=byId.get(origin);
    if(!request || thread.tasks.some(t=>t.origin===origin)) continue;
    const root=state.rootId && roots.get(state.rootId);
    const initial=root && byId.get(root.trigger_message_id);
    const background=initial && "phone" in state.focus && state.focus.phone===root.subject.focus.phone &&
      BigInt(root.trigger_message_id)<=BigInt(row.trigger_message_id)
      ? {phone:state.focus.phone,request:initial,expires:root.expires_at.getTime()}:undefined;
    if(active && row.previous_reply) thread.previousReply=screened(row.previous_reply);
    thread.tasks.push({...state,origin,request,active,background});
  }
  return thread;
}

export async function currentContact(reader:CustomerAccess,phone:string) {
  if(!config.linked) return;
  const args:unknown[]=[config.archiveId,numberADigits,phone];
  const {rows:[row]}=await pool.query(`SELECT c.saved_name FROM linked_chats c JOIN linked_sessions s ON s.id=c.session_id
    WHERE c.session_id=$1 AND s.phone=$2 AND c.phone_digits=$3 AND NOT c.is_group
      AND c.jid=c.phone_digits||'@s.whatsapp.net' AND ${permission(reader,args)}`,args);
  if(row) return {phone,label:screened(row.saved_name??"").slice(0,60)};
}

let nextCleanup=0;
export function expireThreads() {
  if(Date.now()<nextCleanup) return;
  nextCleanup=Date.now()+60_000;
  void pool.query("DELETE FROM agent_turn_memory WHERE expires_at<=now(); DELETE FROM preview_turn_memory WHERE expires_at<=now()")
    .catch(()=>console.error("Turn memory cleanup unavailable"));
}
