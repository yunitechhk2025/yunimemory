import type {Activity} from "./activity.ts";
import type {CustomerRef,Clarification} from "./follow-up.ts";
import type {customerEvidence} from "./customer-chats.ts";
import {pool} from "../db.ts";

export type ArchiveResult = { task?:import("./follow-up.ts").SubjectState; runId: string; grant: string; phone: string; text: string; activity?:Activity; customer?:CustomerRef; clarification?:Clarification; analysis?:Awaited<ReturnType<typeof customerEvidence>> };

type Turn = {conversationId:string; triggerMessageId:string; waId:string; afterId:string};

export async function inboundTurn(run:Turn) {
  const {rows} = await pool.query<{content:string|null; trusted:boolean}>(
    `SELECT a.content,(m.source='webhook' AND m.type IN ('text','audio')) AS trusted
     FROM ai_messages a JOIN messages m ON m.id=a.message_id
     WHERE a.conversation_id=$1 AND a.direction='inbound' AND a.message_id>$2 AND a.message_id<=$3
     ORDER BY a.message_id DESC LIMIT 21`,
    [run.conversationId, run.afterId, run.triggerMessageId]);
  return rows;
}
