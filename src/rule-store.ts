import {pool} from "./db.ts";
import {config} from "./config.ts";
import {redactSensitive} from "./sensitive.ts";

type RuleTurn = {generation:string;conversation:string;trigger:string};
type Change = {kind:"save"; rule:string; source?:string; layout?:"numbered"|"plain"} | {kind:"edit";id:string;rule:string;version?:string;layout?:"numbered"|"plain"}
  | {kind:"forget";id:string;version?:string} | {kind:"undo"};
type Rule = {id:string; rule:string};
export async function recentRules(waId:string,turn:RuleTurn) {
  const {rows}=await pool.query<{
    id:string; trigger_id:string; rule_id:string; before_rule:string|null; after_rule:string|null; created_at:Date; undone:boolean; original:string;
  }>(`SELECT h.id,h.trigger_id,h.rule_id,h.before_rule,h.after_rule,h.created_at,h.undone,a.content AS original
     FROM boss_rule_history h JOIN boss_numbers b ON b.wa_id=h.boss_wa_id AND b.created_at=h.owner_since
     JOIN ai_messages a ON a.message_id=h.source_id AND a.conversation_id=h.conversation_id AND a.contact_wa_id=b.wa_id
     WHERE b.wa_id=$1 AND h.conversation_id=$2 AND h.owner_since=$3 ORDER BY h.id DESC LIMIT 5`,
    [waId,turn.conversation,turn.generation]);
  return rows;
}

export async function changeRule(waId:string,turn:RuleTurn,change:Change) {
  const source=change.kind==="save" && change.source || turn.trigger;
  const db=await pool.connect();
  try {
    await db.query("BEGIN");
    const {rowCount}=await db.query(
      `SELECT b.wa_id FROM boss_numbers b JOIN contacts c ON c.wa_id=b.wa_id
       JOIN conversations cv ON cv.contact_id=c.id
       JOIN agent_runs r ON r.conversation_id=cv.id AND r.trigger_message_id=$3
       JOIN messages m ON m.conversation_id=cv.id AND m.id=$3
       JOIN messages s ON s.conversation_id=cv.id AND s.id=$6
       WHERE b.wa_id=$1 AND b.created_at=$2 AND cv.id=$4 AND cv.business_phone_number_id=$5 AND cv.channel='agent'
         AND r.status='running' AND r.delivery_state IS NULL
         AND m.source='webhook' AND m.direction='inbound' AND m.type IN ('text','audio') AND m.created_at>=b.created_at
         AND s.source='webhook' AND s.direction='inbound' AND s.type IN ('text','audio') AND s.created_at>=b.created_at
         AND m.raw #>> '{context,forwarded}' IS DISTINCT FROM 'true' AND s.raw #>> '{context,forwarded}' IS DISTINCT FROM 'true'
         AND (s.id=m.id OR (s.id<m.id AND s.sent_at>now()-interval '15 minutes'))
       FOR UPDATE OF b,r`,[waId,turn.generation,turn.trigger,turn.conversation,config.channels.agent?.phoneNumberId,source]);
    if (!rowCount) throw new Error("Rule access expired");
    const {rows}=await db.query<Rule>("SELECT id,rule FROM boss_rules WHERE boss_wa_id=$1 AND created_at>=$2 ORDER BY id FOR UPDATE",[waId,turn.generation]);
    let id:string|undefined;
    let before:string|null=null;
    let after:string|null=null;
    const scope=[waId,turn.generation,turn.conversation];
    if (change.kind==="undo" || ("version" in change && change.version)) {
      const {rows:[last]}=await db.query(
        `SELECT * FROM boss_rule_history WHERE boss_wa_id=$1 AND owner_since=$2 AND conversation_id=$3
         ORDER BY id DESC LIMIT 1 FOR UPDATE`,scope);
      if (!last || last.undone || (change.kind!=="undo" && last.id!==change.version) ||
          (rows.find(r=>r.id===last.rule_id)?.rule ?? null)!==last.after_rule) throw new Error("Rule changed");
      if (change.kind==="undo") {
        id=last.rule_id;
        before=last.after_rule;
        after=last.before_rule;
        await db.query("UPDATE boss_rule_history SET undone=true WHERE id=$1",[last.id]);
      }
    }
    if (change.kind!=="undo") {
      after=change.kind==="forget" ? null : change.rule.normalize("NFKC").replace(/\s+/gu," ").trim();
      if (after!==null && (!after || after.length>400 || redactSensitive(after)!==after || /\[.*REMOVED\]|password|passcode|api[_ -]?key|token\b|密碼|密码|驗證碼|验证码|https?:|[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/iu.test(after))) throw new Error("Invalid rule");
      if(after && "rule" in change) {
        const {rowCount:matches}=await db.query("SELECT 1 FROM ai_messages WHERE message_id=$1 AND conversation_id=$2 AND strpos(content,$3)>0",[source,turn.conversation,change.rule]);
        if(!matches) throw Error("Unverified preference source");
      }
      const same=rows.filter(r=>after && (r.rule.toLowerCase()===after.toLowerCase()));
      if (same.length>1) throw new Error("Multiple matching rules");
      const match=change.kind==="save" ? same[0] : rows.find(r=>r.id===change.id);
      if (change.kind!=="save" && (!match || (same[0] && match.id!==same[0].id))) throw new Error("Select one active rule");
      id=match?.id;
      before=match?.rule ?? null;
    }
    if (before!==after) {
      if (!after) {
        await db.query("DELETE FROM boss_rules WHERE boss_wa_id=$1 AND id=$2",[waId,id]);
      } else if (before) {
        await db.query("UPDATE boss_rules SET rule=$3 WHERE boss_wa_id=$1 AND id=$2",[waId,id,after]);
      } else {
        if (rows.length>=20) throw new Error("Rule list full");
        const result=await db.query("INSERT INTO boss_rules(id,boss_wa_id,rule) VALUES(COALESCE($1,nextval('boss_rules_id_seq')),$2,$3) RETURNING id",[id,waId,after]);
        id=result.rows[0].id;
      }
      const saved=await db.query("SELECT rule FROM boss_rules WHERE boss_wa_id=$1 AND id=$2",[waId,id]);
      if ((saved.rows[0]?.rule ?? null)!==after) throw new Error("Rule verification failed");
      if (change.kind!=="undo") await db.query(
        `INSERT INTO boss_rule_history(boss_wa_id,owner_since,conversation_id,trigger_id,source_id,rule_id,before_rule,after_rule,list_layout)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[...scope,turn.trigger,source,id,before,after,"layout" in change?change.layout:null]);
    }
    await db.query("COMMIT");
    return after;
  } catch(error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}
