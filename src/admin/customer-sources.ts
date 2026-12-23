import express from "express";
import { pool } from "../db.ts";
import { config } from "../config.ts";
import { requireXhr } from "./request.ts";
import { verifiedCustomer } from "../customer/store.ts";
import { sources,validAddress,type Snapshot } from "../customer/sources.ts";

export const customerSources=express.Router();
const route="/chats/:id/sources";
const validId=(s:string)=>/^[1-9]\d{0,17}$/u.test(s);
const uuid=(s:unknown)=>typeof s==="string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(s);

customerSources.get(route,async(req,res)=>{
  if (!validId(req.params.id)) return res.sendStatus(400);
  const {rows:[row]}=await pool.query(`SELECT g.generation,lower(g.email) AS own,l.link_id,l.email,l.checked_at,l.snapshot
    FROM customer_directory d
    LEFT JOIN google_account g ON g.id=1 AND nullif(g.refresh_token,'') IS NOT NULL
    LEFT JOIN customer_google l ON l.chat_id=d.chat_id AND l.phone=d.phone AND l.generation=g.generation
    WHERE ${verifiedCustomer} AND d.chat_id=$1`,[req.params.id]);
  if (!row) return res.sendStatus(404);
  const snapshot:Snapshot=row.snapshot ?? {};
  res.json({account:row.generation,enabled:Boolean(row.own && validAddress(row.own) && config.agent.humanHistoryLimit>0),
    link:row.link_id,email:row.email,checked:row.checked_at,
    sources:sources.map(name=>({name,count:snapshot[name]?.records.length ?? null,limited:snapshot[name]?.limited ?? false}))});
});

customerSources.post(route,express.json({limit:"2kb"}),async(req,res)=>{
  if (!requireXhr(req,res)) return;
  const {action,account,link,email:raw}=req.body ?? {};
  if (!validId(req.params.id) || !uuid(account)) return res.sendStatus(400);
  const params=[req.params.id,account];
  const connected=`${verifiedCustomer} AND d.chat_id=$1 AND g.generation=$2 AND nullif(g.refresh_token,'') IS NOT NULL`;
  const conflict=()=>res.status(409).json({error:"The customer or Google connection changed. Reopen the customer wiki."});
  if (action==="unlink" && uuid(link)) {
    const removed=await pool.query(`DELETE FROM customer_google l USING customer_directory d, google_account g
      WHERE ${connected} AND l.chat_id=d.chat_id AND l.phone=d.phone AND l.generation=g.generation AND l.link_id=$3`,[...params,link]);
    return removed.rowCount ? res.json({removed:true}) : conflict();
  }
  if (action!=="link" || typeof raw!=="string" || !validAddress(raw.trim().toLowerCase())) {
    return res.status(400).json({error:"Enter one verified customer email address."});
  }
  if (!(config.agent.humanHistoryLimit>0)) return res.status(409).json({error:"Customer search is off."});
  const email=raw.trim().toLowerCase();
  try {
    const result=await pool.query(`INSERT INTO customer_google(chat_id,phone,generation,email)
      SELECT d.chat_id,d.phone,g.generation,$3 FROM customer_directory d,google_account g
      WHERE ${connected} AND lower(g.email)<>$3 AND g.email<>'' ON CONFLICT DO NOTHING`,[...params,email]);
    if (!result.rowCount) return res.status(409).json({error:"Check the customer and account. Use a unique address different from the connected mailbox."});
    res.status(201).json({linked:true});
  } catch (e) {
    if ((e as {code?:string}).code==="23503") return conflict();
    throw e;
  }
});
