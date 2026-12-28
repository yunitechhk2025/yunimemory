import {appendFile,readFile,writeFile,rm} from "node:fs/promises";
import {compare} from "./pair.ts";

const folder="data/qa/online/";
const load=async(name:string)=>JSON.parse(await readFile(folder+name+".json","utf8"));
await rm(folder+"comparison.json",{force:true});
const pair=compare(await load("flash"),await load("control"));
await writeFile(folder+"comparison.json",JSON.stringify(pair,null,2));
const table=["| Planner | Matched | Mismatch | Unverified | HTTP | HTTP p50 ms | Wait ms | Total ms | List USD (known tokens) |",
  "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
  ...[pair.flash,pair.hydrogen].map(r=>
    "| "+[r.model,r.matched,r.different,r.unverified,r.attempts,r.httpP50Ms??"unknown",r.waitingMs,r.elapsedMs,r.measuredListUsd?.toFixed(6)??"unknown"].join(" | ")+" |")
].join("\n");
console.log(table);
if(process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,table+"\n");
