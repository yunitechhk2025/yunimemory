import {pool} from "../../../src/db.ts";
import {deliverPrepared as send} from "../../../src/conversation/delivery.ts";
import {rememberDelivered} from "./follow-up.ts";

export {resumePrepared} from "../../../src/conversation/delivery.ts";

export async function deliverPrepared(...args:Parameters<typeof send>){
  const [id,,reply]=args;
  await send(...args);
  if(!reply || !("grant" in reply)) return;
  const focus=reply.customer??reply.clarification??reply.activity;
  if(!focus) return;
  const {rows:[run]}=await pool.query(`SELECT r.conversation_id,r.delivery_recipient,r.trigger_message_id,m.wa_message_id
    FROM agent_runs r JOIN messages m ON m.id=r.reply_message_id AND m.conversation_id=r.conversation_id
    WHERE r.id=$1 AND r.delivery_state='sent' AND r.status='replied' AND r.archive_grant=$2`,[id,reply.grant]);
  if(run) rememberDelivered(run.conversation_id,run.delivery_recipient,reply.grant,run.trigger_message_id,run.wa_message_id,focus);
}
