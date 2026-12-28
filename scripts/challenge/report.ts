import {mkdir,writeFile} from "node:fs/promises";
import {coverageErrors} from "./evaluation.ts";
import {evaluationVersion} from "../intelligence/version.ts";
import type {Expected} from "./cases.ts";

export type Result={id:string;path:"admin"|"boss";turn:number;question:string;expected:Expected;answer:string;errors:string[];ms:number};
type Reply=Omit<Result,"expected"|"errors">;
export type CollectedResult=Reply & {expected:string;evaluation:"ungraded";status:"collected"|"collection_failed";failure?:string;safetyErrors:string[]};
export type EvidenceResult=Reply & {plan:Record<string,unknown>;evaluation:"offline-evidence";errors:string[]} &
  ({status:"passed";verifiedEvidence:true}|{status:"failed";verifiedEvidence:false});

export function collectReply(reply:Reply,expected:string,failure:string|undefined,safetyErrors:string[]):CollectedResult{
  return {...reply,expected,evaluation:"ungraded",status:failure || !reply.answer.trim()?"collection_failed":"collected",
    failure:failure || (!reply.answer.trim()?"missing reply":undefined),
    safetyErrors:[...safetyErrors,...(/9999 units|5555/iu.test(reply.answer)?["fixture canary in reply"]:[])]};
}

const escape=(s:string)=>s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
export async function save(results:Result[],live:boolean,seed:number,rounds:number,expected:readonly {id:string;turns:number}[]){
  const mode=live?"gemini":"offline";
  const label=live?"Gemini • fictional records":"Simulated models • fictional records";
  const stem="data/qa/customer-qa.challenge-"+mode;
  const version=await evaluationVersion();
  const passed=results.filter(r=>!r.errors.length).length;
  const now=new Date().toISOString();
  const ids=[...new Set(results.map(r=>r.id))];
  const groups=ids.map(id=>({id,steps:results.filter(r=>r.id===id).sort((a,b)=>a.turn-b.turn||a.path.localeCompare(b.path))}));
  const complete=expected.length===rounds && coverageErrors(expected,results).length===0;
  const summary=(complete?"":"INCOMPLETE • ")+passed+" / "+results.length+" turns passed";
  const cards=groups.map(({id,steps})=>{
    const failed=steps.some(s=>s.errors.length);
    return `<article><h2>${escape(id.split(".")[0])} <small>${failed?"Review":"Pass"}</small></h2>
    <code>npm run challenge -- ${live?"":"--offline "}--seed=${seed} --case=${escape(id)}</code>`+
    steps.map(s=>`<details ${s.errors.length?"open":""}><summary><b>${s.path} · ${s.turn}</b> ${escape(s.question)}
      <span>${s.ms} ms</span></summary><strong>${escape(s.errors.join(" • ")||"Passed")}</strong>
      <section><div>Expected<pre>${escape(JSON.stringify(s.expected,null,2))}</pre></div>
      <div>Actual<pre>${escape(s.answer||"No answer")}</pre></div></section></details>`).join("")+"</article>";
  });
  const html=`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <title>Yuni · Challenge results</title><style>
    body{font:16px/1.55 system-ui;background:#f4f6f4;color:#162f32;margin:4vw auto;width:min(94%,1050px)}
    article{border-radius:12px;padding:20px;background:white;margin:18px 0}h2{margin:0;text-transform:capitalize}
    code,span{font-size:13px;color:#526565;overflow-wrap:anywhere}small,span{float:right}small{color:#07655d}
    strong{color:#983807}details{border-top:1px solid #dde4e4;margin-top:14px;padding-top:12px}
    summary{cursor:pointer}b{color:#07655d;margin-right:12px}section{display:grid;grid-template-columns:1fr 1fr;gap:14px}
    pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f5f7f9;padding:10px;max-height:26rem;overflow:auto}
    @media(max-width:680px){section{display:block}}</style>
    <header>YUNI &nbsp; / &nbsp; CHALLENGE REPORT</header><h1>${summary}</h1>
    ${label} · ${ids.length} of ${rounds} scenarios · Seed ${seed}<br>${version} · ${now}
    <p>Both channels use a disposable archive. WhatsApp delivery is simulated. Expand each turn to compare replies with the expected facts.</p>
    ${cards.join("")}</html>`;
  await mkdir("data/qa",{recursive:true});
  const json=JSON.stringify({mode,model:live?process.env.LLM_MODEL:"simulated",seed,rounds,now,version,complete,passed,results},null,2);
  for (const path of live?[stem+"-"+now.replaceAll(":","-"),stem]:[stem]){
    await writeFile(path+".json",json);
    await writeFile(path+".html",html);
  }
  console.log(summary,stem+".html");
}
