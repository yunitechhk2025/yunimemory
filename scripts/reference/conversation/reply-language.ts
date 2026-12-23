import {config} from "../../../src/config.ts";
import {pool} from "../../../src/db.ts";
import {savedLanguage} from "../language.ts";

export async function conversationLanguage(waId:string, conversationId:string, bossOnly=false) {
  const {rows:[row]}=await pool.query(
    `SELECT p.preferences, p.paused,
       ARRAY(SELECT rule FROM boss_rules WHERE boss_wa_id=b.wa_id ORDER BY id) AS rules
     FROM conversations cv JOIN contacts c ON c.id=cv.contact_id
     LEFT JOIN boss_numbers b ON b.wa_id=c.wa_id
     LEFT JOIN reply_preferences p ON p.conversation_id=cv.id AND p.boss=(b.wa_id IS NOT NULL)
     WHERE cv.id=$1 AND cv.channel='agent' AND cv.business_phone_number_id=$2 AND c.wa_id=$3
       AND (NOT $4 OR b.wa_id IS NOT NULL)`,
    [conversationId,config.channels.agent?.phoneNumberId,waId,bossOnly]);
  if(!row) throw new Error("Reply preference owner changed");
  return savedLanguage(row.rules,row.preferences,row.paused);
}
