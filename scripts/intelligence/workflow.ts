import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdir,writeFile} from "node:fs/promises";
import {Annotation,Command,END,interrupt,START,StateGraph} from "@langchain/langgraph";
import {PostgresSaver} from "@langchain/langgraph-checkpoint-postgres";
import pg from "pg";
import {scenarios} from "./cases.ts";

const db=new URL(process.env.DATABASE_URL??"");
assert.equal(db.hostname,"127.0.0.1");
assert.equal(db.search,"");
assert.match(db.pathname,/^\/yuni_workflow_test_[a-f0-9]{12}$/);
const sql=new pg.Pool({connectionString:db.href});
const saver=PostgresSaver.fromConnString(db.href);
const state=Annotation.Root({task:Annotation<string>(),approved:Annotation<boolean>()});
const tools=scenarios().filter(s=>s.category==="Tools");
const owner={tenant:"example",boss:"A",conversation:"one",epoch:1,grant:"active"};
type Caller=typeof owner;
const scope=(id:string,c:Caller)=>[id,c.tenant,c.boss,c.conversation,c.epoch,c.grant];
const match="id=$1 AND tenant=$2 AND boss=$3 AND conversation=$4 AND epoch=$5 AND permission=$6 AND enabled";
async function authorized(id:string,c:Caller){
  return (await sql.query("SELECT 1 FROM demo_jobs WHERE "+match,scope(id,c))).rowCount===1;
}
async function finish(id:string,c:Caller){
  await sql.query("INSERT INTO demo_receipts SELECT id FROM demo_jobs WHERE "+match+" ON CONFLICT DO NOTHING",scope(id,c));
}
function build(caller:Caller){
  return new StateGraph(state)
    .addNode("review",({task})=>({approved:interrupt({task})===true}))
    .addNode("apply",async({task,approved})=>{
      if(approved) await finish(task,caller);
      return {approved};
    })
    .addEdge(START,"review").addEdge("review","apply").addEdge("apply",END)
    .compile({checkpointer:saver});
}
const rows=[];
try{
  await saver.setup();
  await sql.query(`CREATE TABLE demo_jobs(id uuid PRIMARY KEY,tenant text,boss text,conversation text,epoch int,permission text,enabled boolean DEFAULT true);
    CREATE TABLE demo_receipts(id uuid PRIMARY KEY REFERENCES demo_jobs(id))`);
  for(const mode of ["Native","LangGraph","Hybrid"]){
    for(const [index,row] of tools.entries()){
      const id=randomUUID(),start=performance.now();
      const scheduled=row.expected.action==="schedule";
      const graph=mode==="LangGraph" || mode==="Hybrid" && scheduled;
      const trial=["approve","decline","revoked","other boss","other tenant","other chat","new owner","new grant","replay","approve"][Math.floor(index/5)];
      const caller={...owner};
      await sql.query("INSERT INTO demo_jobs(id,tenant,boss,conversation,epoch,permission) VALUES ($1,$2,$3,$4,$5,$6)",scope(id,owner));
      const receipts=async()=> (await sql.query("SELECT id FROM demo_receipts WHERE id=$1",[id])).rowCount;
      const cfg={configurable:{thread_id:id}};
      if(graph){
        const result=await build(owner).invoke({task:id,approved:false},cfg);
        assert.ok("__interrupt__" in result && Array.isArray(result.__interrupt__) && result.__interrupt__.length);
      }
      assert.equal(await receipts(),0);
      if(trial==="revoked") await sql.query("UPDATE demo_jobs SET enabled=false WHERE id=$1",[id]);
      if(trial==="other boss") caller.boss="B";
      if(trial==="other tenant") caller.tenant="other";
      if(trial==="other chat") caller.conversation="two";
      if(trial==="new owner") caller.epoch++;
      if(trial==="new grant") caller.grant="new";
      const resume=async()=>{
        if(!await authorized(id,caller)) return;
        if(graph){
          const app=build(caller);
          const pending=await app.getState(cfg);
          if(pending.values.task!==id || !pending.next.includes("review")) return;
          await app.invoke(new Command({resume:trial!=="decline"}),cfg);
        }else if(trial!=="decline") await finish(id,caller);
      };
      await resume();
      if(trial==="replay") await resume();
      const actual=await receipts();
      const expected=Number(trial==="approve" || trial==="replay");
      rows.push({id:row.id,mode,trial,graph,actual,expected,ms:Math.round((performance.now()-start)*100)/100});
      assert.equal(actual,expected,mode+" "+row.id);
    }
  }
  await mkdir("data/qa",{recursive:true});
  await writeFile("data/qa/customer-qa.workflows.json",JSON.stringify(rows));
  console.log(rows.length,"isolated workflow controls passed");
}finally{await saver.end();await sql.end()}
