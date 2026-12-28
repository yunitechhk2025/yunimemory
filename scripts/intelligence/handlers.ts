import assert from "node:assert/strict";
import {mkdir,writeFile} from "node:fs/promises";
import {pool} from "../../src/db.ts";
import {scenarios,type Scenario} from "./cases.ts";
import {range} from "./score.ts";
import {fixture,people} from "../fictional-archive.ts";

type Path="admin"|"boss"|"disabled";
type Result={facts:Record<string,any>;reply:string;focus?:string};
type Run=(path:Path,question:string,plan:Record<string,unknown>,token?:string)=>Promise<Result>;
const today="2024-03-06";
function evaluate(row:Scenario,path:Path,result:Result){
  const {facts:f,reply}=result;
  const {focus,expected:e}=row;
  assert.doesNotMatch(reply,/HIDDEN_GROUP|FORBIDDEN|PRIVATE_CANARY|\{C\d+\}/);
  if(path==="disabled"){
    assert.equal(f.customerSearchAllowed,false);
    assert.match(reply,/DENIED/);
    assert.equal(f.contact,undefined);
    assert.equal(f.linked,undefined);
    return "Access denied";
  }
  if(e.action==="workspace" || e.action==="schedule"){
    assert.equal(f.changed,false);
    if(path==="admin") assert.equal(f.readOnlyPreview,true);
    else if(e.action==="schedule"){
      assert.equal(f.askToConfirm,true);
      assert.equal(f.proposal.minute,e.minute);
      assert.equal(f.proposal.filter,"waiting");
      return "Confirm before scheduling";
    }else assert.equal(f.available,false);
    return path==="admin"?"Read-only preview":"Disconnected · no write";
  }
  if(e.action==="chat" || e.action==="capability"){
    assert.equal(f.changesMade,false);
    assert.equal(f.currentRecordsRetrieved,false);
    assert.equal(f.readOnlyPreview,path==="admin");
    assert.equal(f.customerArchiveReadOnly,true);
    return "No retrieval or write";
  }
  const dates=e.day?range(e.day,today):undefined;
  if(dates) assert.deepEqual(f.period,{start:dates[0],end:dates[1]});
  const inside=(at:string)=>!dates || at>=dates[0] && at.slice(0,10)<=dates[1];
  if(e.action==="contact"){
    const name=e.target??(focus && "label" in focus?focus.label:"");
    if(!people.includes(name)){
      assert.equal(f.unresolvedIndividual,true);
      assert.equal(f.askForOneIdentifier,true);
      assert.match(reply,/CLARIFY/);
      return "Unresolved · ask for ID";
    }
    assert.ok(reply.includes(name+" …"));
    assert.equal(f.contact,"{C1}");
    if(e.topic) assert.equal(f.topic,e.topic);
    if(["messages","latest","chat"].includes(f.topic)){
      const inputs=fixture.filter(([n,at,out])=>n===name && inside(at) && (!out || f.topic==="chat"))
        .sort((a,b)=>b[1].localeCompare(a[1])).slice(0,f.topic==="latest"?1:8);
      assert.deepEqual(f.messages.map((m:{hkt:string;speaker:string})=>[m.hkt,m.speaker]),
        inputs.map(([,at,out])=>[at,out?"outbound":"inbound"]));
      return name+" · "+inputs.length+" records";
    }
    const wanted=row.category==="Sources" && path==="boss" && !e.whatsappOnly ?
      e.sources??["Gmail","Drive","Calendar"]:[];
    const linked:string[]=f.linked??[];
    assert.equal(linked.length,wanted.length);
    wanted.forEach((source,i)=>assert.ok(linked[i].includes(source+"-"+name+"-fixture")));
    return name+" · "+["WhatsApp",...wanted].join(" + ");
  }
  assert.equal(f.report,e.report);
  assert.deepEqual(f.criteria,[e.filter??"all"]);
  const period=dates!;
  const length=(Date.parse(period[1])-Date.parse(period[0]))+86400000;
  const groups=people.map(name=>{
    const all=fixture.filter(([n])=>n===name);
    const now=all.filter(([,at])=>inside(at));
    const previous=all.filter(([,at])=>at<period[0] && Date.parse(at.slice(0,10))>=Date.parse(period[0])-length);
    const incoming=now.some(r=>!r[2]),outgoing=now.some(r=>r[2]);
    const match=e.report==="risk"?previous.length>now.length:e.filter==="both"?incoming&&outgoing:
      e.filter==="outbound"?outgoing:e.filter==="inbound"?incoming:now.length>0;
    return {name,n:now.length,match};
  }).filter(x=>x.match);
  assert.equal(f.totalContacts,groups.length);
  assert.equal(f.messages,groups.reduce((sum,x)=>sum+x.n,0));
  if(e.report==="volume" && groups.length){
    const high=Math.max(...groups.map(x=>x.n));
    const leaders=groups.filter(x=>x.n===high);
    assert.equal(f.tiedAtTop,leaders.length);
    for(const x of leaders.slice(0,3)) assert.ok(reply.includes(x.name+" …"),"missing tied leader "+x.name);
  }
  if(e.report==="list"){
    assert.equal(f.shown,groups.length);
    for(const x of groups) assert.ok(reply.includes(x.name+" …"));
  }
  return f.totalContacts+" contacts · "+f.messages+" messages";
}

async function seedLinks(){
  await pool.query("INSERT INTO google_account(client_id,client_secret,email,refresh_token) VALUES ('fixture','fixture','team@example.org','fixture')");
  for(const name of people){
    const snapshot=Object.fromEntries(["Gmail","Drive","Calendar"].map(source=>[source,{limited:false,records:[
      {id:"1",at:"2024-03-05T11:22:00Z",label:"Sample",text:source+"-"+name+"-fixture"}]}]));
    await pool.query(`INSERT INTO customer_google(chat_id,phone,generation,email,snapshot,checked_at)
      SELECT d.chat_id,d.phone,g.generation,lower(d.saved_name)||'@example.org',$2,now()
      FROM customer_directory d CROSS JOIN google_account g WHERE d.saved_name=$1`,[name,snapshot]);
  }
}
export async function handlerBenchmark(run:Run){
  const results=[];
  let linked=false;
  for(const row of scenarios()){
    const {question,focus,category,id}=row;
    if(category==="Sources" && !linked){await seedLinks();linked=true}
    if(category==="Tools" && linked){await pool.query("DELETE FROM google_account");linked=false}
    const {day,...goal}=row.expected;
    const plan={...goal,period:day && (Number(day)||day),quote:goal.write?question:undefined};
    const paths:Partial<Record<Path,string>>={};
    for(const path of (category==="Permissions"?["admin","boss","disabled"]:["admin","boss"]) as Path[]){
      try{
        let token:string|undefined;
        if(focus){
          const group="kind" in focus;
          const setup=group?{action:"customers",report:focus.report,filter:focus.filter}:
            {action:"contact",target:"label" in focus?focus.label:"",topic:"messages",whatsappOnly:true};
          const initial=await run(path,group?"Show the customer report for "+focus.report+" / "+focus.filter:
            "Show WhatsApp messages from "+setup.target,setup);
          token=initial.focus;
          if(path==="admin") assert.ok(token);
        }
        const input=focus?{action:goal.action,previous:true,periodOnly:true,period:plan.period}:plan;
        const actual=await run(path,question,input,token);
        paths[path]=evaluate(row,path,actual);
      }catch(error){
        paths[path]="FAILED";
        console.error("Benchmark",id,path,error instanceof Error?error.message.slice(0,170):"failed");
      }
    }
    results.push({id,paths,passed:!Object.values(paths).includes("FAILED")});
  }
  assert.equal((await pool.query("SELECT * FROM yuni_reports")).rowCount,0);
  await mkdir("data/qa",{recursive:true});
  await writeFile("data/qa/intelligence-handlers.json",JSON.stringify(results));
  console.log("Intelligence handlers",results.filter(r=>r.passed).length,"/",results.length);
  assert.ok(results.every(r=>r.passed));
}
