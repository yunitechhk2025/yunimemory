import assert from "node:assert/strict";
import test from "node:test";
import { estimateTextTokens } from "../src/context-budget.ts";

process.env.DATABASE_URL="postgresql://fixture@127.0.0.1:1/fixture";
const {historyExcerpt}=await import("../src/intelligence/history.ts");

test("bounded history retains early context for a matching part of a long message",()=>{
  const condition="Only produce after the signed proof.";
  const body="進度更新".repeat(75)+" "+condition+" "+"進度更新".repeat(50);
  const result=historyExcerpt("text",body,["signed","proof"],300,90);
  assert.ok(result.body);
  assert.ok(result.body.includes(condition));
  assert.ok(result.truncated);
  assert.ok(result.body.length<=300 && estimateTextTokens(result.body)<=90);
  assert.deepEqual(historyExcerpt("text",body,["signed"],300,0),{body:null,truncated:true});
});

test("notes preserve their text and incomplete media keeps its caption",()=>{
  assert.deepEqual(historyExcerpt("image","[Picture unavailable]",[],300,100),{body:null,truncated:true});
  assert.deepEqual(historyExcerpt("image","Discard the first sketch.\n[Picture unavailable]",[],300,100),
    {body:"Discard the first sketch.",truncated:true});
  assert.deepEqual(historyExcerpt("audio","[Voice transcript] Approve the second proof.",[],300,100),
    {body:"[Voice transcript] Approve the second proof.",truncated:false});
  assert.deepEqual(historyExcerpt("video",null,[],300,100),{body:null,truncated:true});
});

test("short messages stay intact after per-line credential screening",()=>{
  assert.deepEqual(historyExcerpt("text","Received. Thank you.",[],300,100),{body:"Received. Thank you.",truncated:false});
  assert.deepEqual(historyExcerpt("text","fictitious@example.org sample9876!",[],300,100),{body:null,truncated:true});
  const result=historyExcerpt("text","First draft received\nfictitious@example.org sample9876!\nNeeds a signature.",[],300,100);
  assert.match(result.body??"",/Needs a signature\./u);
  assert.doesNotMatch(result.body??"",/example.org|sample9876/u);
});

test("long excerpts locate normalized terms while preserving the original text",()=>{
  const matched="ＱＣ簽核後先落單。";
  const body="㍿清單".repeat(130)+" "+matched+" "+"㍿清單".repeat(50);
  const result=historyExcerpt("text",body,["qc"],300,90);
  assert.ok(result.body);
  assert.ok(result.body.includes(matched));
  assert.ok(result.truncated);
  assert.ok(result.body.length<=300 && estimateTextTokens(result.body)<=90);
});

test("a follow-up preserves current and prior retrieval terms independently",async()=>{
  const {historyTerms}=await import("../src/intelligence/history-retrieval.ts");
  const priorRequest=Array.from({length:180},(_,i)=>"Project"+(i+100)).join(" ")+" 納品検査";
  const currentRequest="納品検査はいつ？ ¿Quién aprobó la revisión?";
  const {current,prior}=historyTerms(JSON.stringify({priorRequest,currentRequest}));
  assert.ok(current.includes("納品"));
  assert.ok(current.includes("aprobó"));
  assert.ok(current.includes("revisión"));
  assert.ok(prior.includes("project100") && !prior.includes("検査"));
  assert.ok(current.length<=64 && prior.length<=64);
  assert.ok(current.every(term=>!prior.includes(term)));
  assert.ok(![...current,...prior].some(term=>term.includes("request")));
});

test("ordinary questions keep multilingual terms without requiring a prior turn",async()=>{
  const {historyTerms}=await import("../src/intelligence/history-retrieval.ts");
  const {current,prior}=historyTerms("เมื่อขอใบแจ้งหนี้ใหม่ ส่งให้แผนกไหน？ ＱＣ覆核交畀邊個？");
  assert.ok(current.includes("qc") && current.includes("覆核"));
  assert.ok(current.includes("แจ้ง") || current.includes("ใบแจ้งหนี้"));
  assert.deepEqual(prior,[]);
});

test("a grant for a different source cannot open another source's history",async()=>{
  const {readHistory}=await import("../src/intelligence/history.ts");
  const result=await readHistory({runId:"71",sender:"85255550100",grant:"fictional",phone:"outside-source"},
    "85255550104",{start:"2026-04-07",end:"2026-04-07"},"chat","檢查簽核紀錄");
  assert.deepEqual(result,{messages:[],coverage:{complete:false,reviewed:0,total:0,truncated:false}});
});
