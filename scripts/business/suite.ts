import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

export function businessSuite(name:string){
  assert.ok(name==="original" || name==="unseen");
  const read=(file:string)=>readFileSync(new URL(file,import.meta.url),"utf8");
  const original=name==="original";
  const rows:[string,string,string[],boolean?][]=JSON.parse(read(original?"archive.json":"unseen.json"));
  const archive=rows.map(([saved,profile,messages,group],i)=>({
    phone:String(12025550100+i),name:saved,profile,group:!!group,
    messages:messages.map(line=>{
      assert.match(line,/^\d{2} \d{2}:\d{2} [CS] .+/u);
      return {stamp:"2026-12-"+line.slice(0,8)+":00",team:line[9]==="S",text:line.slice(11)};
    })
  }));
  const tasks=read(original?"tasks.txt":"unseen.txt").trim().split("\n").map((line,i)=>
    line.split("||").map((pair,turn)=>{
      const [question,answer,...extra]=pair.split("|");
      assert.ok(question && answer && !extra.length);
      return {question,answer,revoked:i===99 || i===98 && turn===1};
    }));
  assert.equal(tasks.length,100);
  return {name,archive,tasks};
}
