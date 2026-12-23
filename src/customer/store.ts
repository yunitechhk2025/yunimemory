import { pool } from "../db.ts";
import { config } from "../config.ts";
import { numberADigits,numberASession } from "../number-a.ts";
import { collectSources, sources, type Snapshot } from "./sources.ts";

export const directory = `customer_directory d
  JOIN google_account g ON g.id=1 AND nullif(g.refresh_token,'') IS NOT NULL
  JOIN customer_google l ON l.chat_id=d.chat_id AND l.phone=d.phone AND l.generation=g.generation`;
export const verifiedCustomer = `d.session_id='${numberASession}' AND d.business_phone='${numberADigits}'`;
export const fresh = `l.checked_at>now()-interval '35 minutes'`;
export const activeRevision = `SELECT l.revision FROM ${directory} WHERE ${verifiedCustomer} AND ${fresh}`;

export async function syncNextCustomer() {
  if (!config.linked || config.archiveId!==numberASession || !(config.agent.humanHistoryLimit>0)) return false;
  const {rows:[row]}=await pool.query(`
    WITH task AS (SELECT l.link_id,lower(g.email) AS own FROM ${directory}
      WHERE ${verifiedCustomer} AND l.due_at<=now() AND (l.lease_until IS NULL OR l.lease_until<now())
      ORDER BY l.due_at FOR UPDATE OF l SKIP LOCKED LIMIT 1)
    UPDATE customer_google SET lease=gen_random_uuid(),lease_until=now()+interval '2 minutes'
    FROM task WHERE customer_google.link_id=task.link_id
    RETURNING task.own,customer_google.email,customer_google.generation,customer_google.lease`);
  if (!row) return false;
  const validLease=`${verifiedCustomer} AND l.lease=$1 AND l.lease_until>now()`;
  const current=async ()=>Boolean((await pool.query(`SELECT 1 FROM ${directory} WHERE ${validLease}`,[row.lease])).rowCount);
  const snapshot:Snapshot=await collectSources(row.generation,row.email,row.own,current).catch(()=>({}));
  const failed=sources.some(name=>!snapshot[name]);
  const saved=await pool.query(`UPDATE customer_google x
    SET snapshot=$2,checked_at=now(),revision=gen_random_uuid(),lease=NULL,lease_until=NULL,
        due_at=now()+make_interval(mins=>$3)
    FROM ${directory} WHERE ${validLease} AND x.lease=l.lease AND x.link_id=l.link_id`,
    [row.lease,snapshot,failed?5:15]);
  return saved.rowCount===1;
}

let syncing=false;
let pollAfter=0;
export function scheduleCustomerSync() {
  if (syncing || Date.now()<pollAfter || !config.linked) return;
  syncing=true;
  void syncNextCustomer().catch(()=>console.error("Customer sync failed")).finally(()=>{
    pollAfter=Date.now()+4000;
    syncing=false;
  });
}
