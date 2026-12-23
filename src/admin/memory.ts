import express from "express";
import {pool} from "../db.ts";
import {config} from "../config.ts";
import {requireXhr} from "./request.ts";
import {decide,record,writeAnswer} from "../intelligence/model.ts";
import {redactSensitive} from "../sensitive.ts";
import {languages, type Language} from "../language.ts";

export const memory=express.Router();
memory.get("/",async (_req,res)=>{
  const {rows:[counts]}=await pool.query(
    `WITH active AS (
       SELECT cv.id,b.created_at AS epoch FROM conversations cv JOIN contacts c ON c.id=cv.contact_id JOIN boss_numbers b ON b.wa_id=c.wa_id
       WHERE cv.channel='agent' AND cv.business_phone_number_id=$1
     )
     SELECT (SELECT count(*)::int FROM yuni_reports j JOIN boss_numbers b ON b.wa_id=j.owner AND b.created_at=j.owner_since AND b.archive_grant=j.grant_id JOIN active a ON a.id=j.conversation_id WHERE j.enabled) AS reports,
       (SELECT count(*)::int FROM agent_runs r JOIN active a ON a.id=r.conversation_id WHERE r.ai_owner_since=a.epoch AND r.ai_route IS NOT NULL AND r.created_at>now()-interval '30 days') AS turns,
       (SELECT count(*)::int FROM boss_rules r JOIN boss_numbers b ON b.wa_id=r.boss_wa_id AND r.created_at>=b.created_at) AS rules,
       (SELECT count(*)::int FROM reply_preferences p JOIN active a ON a.id=p.conversation_id JOIN messages m ON m.id=p.last_trigger AND m.created_at>=a.epoch,
          jsonb_each(p.preferences) x WHERE p.boss AND NOT p.paused AND x.value ? 'active') AS preferences,
       (SELECT count(*)::int FROM feedback_jobs j JOIN agent_runs r ON r.id=j.run_id JOIN active a ON a.id=r.conversation_id
          WHERE j.boss AND r.created_at>=a.epoch AND j.outcome='negative' AND j.created_at>now()-interval '30 days') + (SELECT count(*)::int FROM agent_runs r JOIN active a ON r.conversation_id=a.id AND r.ai_owner_since=a.epoch WHERE r.ai_route='repeat' AND r.status='replied' AND r.created_at>now()-interval '30 days') AS corrections`,
    [config.channels.agent?.phoneNumberId]);
  const {rows:history}=await pool.query(
    `SELECT (h.created_at AT TIME ZONE 'Asia/Hong_Kong')::date::text AS day,
      count(*) FILTER(WHERE before_rule IS NULL)::int AS added,
      count(*) FILTER(WHERE after_rule IS NOT NULL AND before_rule IS NOT NULL)::int AS edited,
      count(*) FILTER(WHERE after_rule IS NULL)::int AS removed,
      count(*) FILTER(WHERE undone)::int AS undone
     FROM boss_rule_history h JOIN boss_numbers b ON b.wa_id=h.boss_wa_id AND b.created_at=h.owner_since
     JOIN conversations cv ON cv.id=h.conversation_id AND cv.channel='agent' AND cv.business_phone_number_id=$1
     WHERE h.created_at>now()-interval '30 days' GROUP BY 1 ORDER BY 1 DESC LIMIT 7`,[config.channels.agent?.phoneNumberId]);
  res.json({...counts,history});
});

memory.post("/preview",express.json({limit:"32kb"}),async (req,res)=>{
  if (!requireXhr(req,res)) return;
  const {previous,current,question}=req.body ?? {};
  if (Object.keys(req.body ?? {}).some(key=>!["previous","current","question"].includes(key)) ||
      ![previous,current,question ?? ""].every(v=>typeof v==="string" && v.length<=400) || !current.trim()) {
    res.status(400).json({error:"Enter a confirmation and use up to 400 characters per field."});
    return;
  }
  const allow=async()=>Boolean(config.adminPassword);
  const input={previous:redactSensitive(previous),current:redactSensitive(current)};
  try {
    const result=await decide("memory preview",
      'Evaluate an isolated fictional preference. Return {"rule":null,"language":"english"} or a verbatim lasting rule explicitly requested by current, in the appropriate language. For an explicit reference use previous. Reject temporary or quoted instructions. No actions.',
      input,allow,v=>record(v) && (v.rule===null || (typeof v.rule==="string" && v.rule.trim() &&
        (input.current.includes(v.rule)||input.previous.includes(v.rule)))) ? v:undefined);
    const rule=result.rule;
    if(typeof rule!=="string" || !question?.trim()){res.json({rule});return}
    const reply=await writeAnswer({question:redactSensitive(question),language:languages.includes(result.language as Language)?result.language as Language:"english",
      preferences:[rule],purpose:"Fictional preview",facts:{actionsAllowed:false,recordsAvailable:false}},allow);
    res.json({rule,reply});
  }catch{res.status(503).json({error:"Memory preview unavailable."})}
});
