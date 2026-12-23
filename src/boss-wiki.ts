import { config } from "./config.ts";
import { pool } from "./db.ts";
import { excerpt, wikiContext, wikiTerms } from "./conversation/wiki.ts";
import { redactSensitive } from "./sensitive.ts";

export const bossWikiScope = (phone:"$1"|"$2") => `
  FROM wiki_pages p
  JOIN conversations c ON c.id=p.conversation_id
  JOIN contacts k ON k.id=c.contact_id
  JOIN boss_numbers b ON b.wa_id=k.wa_id AND p.granted_at=b.created_at
  JOIN wiki_versions v ON v.page_id=p.id
  JOIN messages m ON m.id=v.source_id AND m.conversation_id=c.id
  WHERE c.channel='agent' AND c.business_phone_number_id=${phone}
    AND m.created_at>=b.created_at AND m.direction='inbound'
    AND m.source='webhook' AND m.type='text'`;

const published = `
  SELECT DISTINCT ON (p.id) v.id,v.source_id,p.title,v.body,v.created_at
  ${bossWikiScope("$2")} AND p.conversation_id=r.conversation_id AND v.state='published'
  ORDER BY p.id,v.id DESC`;

const authorizedRun = `
  FROM agent_runs r
  JOIN messages t ON t.id=r.trigger_message_id AND t.conversation_id=r.conversation_id
  JOIN conversations cv ON cv.id=r.conversation_id JOIN contacts k ON k.id=cv.contact_id
  WHERE r.id=$1 AND r.status='running' AND cv.business_phone_number_id=$2 AND cv.channel='agent'
    AND t.source='webhook' AND t.direction='inbound' AND t.type IN ('text','audio')`;

export const currentWikiVersions = `ARRAY(SELECT id FROM (${published}) pages)`;

export async function readBossWiki(runId:string, sender:string, messages:string[]) {
  if (messages.length !== 1) return null;
  const question = messages[0].trim();
  const terms = wikiTerms(question);
  if (!terms.length) return null;
  const phone = config.channels.agent?.phoneNumberId;
  if (!phone) return null;
  const {rows} = await pool.query<{
    id:string; source_id:string; title:string; body:string; time:string;
  }>(`WITH authorized AS (
       SELECT r.conversation_id,t.created_at,t.id AS trigger ${authorizedRun} AND k.wa_id=$3
     ), relevant AS (
       SELECT pages.*, (SELECT sum(CASE WHEN strpos(lower(title),term)>0 THEN 3
         WHEN strpos(lower(body),term)>0 THEN 1 ELSE 0 END) FROM unnest($4::text[]) term) AS score
       FROM authorized r CROSS JOIN LATERAL (${published}) pages
       WHERE pages.created_at<=r.created_at AND pages.source_id<r.trigger
     )
     SELECT id,source_id,title,body,to_char(created_at AT TIME ZONE 'Asia/Hong_Kong','YYYY-MM-DD HH24:MI') AS time
     FROM relevant WHERE score>0 ORDER BY score DESC,id DESC LIMIT 3`,
    [runId,phone,sender,terms]);
  const context = wikiContext("Private published notes",rows.map(row=>({
    ref:"B:"+row.source_id,time:row.time,speaker:"Boss wiki",kind:"published",
    topics:[redactSensitive(row.title)],excerpt:excerpt(row.body,terms),
  })),Math.min(1250,Math.floor(config.agent.contextWindowTokens*0.08)),2400);
  if (!context) return null;
  const versions = rows.map(row=>row.id);
  const authorize = async () => {
    const result = await pool.query(`SELECT 1 ${authorizedRun} AND k.wa_id=$3
      AND $4::bigint[] <@ ${currentWikiVersions}`,[runId,phone,sender,versions]);
    return result.rowCount === 1;
  };
  return {context,versions,authorize};
}

export async function createNote(runId:string,sender:string,input:string,body:string) {
  if(!body.trim() || body.length>2000 || !input.includes(body) || redactSensitive(input)!==input ||
    /[\r\n@]|\[.*REMOVED\]|password|passcode|login|密[碼码]|[驗验][證证][碼码]/iu.test(body)) return false;
  const result=await pool.query(
    `WITH owner AS (
       SELECT r.conversation_id,t.id,(SELECT created_at FROM boss_numbers WHERE wa_id=k.wa_id) AS created_at
       ${authorizedRun}
       AND EXISTS (SELECT 1 FROM boss_numbers b WHERE b.wa_id=k.wa_id AND b.created_at<=t.created_at)
       AND t.type='text' AND k.wa_id=$3 AND btrim(t.text_body)=$4
     ), page AS (
       INSERT INTO wiki_pages(conversation_id,granted_at,title)
       SELECT conversation_id,created_at,'Company profile' FROM owner
       ON CONFLICT (conversation_id,granted_at,lower(title)) DO UPDATE SET title=wiki_pages.title
       RETURNING id
     )
     INSERT INTO wiki_versions(page_id,source_id,body,state,author)
     SELECT page.id,owner.id,$5,'draft','boss' FROM page CROSS JOIN owner
     ON CONFLICT DO NOTHING`,[runId,config.channels.agent?.phoneNumberId,sender,input,body]);
  return result.rowCount===1;
}
