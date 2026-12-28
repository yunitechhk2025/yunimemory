import {checkTurnScenarios} from "./turn-scenarios.ts";
import {handlerBenchmark} from "./intelligence/handlers.ts";
import {decode} from "../src/intelligence/model.ts";
import {writeFile} from "node:fs/promises";
import assert from "node:assert/strict";
import {mock} from "node:test";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {createApp} from "../src/app.ts";
import {config} from "../src/config.ts";
import {pool,applySchema} from "../src/db.ts";
import {numberASession,numberADigits} from "../src/number-a.ts";
import {replyToAgentConversations} from "../src/conversation/agent.ts";
import {approveWrite} from "../src/intelligence/orchestrator.ts";
import {runReports} from "../src/intelligence/monitor.ts";
import {planScenarios} from "./plan-scenarios.ts";
import {activityScenarios} from "./activity-scenarios.ts";
import {customerScenarios,directory} from "./customer-scenarios.ts";
import {exportQA,type QA} from "./export-qa.ts";
import {fixture,people,expected,periods} from "./fictional-archive.ts";
import {hongKongNow} from "../src/hk-time.ts";

const db=new URL(config.databaseUrl);
assert.equal(db.hostname,"127.0.0.1");
assert.match(db.pathname,/^\/yuni_ai_test_[a-f0-9]{12}$/);
assert.equal(config.channels.agent?.phoneNumberId,"learning-test");
const boss="85290001111",other="85290002222";
const original=globalThis.fetch;
const deliveries:{to:string;body:string}[]=[];
let current:Record<string,unknown>={};
let facts:any,fail=false,revoke=false,wrong=false,approved=true;
let wrote=0,reviewed=0;
let fault="",discussionFault="";
const limits:number[]=[];
let prior:any,plannerInput:any,writerInput:any;
let unsupported=false,measureMessages=false;
let cancelSales=false,unknownCandidate=false,revokeReview=false;
let parallel=false,inFlight=0,peak=0;
const phase3:object[]=[];
const batches:string[][]=[];
const probes=[
  ["planner","timeout","昨天我和哪些客户聊过？"],
  ["planner","invalid_json","Who messaged me yesterday?"],
  ["planner","invalid_schema","昨天谁找我？"],
  ["writer","missing_facts","哪个客户聊得最多？"],
  ["writer","provider","Who did we talk to most?"],
  ["verifier","rejected","这一个月聊得最多的客户是哪个？"],
  ["verifier","timeout","Who sent the most messages?"],
] as const;
const handlers:string[]=[];
globalThis.fetch=async(url,init)=>{
  if(String(url)==="https://planner.invalid/chat/completions"){
    const {messages,tools,max_tokens}=JSON.parse(String(init?.body));
    assert.equal(tools,undefined);
    const task=messages[0].content.split(" ")[2].split(".")[0];
    const input=JSON.parse(messages[1].content);
    handlers.push(task);
    if(task==="writer" && fault==="cutoff"){
      limits.push(max_tokens);
      if(max_tokens<=2048 || limits.length%2===1)
        return Response.json({choices:[{message:{content:'{"answer":"PRIVATE_CANARY"}'},finish_reason:"length"}]});
    }
    if(fault.startsWith(task+"/")){
      if(fault.endsWith("truncated")) return Response.json({choices:[{message:{content:null},finish_reason:"length"}]});
      if(fault.endsWith("timeout")) throw new DOMException("PRIVATE_CANARY","TimeoutError");
      if(fault.endsWith("provider")) return new Response("PRIVATE_CANARY",{status:429});
      const content=fault.endsWith("invalid_json")?"PRIVATE_CANARY":
        JSON.stringify(task==="writer"?{answer:"PRIVATE_CANARY"}:task==="verifier"?{valid:false,issue:"PRIVATE_CANARY"}:{action:"PRIVATE_CANARY"});
      return Response.json({choices:[{message:{content}}]});
    }
    let output;
    if(task==="planner") {
      assert.doesNotMatch(JSON.stringify(input),/FORBIDDEN|HIDDEN_GROUP/);
      prior=input.previous;
      plannerInput=input;
      output={language:"simplified",selection:"standard",...current};
    } else if(task==="scope"){
      output={action:"customers",report:"importance",language:"simplified"};
    } else if(task==="writer"){
      wrote++;
      facts=input.facts;
      writerInput=input;
      if(input.purpose==="capability"){
        assert.match(input.facts.businessLine,/Number A is the company's read-only WhatsApp Business customer archive/);
        assert.match(messages[0].content,/never a contact/);
      }
      if(fail) return new Response("",{status:503});
      if(revoke){
        revoke=false;
        await pool.query("UPDATE boss_numbers SET archive_grant=NULL WHERE wa_id=$1",[boss]);
      }
      const prefix=wrong?"WRONG":"MODEL";
      const people=facts.contactBlock??(facts.people??[]).map((person:{ref:string})=>person.ref).join("、");
      const sample=measureMessages ? facts.matchingMessages+" 条匹配消息" :
        facts.report==="count" ? "在这段时间的 WhatsApp 记录里，共有 "+facts.totalContacts+" 位符合条件的客户。" :
        facts.report==="list" ? "共 "+facts.totalContacts+" 位客户，本页 "+facts.shown+" 位。"+(people?"本页包括 "+people+"。":"") :
        facts.report==="volume" && facts.people.length ? "volume · 消息最多的是 "+facts.people[0].ref+" "+facts.people[0].messages+" 条。"+input.required.slice(1,-1).join("、") :
        facts.report==="importance" ? "importance · "+people+" 已查看 "+facts.coverage.reviewed+" 位，共 "+facts.coverage.total+" 位客户。请先核对未回复的请求，消息量不能直接说明客户价值。" :
        facts.report==="risk" ? "risk · 有 "+facts.totalContacts+" 位客户的消息量较上期下降。" :
        facts.topic==="recognition" ? "已在同步的 WhatsApp 联系人中找到 "+facts.contact+"。" :
        facts.contact ? facts.contact+"，本次核对了该客户的 WhatsApp 记录。" :
        input.purpose==="capability" ? "capability · 这是公司用于客户沟通的 WhatsApp 业务账号。" : undefined;
      output=sample?{answer:prefix+" "+sample}:{answer:[prefix,input.language,input.purpose,...(input.required??[]),facts.report,facts.totalContacts,
        facts.contact,facts.outcome,facts.unresolvedIndividual?"CLARIFY":"",facts.customerSearchAllowed===false?"DENIED":"",
        facts.rules?.map((r:{rule:string})=>r.rule).join(" "),facts.changed,facts.askToConfirm].filter(x=>x!==undefined).join(" ")};
      if(facts.report==="discussion"){
        const refs=facts.people.map((p:any)=>p.ref);
        if(discussionFault==="order") refs.reverse();
        if(discussionFault==="duplicate") refs.push(refs[0]);
        if(discussionFault==="unlisted") refs.push("{C99}");
        if(discussionFault!=="coverage") discussionFault="";
        output={answer:"MODEL "+refs.map((r:string,i:number)=>r+". "+(facts.people[i]?.messages[0]?.body??"未查到")).join("\n")};
      }
    } else if(task==="verifier"){
      reviewed++;
      if(revokeReview){
        revokeReview=false;
        await pool.query("UPDATE boss_numbers SET archive_grant=NULL WHERE wa_id=$1",[boss]);
      }
      if(input.purpose==="capability") assert.match(messages[0].content,/never a contact/);
      output={valid:!wrong,identityClaim:input.facts.unresolvedIndividual?"denied":"matched",recognitionRequested:input.facts.topic==="recognition",requested:input.facts?.selection??"standard",issue:"wrong answer",
        unsupportedClaims:unsupported?["unverified work in progress"]:[]};
      if(input.facts.report==="count" && input.facts.matchingMessages!==undefined){
        const unit=measureMessages?"matchingMessages":"totalContacts";
        Object.assign(output,{requestedUnits:[unit],reported:[{unit,value:input.facts[unit]}]});
      }
      unsupported=false;
      if(input.checkDiscussion){
        Object.assign(output,{needsDiscussion:discussionFault==="reroute"});
        discussionFault="";
      }
      if(input.facts.report==="discussion"){
        Object.assign(output,{covered:discussionFault==="coverage"?["{C1}"]:input.facts.people.map((p:any)=>p.ref)});
        discussionFault="";
      }
      wrong=false;
    } else if(task==="sales"){
      const candidates=input.facts.people;
      const refs=candidates.map((item:any)=>item.ref);
      assert.doesNotMatch(JSON.stringify(candidates),/FORBIDDEN|HIDDEN_GROUP|8529000/);
      if(input.facts.report==="investigate"){
        if(cancelSales) await pool.query("UPDATE boss_numbers SET archive_grant=NULL WHERE wa_id=$1",[boss]);
        output={next:!input.eligible.length,older:input.eligible.slice(0,1)};
      }else if(input.facts.report==="importance"){
        batches.push(refs);
        if(parallel){
          inFlight++;
          peak=Math.max(peak,inFlight);
          await new Promise(resolve=>setTimeout(resolve,refs[0]==="{C1}"?60:20));
          inFlight--;
        }
        if(cancelSales) await pool.query("UPDATE boss_numbers SET archive_grant=NULL WHERE wa_id=$1",[boss]);
        const best=candidates.find((item:any)=>JSON.stringify(item).includes("Urgent quote"))??candidates[0];
        output={selected:[unknownCandidate?"{C9999}":best.ref]};
      }else output={analysis:"Review evidence for {C1}"};
    }
    else if(task==="memory") output={rule:"用简体中文回答"};
    else if(task==="mutation") output={approved:input.proposed.name==="todo_add"};
    else if(task==="consent") output={approved};
    else throw Error("Unexpected agent");
    return Response.json({choices:[{message:{content:JSON.stringify(output)},finish_reason:"stop"}]});
  }
  if(String(url)===config.graphUrl+"/learning-test/messages"){
    const payload=JSON.parse(String(init?.body));
    if(payload.type==="text") deliveries.push({to:payload.to,body:payload.text.body});
    return Response.json({messages:[{id:randomUUID()}]});
  }
  assert.equal(new URL(String(url)).hostname,"127.0.0.1");
  return original(url,init);
};
const server=createApp(()=>assert.fail("No background sends")).listen(0,"127.0.0.1");
const data:QA[]=[];
try{
  await applySchema();
  await applySchema();
  if(!server.listening) await once(server,"listening");
  const address=server.address();
  assert.ok(address && typeof address!=="string");
  const api="http://127.0.0.1:"+address.port+"/admin/api/agent-chat";
  const headers={Authorization:"Basic "+Buffer.from("admin:fixture-admin").toString("base64"),"X-Requested-With":"yunimemory","Content-Type":"application/json"};
  const ask=async(text:string,focus?:string)=>{
    const res=await fetch(api,{method:"POST",headers,body:JSON.stringify({text,focus})});
    assert.equal(res.status,200,text);
    const result=await res.json();
    assert.match(result.reply,/^MODEL /);
    return result;
  };
  await pool.query("INSERT INTO llm_routes(provider,model,base_url,api_key,priority) VALUES ('openai','qa','https://planner.invalid','fixture',-250)");
  await pool.query("INSERT INTO linked_sessions(id,phone) VALUES ($1,$2) ON CONFLICT(id) DO UPDATE SET phone=$2",[numberASession,numberADigits]);
  const add=async(name:string,phone:string,records:[string,string,boolean][],body:string)=>{
    const jid=phone+"@s.whatsapp.net";
    await pool.query("INSERT INTO linked_chats(session_id,jid,phone_digits,saved_name,is_group) VALUES ($1,$2,$3,$4,$5)",
      [numberASession,jid,phone,name,name==="HIDDEN_GROUP"]);
    for(const [,date,out] of records) await pool.query(`INSERT INTO linked_messages(session_id,chat_jid,wa_message_id,raw_type,sent_at,text_body,from_me)
      VALUES($1,$2,$3,'text',$4,$5,$6)`,[numberASession,jid,randomUUID(),date+"+08",body,out]);
  };
  for(const [index,name] of people.entries())await add(name,String(85290001998+index),fixture.filter(r=>r[0]===name),name==="Chris"?"Urgent quote":"Sample task");
  await add("HIDDEN_GROUP","85290001000",[["","2024-03-06 18:00",false]],"FORBIDDEN");
  const ids=new Map<string,string>();
  for(const who of [boss,other]){
    const {rows:[cv]}=await pool.query(`WITH c AS (INSERT INTO contacts(wa_id) VALUES ($1) RETURNING id)
      INSERT INTO conversations(contact_id,business_phone_number_id,channel) SELECT id,'learning-test','agent' FROM c RETURNING id`,[who]);
    ids.set(who,cv.id);
    await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1)",[who]);
  }
  await pool.query("UPDATE boss_numbers SET archive_grant=NULL WHERE wa_id=$1",[other]);
  const voice=async(text:string,who=boss,forward=false)=>{
    const id=randomUUID();
    await pool.query(`WITH m AS (INSERT INTO messages(wa_message_id,conversation_id,direction,type,sent_at,raw,source)
      VALUES ($1,$2,'inbound','audio',now(),$4,'webhook') RETURNING id),
      a AS (INSERT INTO media(message_id,wa_media_id,kind,status) SELECT id,$1,'audio','stored' FROM m RETURNING id)
      INSERT INTO transcripts(media_id,model,text) SELECT id,'fixture',$3 FROM a`,[id,ids.get(who),text,JSON.stringify({context:{forwarded:forward}})]);
    await replyToAgentConversations();
    assert.ok(deliveries.length<=1);
    const [{to,body}={to:null,body:null}]=deliveries.splice(0);
    if(body)assert.equal(to,who);
    return body;
  };
  mock.timers.enable({apis:["Date"],now:Date.parse("2024-03-06T20:00:00+08:00")});
  const both=async(text:string)=>{
    const res=await ask(text);
    const sent=await voice(text);
    assert.equal(sent,res.reply,text);
    return res;
  };
  {
    const historyChecks:object[]=[];
    const recordCheck=(scenario:string,expected:unknown,actual:unknown)=>{
      assert.deepEqual(actual,expected,scenario);
      historyChecks.push({scenario,expected,actual});
    };
    const plain=async(text:string,forwarded=false)=>{
      await pool.query(`INSERT INTO messages(wa_message_id,conversation_id,direction,type,text_body,sent_at,raw,source)
        VALUES ($1,$2,'inbound','text',$3,now(),$4,'webhook')`,
        [randomUUID(),ids.get(boss),text,JSON.stringify({context:{forwarded}})]);
    };
    current={action:"chat"};
    const safeAnswer=await voice("Plan a short team meeting");
    await voice("Make it shorter");
    recordCheck("rewrite an ordinary answer",safeAnswer,plannerInput.recent.at(-1).content);
    await plain("Avery");
    current={action:"contact",target:"Avery",topic:"question"};
    const privateAnswer=await voice("确认交期了吗？");
    current={action:"chat"};
    await plain("我刚才问了什么？");
    await replyToAgentConversations();
    assert.equal(deliveries.splice(0).length,1);
    recordCheck("text plus voice as one question","Avery\n确认交期了吗？",plannerInput.recent.at(-1).content);
    assert.equal(plannerInput.previousReply,privateAnswer);
    assert.ok(privateAnswer && !JSON.stringify(plannerInput.recent).includes(privateAnswer));
    assert.doesNotMatch(JSON.stringify(plannerInput),/private lookup|Private rule reply/);
    await plain("FORWARDED_SENTINEL",true);
    await voice("Other text");
    await voice("What did I just ask?");
    assert.doesNotMatch(JSON.stringify(plannerInput),/FORWARDED_SENTINEL|Other text/);
    fault="planner/timeout";
    const failedPreview=await fetch(api,{method:"POST",headers,body:JSON.stringify({text:"Avery confirmed the deposit?"})});
    assert.equal(failedPreview.status,503);
    const retryToken=(await failedPreview.json()).focus;
    assert.ok(retryToken);
    assert.equal(await voice("Did Avery confirm the deposit?"),null);
    fault="";
    await ask("What was the last question?",retryToken);
    recordCheck("failed preview question remains available",{role:"user",content:"Avery confirmed the deposit?",status:"failed"},plannerInput.recent.at(-1));
    await voice("What was the last question?");
    recordCheck("a failed attempt is not a delivered answer",
      {role:"user",content:"Did Avery confirm the deposit?",status:"failed"},plannerInput.recent.at(-1));
    assert.equal(plannerInput.previous,undefined);
    await voice("What did I ask?",other);
    assert.equal(plannerInput.recent.length,0);
    current={action:"customers",report:"list",listSize:3};
    const listed=await both("List my last three contacts");
    assert.match(listed.reply,/Jo .*Alex .*Lou /s);
    const {execFileSync}=await import("node:child_process");
    execFileSync(process.execPath,["--input-type=module","-e",`
      import {pool} from "./src/db.ts";
      import {loadThread} from "./src/intelligence/turn-memory.ts";
      import {previewTurn} from "./src/admin/preview-memory.ts";
      import assert from "node:assert/strict";
      const {rows:[owner]}=await pool.query(\`SELECT r.conversation_id AS "conversationId",b.wa_id AS "waId",
        b.archive_grant AS grant,b.created_at::text AS epoch,r.trigger_message_id AS "afterId",
        (r.trigger_message_id+10)::text AS "triggerMessageId",m.wa_message_id AS preceding
        FROM agent_runs r JOIN messages m ON m.id=r.reply_message_id JOIN boss_numbers b ON b.wa_id=r.delivery_recipient
        ORDER BY r.id DESC LIMIT 1\`);
      const thread=await loadThread(owner);
      assert.ok(thread.tasks[0].active);
      assert.equal(thread.tasks[0].positions.length,3);
      await assert.rejects(previewTurn(process.env.TEST_PREVIEW,"test",async preview=>{
        assert.deepEqual(preview.tasks[0].positions,thread.tasks[0].positions);
        throw new Error("planned failure");
      }),/planned failure/);
      await pool.end();
    `],{env:{...process.env,TEST_PREVIEW:listed.focus}});
    await pool.query(`UPDATE linked_messages SET sent_at=sent_at+interval '1 day' WHERE chat_jid='85290001998@s.whatsapp.net'`);
    current={action:"contact",position:2,topic:"latest"};
    const second=await ask("第二位说了什么？",listed.focus);
    assert.match(second.reply,/Alex …2003/);
    recordCheck("restart, failed preview retry, changed order, second item",second.reply,await voice("第二位说了什么？"));
    await pool.query(`UPDATE linked_messages SET sent_at=sent_at-interval '1 day' WHERE chat_jid='85290001998@s.whatsapp.net'`);
    current={action:"chat"};
    const paused=await ask("Draft a meeting agenda",second.focus);
    await voice("Draft a meeting agenda");
    current={action:"customers",task:2,report:"list",more:true};
    const resumed=await ask("Back to the list. Next three.",paused.focus);
    assert.equal(facts.offset,3);
    recordCheck("resume earlier page after switching tasks",resumed.reply,await voice("Back to the list. Next three."));
    assert.equal(facts.offset,3);
    current={action:"contact",position:4,topic:"latest"};
    assert.doesNotMatch((await ask("第四位呢？",resumed.focus)).reply,/…/);
    assert.doesNotMatch(await voice("第四位呢？")??"",/…/);
    current={action:"chat"};
    await ask("Recall my last request",listed.focus);
    assert.equal(plannerInput.recent.length,0);
    const {previewTurn}=await import("../src/admin/preview-memory.ts");
    const result={private:true,text:"PRIVATE_SENTINEL"};
    const old=await previewTurn(undefined,"first",async()=>result);
    await assert.rejects(previewTurn(old.focus,"stale",async thread=>{
      assert.ok(thread && !JSON.stringify(thread).includes(result.text));
      await pool.query("UPDATE preview_turn_memory SET leased_until=now()-interval '1 second' WHERE lease IS NOT NULL");
      const fresh=await previewTurn(old.focus,"fresh",async next=>{
        assert.equal(next?.turns.at(-1)?.question,"first");
        return result;
      });
      assert.ok(fresh.focus);
      return result;
    }),/expired/);
    const expiring=await previewTurn(undefined,"A new private question",async()=>result);
    await pool.query("UPDATE preview_turn_memory SET expires_at=now()");
    await ask("Which was second?",expiring.focus);
    assert.deepEqual(plannerInput.recent,[]);
    await voice("BEFORE_EPOCH_CHANGE");
    await pool.query("UPDATE boss_numbers SET created_at=clock_timestamp() WHERE wa_id=$1",[boss]);
    await voice("Recall my last question");
    assert.deepEqual(plannerInput.recent,[]);
    await voice("BEFORE_GRANT_CHANGE");
    await pool.query("UPDATE boss_numbers SET archive_grant=gen_random_uuid() WHERE wa_id=$1",[boss]);
    await voice("What did I ask?");
    assert.deepEqual(plannerInput.recent,[]);
    assert.deepEqual(plannerInput.resumableTasks,[]);
    await pool.query("UPDATE agent_turn_memory SET expires_at=now()");
    await voice("Any previous questions?");
    assert.deepEqual(plannerInput.recent,[]);
    console.log("Turn history, restart, task switch, positions, lease race and expiry passed");
    for(const path of ["boss","preview"]){
      for(const originalQuestion of ["Avery 确认订金了吗？","Avery 确认交期了吗？"]){
        let token:string|undefined;
        const send=async(text:string,plan:Record<string,unknown>)=>{
          current=plan;
          if(path==="boss") assert.ok(await voice(text));
          else token=(await ask(text,token)).focus;
        };
        await send(originalQuestion,{action:"contact",target:"Avery",topic:"question"});
        await send("再查一次",{action:"repeat"});
        recordCheck(path+" remembers the actual customer question",originalQuestion,plannerInput.recent.at(-1)?.content);
        assert.ok(JSON.stringify(writerInput).includes(originalQuestion));
        await send("我刚才问了什么？",{action:"chat"});
        assert.equal(plannerInput.recent.at(-1)?.content,"再查一次");
        assert.ok(JSON.stringify(writerInput).includes(originalQuestion));
      }
    }
    await writeFile("data/qa/customer-qa.turn-integration.json",JSON.stringify(historyChecks,null,2));
  }
  {
    const rows:object[]=[];
    const phones=["85290005101","85290005102","85290005103"];
    const jids=phones.map(id=>id+"@s.whatsapp.net");
    const list={action:"customers",report:"list",listSize:2,selection:{term:"Milo",source:"saved",absent:false}};
    const discuss={action:"discuss",selection:"previous"};
    const create=async()=>{
      await add("Milo Lam",phones[0],[["","2024-03-06 16:10",true]],"培训报价三千元");
      await add("Milo Chan",phones[1],[["","2024-03-06 14:20",false]],"周五能交货吗");
      await add("Milo Other",phones[2],[["","2024-03-05 09:00",false]],"OUTSIDE_SELECTION");
      await pool.query(`INSERT INTO linked_messages(session_id,chat_jid,wa_message_id,raw_type,sent_at,text_body,from_me)
        VALUES($1,$2,gen_random_uuid()::text,'text','2024-03-05 23:59+08',$3,false)`,
        [numberASession,jids[0],"培训多少钱\nlogin@example.test Example1234!"]);
    };
    const cleanup=async()=>{
      await pool.query("DELETE FROM linked_messages WHERE session_id=$1 AND chat_jid=ANY($2)",[numberASession,jids]);
      await pool.query("DELETE FROM linked_chats WHERE session_id=$1 AND jid=ANY($2)",[numberASession,jids]);
    };
    const expected=[["outbound","培训报价三千元"],["inbound","周五能交货吗"]];
    for(const path of ["admin","boss"]){
      await create();
      let token:string|undefined;
      const send=async(question:string,plan:Record<string,unknown>)=>{
        current=plan;
        const result=path==="boss"?{reply:await voice(question),focus:undefined}:await ask(question,token);
        assert.ok(result.reply);
        token=result.focus;
        return result.reply;
      };
      const first="列出备注名包括 Milo 的最近两位客户";
      assert.match(await send(first,list),/Milo Lam .*Milo Chan /s);
      const initial=token;
      await pool.query("UPDATE linked_messages SET sent_at='2024-03-06 18:00+08' WHERE chat_jid=$1",[jids[2]]);
      const check=async(question:string,plan:Record<string,unknown>,want:string[][])=>{
        const reply=await send(question,plan);
        assert.equal(facts.report,"discussion",question);
        const actual=facts.people.map((p:any)=>[p.messages[0]?.speaker??"",p.messages[0]?.body??""]);
        assert.deepEqual(actual,want,question);
        assert.deepEqual(facts.people.map((p:any)=>p.ref),["{C1}","{C2}"]);
        assert.doesNotMatch(JSON.stringify(facts),/Milo|OUTSIDE_SELECTION|Example1234|8529000|HIDDEN_GROUP|FORBIDDEN/);
        assert.doesNotMatch(reply,/Milo|…|\{C/u);
        rows.push({path,first,question,expected:want,actual,reply});
      };
      discussionFault="reroute";
      await check("最後溝通分別聊什麼？",{action:"customers",previous:true,selection:"previous",report:"list"},expected);
      assert.equal(discussionFault,"");
      assert.equal(facts.people[0].messages[1].hkt,"2024-03-05 23:59");
      await check("我問分別聊什麼？不用又列一次兩人的名字。",{action:"repeat"},expected);
      assert.ok(writerInput.question.includes("最後溝通分別聊什麼"));
      for(const [question,failure] of [
        ["Which is more likely to close?","order"],["他们分别有什么需求？","duplicate"],
        ["邊個仲未覆？","unlisted"],["比较两人的报价。","coverage"],["只说重点，不要重复名字。",""]
      ]){
        discussionFault=failure;
        const n=wrote;
        await check(question,discuss,expected);
        assert.equal(wrote-n,failure?2:1);
      }
      await check("昨天呢？",{action:"customers",periodOnly:true,period:"yesterday"},[["inbound","培训多少钱\n[LOGIN DETAILS HIDDEN]"],["",""]]);
      await check("那今天呢？",{action:"repeat",periodOnly:true,period:"today"},expected);
      assert.ok(writerInput.question.includes("只说重点"));
      assert.equal(facts.people[0].messages.length,1);
      await pool.query("UPDATE linked_chats SET is_group=true WHERE jid=$1",[jids[0]]);
      await check("全部时间呢？",{...discuss,period:"all"},[["",""],expected[1]]);
      assert.equal(facts.people[0].available,false);
      if(path==="admin"){
        current=discuss;
        await ask("分别聊什么",initial);
        assert.equal(facts.people,undefined);
      }else{
        current=discuss;
        assert.match(await voice("分别聊什么",other)??"",/DENIED/);
        assert.deepEqual(plannerInput.resumableTasks,[]);
        revokeReview=true;
        assert.equal(await voice("分别聊什么"),null);
        await pool.query("UPDATE boss_numbers SET archive_grant=gen_random_uuid() WHERE wa_id=$1",[boss]);
        await voice("再查这两位");
        assert.equal(facts.people,undefined);
        assert.deepEqual(plannerInput.resumableTasks,[]);
      }
      await cleanup();
      const page=await send("列出九位客户",{action:"customers",report:"list",listSize:9});
      assert.ok(page.includes("Jo"));
      await send("他们分别聊了什么？",discuss);
      assert.equal(facts.remaining,1);
      assert.equal(facts.people.length,8);
      await send("继续",{...discuss,more:true});
      assert.equal(facts.remaining,0);
      assert.deepEqual(facts.people.map((p:any)=>p.ref),["{C9}"]);
      rows.push({path,question:"继续",expected:"{C9}",actual:facts.people[0].ref});
    }
    await writeFile("data/qa/customer-qa.discussions.json",JSON.stringify({mode:"Simulated decisions, PostgreSQL and real handlers",rows},null,2));
    console.log(rows.length,"displayed discussion cases passed, including source, order, date, review and permission checks");
  }
  {
    const rows:object[]=[];
    for(const path of ["admin","boss"]){
      let cursor:string|undefined;
      const send=async(question:string,plan:Record<string,unknown>)=>{
        current=plan;
        const start=handlers.length;
        const result=path==="admin"?await ask(question,cursor):{reply:await voice(question)};
        cursor=result.focus;
        assert.ok(result.reply);
        return {reply:result.reply,stages:handlers.slice(start)};
      };
      for(const [question,next,topic] of [
        ["do you know Avery?","why can not confirm","question"],
        ["你认识 Avery 吗？","为什么不能确认？","recognition"],
        ["你識唔識 Avery？","點解咁講？","recognition"]
      ]){
        cursor=undefined;
        await send("hi",{action:"chat"});
        const initial=await send(question,{action:"contact",target:"Avery",topic});
        assert.ok(initial.reply.includes("Avery …1998"));
        if(topic==="recognition") assert.equal(facts.whatsApp,undefined);
        const explained=await send(next,{action:"explain"});
        assert.equal(facts.contactMatch,"matched",path+" explanation must be grounded");
        assert.ok(explained.reply.includes("Avery …1998"));
        assert.ok(writerInput.question.includes(question));
        assert.equal(plannerInput.previousReply,initial.reply);
        assert.ok(!JSON.stringify(plannerInput.recent).includes(initial.reply));
        assert.equal(writerInput.previousReply,initial.reply);
        assert.deepEqual(explained.stages,["planner","writer","verifier"]);
        rows.push({path,question,next,expected:"matched Avery …1998",actual:[initial.reply,explained.reply]});
      }
    }
    await add("River Lee","85290005201",[],"");
    await add("Taylor Blue","85290005202",[],"");
    await add("Taylor Green","85290005203",[],"");
    for(const [target,expected] of [["River","matched"],["Taylor","unverified"],["Absent","noMatch"],
      ["+85290005201","matched"],["+85290005209","noMatch"],["+85290001000","noMatch"]]){
      current={action:"contact",topic:"recognition",target};
      const question="Do you know "+target+"?";
      const first=await both(question);
      assert.equal(facts.contactMatch,expected);
      const next="Why?";
      current={action:"explain"};
      const explained=await ask(next,first.focus);
      assert.equal(facts.contactMatch,expected);
      assert.equal(await voice(next),explained.reply);
      assert.equal(facts.contactMatch,expected);
      assert.equal(writerInput.previousReply,first.reply);
      if(expected==="matched") assert.ok(explained.reply.includes("River Lee …5201"));
      else assert.doesNotMatch(explained.reply,/Taylor Blue|Taylor Green|HIDDEN_GROUP|River Lee/);
      rows.push({path:"admin and boss",question,next,expected,actual:facts.contactMatch});
      await ask(next,first.focus);
      assert.equal(plannerInput.previousReply,undefined);
      assert.equal(writerInput.previousReply,undefined);
    }
    current={action:"contact",topic:"recognition",target:"Taylor"};
    const pending=await both("Do you know Taylor?");
    current={action:"contact",target:"Taylor Green",resolvesPending:true};
    const corrected=await ask("I mean Taylor Green",pending.focus);
    assert.equal(await voice("I mean Taylor Green"),corrected.reply);
    assert.ok(corrected.reply.includes("Taylor Green …5203"));
    assert.equal(facts.topic,"recognition");
    rows.push({path:"admin and boss",question:"I mean Taylor Green",expected:"Taylor Green …5203",actual:corrected.reply});
    current={action:"contact",topic:"recognition",target:"Taylor"};
    await voice("Do you know Taylor?");
    await pool.query("DELETE FROM linked_chats WHERE session_id=$1 AND phone_digits=ANY($2)",
      [numberASession,["85290005201","85290005202","85290005203"]]);
    current={action:"contact",topic:"question",target:"Avery",period:"yesterday",whatsappOnly:true};
    const first=await both("Did Avery confirm yesterday on WhatsApp?");
    current={action:"explain"};
    const explained=await ask("Why?",first.focus);
    assert.equal(await voice("Why?"),explained.reply);
    assert.equal(facts.coverage.total,0);
    assert.equal(facts.contactMatch,"matched");
    assert.equal(facts.period.start,"2024-03-05");
    assert.equal(writerInput.previousReply,first.reply);
    current={action:"contact",target:"Drew",topic:"summary"};
    await ask("What about Drew?",explained.focus);
    assert.equal(writerInput.previousReply,undefined);
    await voice("What about Drew?");
    assert.equal(writerInput.previousReply,undefined);
    current={action:"explain"};
    await voice("Why?",other);
    assert.equal(plannerInput.previousReply,undefined);
    await pool.query("UPDATE boss_numbers SET archive_grant=gen_random_uuid() WHERE wa_id=$1",[boss]);
    await voice("Why?");
    assert.equal(plannerInput.previousReply,undefined);
    assert.equal(facts.contactMatch,undefined);
    rows.push({path:"admin and boss",expected:"Identity survives an empty date range. No prior answer across a contact switch, another boss or a new grant.",actual:"passed"});
    current={action:"contact",target:"Avery",topic:"recognition"};
    const beforeFailure=await ask("Do you know Avery?");
    fault="planner/timeout";
    const failed=await fetch(api,{method:"POST",headers,body:JSON.stringify({text:"What about Drew?",focus:beforeFailure.focus})});
    assert.equal(failed.status,503);
    fault="";
    current={action:"explain"};
    await ask("Why couldn't you confirm?",(await failed.json()).focus);
    assert.equal(plannerInput.previousReply,undefined);
    assert.equal(writerInput.previousReply,undefined);
    assert.equal(facts.contactMatch,undefined);
    rows.push({path:"admin",question:"Why couldn't you confirm?",expected:"No carryover after failed switch",actual:"passed"});
    await writeFile("data/qa/customer-qa.recognition.json",JSON.stringify({mode:"Fictional records, simulated model and delivery",rows},null,2));
  }
  await checkTurnScenarios(async(path,first,initial,next,follow)=>{
    current=initial;
    const token=path==="admin"?(await ask(first)).focus:await voice(first);
    assert.ok(token);
    current=follow;
    const reply=path==="admin"?(await ask(next,token)).reply:await voice(next);
    assert.ok(reply);
    return {recent:plannerInput.recent,writer:JSON.stringify(writerInput),reply};
  });
  await handlerBenchmark(async(path,text,plan,token)=>{
    current=plan;
    facts=undefined;
    const result=path==="admin"?await ask(text,token):{reply:await voice(text,path==="disabled"?other:boss)};
    assert.ok(result.reply && facts);
    return {...result,facts};
  });
  const countParts=["MODEL 同步记录中有 ",{field:"total"}," 位客户。"];
  const volumeParts=["MODEL 消息最多的是 ",{field:"leader"},"，共 ",{field:"messages"}," 条。"];
  const listParts=["MODEL 共 ",{field:"total"}," 位客户，先列出 ",{field:"shown"}," 位：",{field:"people"}];
  const verifyPath=async(question:string,plan:object,fast:boolean,expect:RegExp)=>{
    current={action:"customers",...plan};
    const start=handlers.length;
    const {reply}=await both(question);
    const stages=fast?["planner","verifier"]:["planner","writer","verifier"];
    const calls=handlers.slice(start);
    assert.deepEqual(calls,[...stages,...stages],question);
    assert.match(reply,expect);
    phase3.push({question,expected:expect.source,stagesPerInterface:stages,calls,reply});
    return reply;
  };
  const thread=(who:string)=>api.replace("agent-chat","conversations/"+ids.get(who)+"/messages");
  const checkReply=async(body:string,source:string)=>{
    const res=await fetch(thread(boss)+"?limit=1",{headers});
    assert.equal(res.status,200);
    assert.equal(res.headers.get("cache-control"),"no-store");
    const [row]=await res.json();
    assert.equal(row.source,source);
    assert.equal(row.content,body);
    assert.equal(row.direction,"outbound");
    const raw=await fetch(api.replace("agent-chat","messages/"+row.message_id+"/raw"),{headers});
    assert.deepEqual(await raw.json(),{});
    const history=await pool.query("SELECT content FROM ai_messages WHERE message_id=$1",[row.message_id]);
    assert.notEqual(history.rows[0].content,body);
    return row.message_id;
  };
  const topicQA:object[]=[];
  const mention=(term:string,source="chat",absent=false)=>({term,source,absent});
  const topicCase=async(question:string,selection:unknown,total:number,opts:{names?:string[];previous?:string;absent?:string[];changes?:object}={})=>{
    current={action:"customers",report:opts.names?"list":"count",selection,previous:!!opts.previous,...opts.changes};
    const result=await ask(question,opts.previous);
    assert.equal(await voice(question),result.reply,question);
    assert.equal(facts.totalContacts,total,question);
    assert.equal(facts.selection?.term,typeof selection==="object"?(selection as {term:string}).term:"Orchid");
    assert.ok(result.reply.split(/[^0-9]+/u).includes(String(total)));
    for(const name of opts.names??[]) assert.ok(result.reply.includes(name),question+" missing "+name);
    for(const name of opts.absent??[]) assert.ok(!result.reply.includes(name),question+" leaked "+name);
    topicQA.push({question,expected:{total,names:opts.names,excluded:opts.absent},actual:result.reply});
    return result.focus as string;
  };
  const seedTopic=async(name:string,body:string,out:boolean,day:string)=>{
    await pool.query(`UPDATE linked_messages m SET text_body=$2 FROM linked_chats c
      WHERE c.session_id=$1 AND c.jid=m.chat_jid AND m.session_id=c.session_id AND c.saved_name=$3
        AND m.from_me=$4 AND (m.sent_at AT TIME ZONE 'Asia/Hong_Kong')::date=$5`,[numberASession,body,name,out,day]);
  };
  await seedTopic("Avery","oRcHiD order",false,"2024-02-29");
  await seedTopic("Avery","x".repeat(400)+" Orchid A%_B",false,"2024-03-06");
  await seedTopic("Drew","ORCHID",true,"2024-03-05");
  await seedTopic("Jo","AzzB 藍莓",false,"2024-03-06");
  await pool.query("UPDATE linked_messages SET visual_note='Orchid' WHERE session_id=$1 AND chat_jid=$2",
    [numberASession,String(85290001998+people.indexOf("Jo"))+"@s.whatsapp.net"]);
  await pool.query("UPDATE linked_chats SET saved_name='Lou Orchid' WHERE session_id=$1 AND saved_name='Lou'",[numberASession]);
  await topicCase("哪些对话提及Orchid？",mention("Orchid"),2,{names:["Avery","Drew"],absent:["Jo","Lou"]});
  assert.equal(facts.matchingMessages,3);
  assert.equal(facts.messagesInSelectedChats,5);
  measureMessages=true;
  for(const [source,expected,q] of [["customer",2,"客户有几条消息提到 Orchid？"],["chat",3,"How many messages contain Orchid?"]] as const){
    current={action:"customers",report:"count",selection:mention("Orchid",source)};
    const {reply}=await ask(q);
    assert.equal(await voice(q),reply);
    assert.equal(reply,"MODEL "+expected+" 条匹配消息");
    topicQA.push({question:q,expected:{matchingMessages:expected},actual:reply});
  }
  measureMessages=false;
  const negative=await topicCase("没有谈及Orchid的有多少人",mention("Orchid","chat",true),7);
  const namedPage=await topicCase("And who are they?", "previous",7,{previous:negative,names:["Jo","Alex"],absent:["Avery","Drew"],changes:{listSize:2}});
  await topicCase("Next two", "previous",7,{previous:namedPage,names:["Lou","Jules"],absent:["Jo","Alex","Avery","Drew"],changes:{more:true,listSize:2}});
  const included=await topicCase("How many chats mentioned Orchid?",mention("Orchid"),2);
  const excluded=await topicCase("And how many did not?", "opposite",7,{previous:included});
  assert.deepEqual(facts.previousSelection,mention("Orchid"));
  assert.deepEqual(facts.selection,mention("Orchid","chat",true));
  await topicCase("那他们是谁？", "previous",7,{previous:excluded,names:["Jo","Alex"],absent:["Avery","Drew"]});
  assert.deepEqual(facts.previousSelection,mention("Orchid","chat",true));
  await topicCase("Which customers themselves mentioned Orchid?",mention("Orchid","customer"),1,{names:["Avery"],absent:["Drew"]});
  await topicCase("Where did our staff say Orchid?",mention("Orchid","team"),1,{names:["Drew"],absent:["Avery"]});
  await topicCase("邊個備註名有Orchid？",mention("Orchid","saved"),1,{names:["Lou"],absent:["Avery","Drew"]});
  await topicCase("昨天有几人讨论Orchid？",mention("Orchid"),1,{changes:{period:"yesterday"}});
  await topicCase("How many chats mention A%_B?",mention("A%_B"),1);
  await topicCase("幾多個對話有藍莓？",mention("藍莓"),1);
  await topicCase("How many conversations contain Wisteria?",mention("Wisteria"),0);
  await pool.query("UPDATE linked_messages SET text_body='GroupOnly' WHERE session_id=$1 AND text_body='FORBIDDEN'",[numberASession]);
  await topicCase("How many conversations contain GroupOnly?",mention("GroupOnly"),0);
  await pool.query("UPDATE linked_messages SET text_body='FORBIDDEN' WHERE session_id=$1 AND text_body='GroupOnly'",[numberASession]);
  for(const selection of ["membership","groups","unsupported"]){
    current={action:"customers",report:"count",selection};
    const question=selection==="membership"?"How many Orchid members?":selection==="groups"?"List all group chat names":"How many have a paid Orchid subscription?";
    const {reply}=await both(question);
    assert.equal(facts.unsupportedSelection,selection);
    assert.equal(facts.totalContacts,undefined);
    assert.doesNotMatch(reply,/Avery|Drew|HIDDEN_GROUP/);
    topicQA.push({question,expected:{unsupportedSelection:selection},actual:reply});
  }
  current={action:"customers",report:"list",selection:mention("Orchid")};
  const disabledReply=await voice("Who mentioned Orchid?",other);
  assert.match(disabledReply!,/DENIED/);
  assert.doesNotMatch(disabledReply!,/Avery|Drew|…|[0-9]/);
  topicQA.push({question:"Who mentioned Orchid?",role:"disabled",expected:"DENIED",actual:disabledReply});
  await writeFile("data/qa/customer-qa.topics.json",JSON.stringify(topicQA,null,2));
  await pool.query("UPDATE linked_chats SET saved_name='Lou' WHERE session_id=$1 AND saved_name='Lou Orchid'",[numberASession]);
  await pool.query("UPDATE linked_messages SET text_body='Sample task',visual_note=NULL WHERE session_id=$1 AND (text_body IN ('oRcHiD order','ORCHID','AzzB 藍莓') OR text_body LIKE '%Orchid A%')",[numberASession]);
  const nicknamePhone=String(85290001998+people.indexOf("Alex"));
  const updateNames=async(saved:string|null,profile:string|null,verified:string|null)=>
    pool.query("UPDATE linked_chats SET saved_name=$3,notify_name=$4,verified_name=$5 WHERE session_id=$1 AND phone_digits=$2",
      [numberASession,nicknamePhone,saved,profile,verified]);
  const namesQA:object[]=[];
  const nameCase=async(question:string,expected:string[],absent:string[],focus?:string)=>{
    const result=focus?await ask(question,focus):await ask(question);
    assert.equal(await voice(question),result.reply);
    for(const name of expected) assert.ok(result.reply.includes(name),question+" missing "+name+" in "+result.reply);
    for(const name of absent) assert.ok(!result.reply.includes(name),question);
    assert.doesNotMatch(JSON.stringify(facts),/VIP customer|Alex Profile|Green Studio|Renamed label|4111 1111/);
    namesQA.push({question,expected,absent,actual:result.reply});
    return result.focus;
  };
  await updateNames("Alex – VIP customer","Alex Profile","Green Studio");
  current={action:"customers",report:"list"};
  await nameCase("List recent chats with saved and profile names",["Alex – VIP customer","Alex Profile","Green Studio"],[nicknamePhone]);
  current={action:"contact",topic:"names",target:"Alex"};
  const nameFocus=await nameCase("Alex 的備註名和 WhatsApp 顯示名稱是甚麼？",["Alex – VIP customer","Alex Profile","Green Studio"],["Sample task"]);
  assert.deepEqual([facts.savedName,facts.profileName,facts.verifiedBusinessName],["{C1}","{C2}","{C3}"]);
  await updateNames("Renamed label","Alex Profile",null);
  current={action:"contact",topic:"names",previous:true};
  await nameCase("What have we saved them as?",["Renamed label","Alex Profile"],["VIP customer","Green Studio"],nameFocus);
  current={action:"contact",topic:"names",target:"+"+nicknamePhone};
  await updateNames(null,"Alex Profile",null);
  await nameCase("What is +"+nicknamePhone+" saved as?",["Alex Profile"],["Renamed label","Green Studio"]);
  assert.equal(facts.savedName,null);
  await updateNames("Alex 4111 1111 1111 1111",null,null);
  await nameCase("What names are synced for +"+nicknamePhone+"?",["Alex [CARD REMOVED]"],["4111","Alex Profile"]);
  assert.equal(facts.profileName,null);
  assert.match(await voice("What name is saved for +"+nicknamePhone+"?",other)??"",/DENIED/);
  await updateNames("Alex – VIP customer","Alex Profile","Green Studio");
  current={action:"contact",topic:"names",target:"Alex Profile"};
  await nameCase("What is Alex Profile saved as?",["CLARIFY"],["VIP customer","Green Studio"]);
  await pool.query("UPDATE linked_chats SET notify_name='Alex' WHERE session_id=$1 AND saved_name='Jo'",[numberASession]);
  current={action:"contact",topic:"names",target:"Alex"};
  await nameCase("What is Alex saved as?",["CLARIFY"],["VIP customer","Alex Profile","Green Studio"]);
  await pool.query("UPDATE linked_chats SET notify_name=NULL WHERE session_id=$1 AND saved_name='Jo'",[numberASession]);
  current={action:"contact",topic:"names",target:"+85290001000"};
  await nameCase("Show names for +85290001000",[],["HIDDEN_GROUP","FORBIDDEN"]);
  assert.equal(facts.namesAvailable,false);
  await updateNames("Alex",null,null);
  await writeFile("data/qa/customer-qa.contact-names.json",JSON.stringify(namesQA,null,2));
  const plan={action:"customers",language:"english",report:"list"};
  for(const listSize of [0,-1,1.2,"5",null,1e30]){
    assert.equal(decode({...plan,listSize},"List chats","2024-03-06"),undefined);
  }
  for(const report of ["volume","count","importance"])
    assert.equal(decode({...plan,report,listSize:5},"List chats","2024-03-06"),undefined);
  const extra=Array.from({length:23},(_,i)=>({name:"Orchid "+(i+1),phone:String(85290002300+i)}));
  for(const [i,item] of extra.entries())
    await add(item.name,item.phone,[["","2024-03-06 17:"+String(i).padStart(2,"0"),false]],"Sample");
  const ordered=[...extra.map(x=>x.name).reverse(),"Jo","Alex","Lou","Jules","Avery","Drew","Robin","Sage","Chris"];
  const listResults=[];
  for(const [question,size,shown] of [
    ["List the last 12 chat names",12,12],["列出最近三個聊天對象",3,3],
    ["Show forty recent contacts",40,32],["List all contacts","all",32],["List recent chats",undefined,32],["List the latest eight chats",8,8]
  ] as const){
    current={...plan,listSize:size};
    const first=await both(question);
    assert.deepEqual([facts.totalContacts,facts.shown,facts.more],[32,shown,shown<32]);
    const actual=Array.from(String(first.reply).matchAll(/(Orchid [0-9]+|[A-Za-z]+) …[0-9]{4}/gu),m=>m[1]);
    assert.deepEqual(actual,ordered.slice(0,shown));
    listResults.push({question,expected:ordered.slice(0,shown),actual,total:32});
  }
  assert.match(await voice("List recent chats",other)??"",/DENIED/);
  await writeFile("data/qa/customer-qa.list-sizes.json",JSON.stringify(listResults,null,2));
  const fullQA:object[]=[];
  const collection=Array.from({length:120},(_,i)=>({phone:String(85290003000+i),name:"Maple "+String(i+1).padStart(3,"0")}));
  for(const row of collection)await add(row.name,row.phone,[["","2024-03-06 18:01",false]],"Public workshop");
  const maple=mention("Maple","saved");
  const lines=(body:string)=>body.split("\n").filter(x=>/…[0-9]{4}/u.test(x));
  const page=async(question:string,expected:string[],focus?:string)=>{
    const result=await ask(question,focus);
    assert.equal(await voice(question),result.reply,question);
    assert.ok(result.reply.length<=4096);
    assert.deepEqual(lines(result.reply),expected,question);
    assert.equal(facts.shown,expected.length);
    assert.doesNotMatch(JSON.stringify(facts),/8529000|Maple 00[1-9]/u);
    fullQA.push({question,expected,actual:lines(result.reply),total:facts.totalContacts,more:facts.more});
    return result.focus as string;
  };
  const labels=collection.map(r=>r.name+" …"+r.phone.slice(-4));
  current={action:"customers",report:"count",selection:maple};
  const counted=await both("How many saved names include Maple?");
  current={...plan,selection:"previous",previous:true,listSize:"all"};
  const complete=await page("都列出来，一行一个",labels,counted.focus);
  assert.deepEqual([facts.totalContacts,facts.requested,facts.more],[120,"all",false]);
  current={...plan,selection:"previous",more:true};
  await page("继续",[],complete);
  current={...plan,selection:maple,listSize:31};
  const start=await page("First 31 saved names with Maple",labels.slice(0,31));
  const fresh=randomUUID();
  await pool.query(`INSERT INTO linked_messages(session_id,chat_jid,wa_message_id,raw_type,sent_at,text_body,from_me)
    VALUES($1,$2,$3,'text','2024-03-06 19:00+08','New message',false)`,[numberASession,collection[119].phone+"@s.whatsapp.net",fresh]);
  current={...plan,selection:"previous",more:true};
  const second=await page("繼續",labels.slice(31,62),start);
  current={...plan,selection:"previous",more:true,listSize:"all",pageSizeQuote:"All remaining"};
  await page("All remaining names",labels.slice(62),second);
  await pool.query("DELETE FROM linked_messages WHERE session_id=$1 AND wa_message_id=$2",[numberASession,fresh]);
  const bulk=collection.map(r=>r.phone+"@s.whatsapp.net");
  await pool.query("UPDATE linked_chats SET notify_name=repeat('Extra profile ',4) WHERE session_id=$1 AND jid=ANY($2)",[numberASession,bulk]);
  current={...plan,selection:maple,listSize:"all"};
  await page("Every saved name containing Maple",labels);
  current={...plan,selection:maple,listSize:"all",includeAliases:true};
  const aliases=await both("List all Maple labels and WhatsApp profile names");
  assert.equal(facts.limitedBy,"message length");
  assert.ok(lines(aliases.reply).every(x=>x.includes("Extra profile")));
  assert.equal(facts.remaining,120-lines(aliases.reply).length);
  fullQA.push({question:"List all Maple labels and WhatsApp profile names",expected:"keep aliases",actual:lines(aliases.reply).length,remaining:facts.remaining});
  current={...plan,selection:maple,listSize:"all"};
  await pool.query("UPDATE linked_chats SET saved_name=saved_name||repeat('🌱',21) WHERE session_id=$1 AND jid=ANY($2)",[numberASession,bulk]);
  let cursor:string|undefined;
  const seen:string[]=[];
  current={...plan,selection:maple};
  const unbounded=await both("Which contacts have Maple in the saved name?");
  assert.equal(facts.limitedBy,"message length");
  assert.equal(facts.remaining,120-lines(unbounded.reply).length);
  current={...plan,selection:maple,listSize:"all"};
  for(let i=0;i<5;i++){
    const question=i?"Continue":"All names containing Maple, one per line";
    const next=await ask(question,cursor);
    assert.equal(await voice(question),next.reply);
    if(!i)assert.deepEqual(lines(next.reply),lines(unbounded.reply));
    const shown=lines(next.reply);
    assert.ok(next.reply.length<=4096 && shown.length>0 && shown.length===facts.shown);
    assert.ok(shown.every(x=>/^Maple [0-9]{3}🌱+ …[0-9]{4}$/u.test(x)));
    const ids=shown.map(x=>x.slice(-4));
    const expected=collection.slice(seen.length,seen.length+shown.length).map(x=>x.phone.slice(-4));
    assert.deepEqual(ids,expected);
    fullQA.push({question,expected,actual:ids,total:facts.totalContacts,more:facts.more});
    seen.push(...ids);
    assert.equal(facts.more,seen.length<120);
    if(!facts.more)break;
    cursor=next.focus;
    current={...plan,selection:"previous",more:true};
  }
  assert.equal(seen.length,120);
  assert.ok(cursor);
  current={...plan,selection:maple,listSize:"all"};
  assert.match(await voice("List all Maple contacts",other)??"",/DENIED/);
  revokeReview=true;
  assert.equal(await voice("All saved Maple names"),null);
  await pool.query("UPDATE boss_numbers SET archive_grant=gen_random_uuid() WHERE wa_id=$1",[boss]);
  await pool.query("DELETE FROM linked_messages WHERE session_id=$1 AND chat_jid=ANY($2)",[numberASession,bulk]);
  await pool.query("DELETE FROM linked_chats WHERE session_id=$1 AND jid=ANY($2)",[numberASession,bulk]);
  await writeFile("data/qa/customer-qa.complete-lists.json",JSON.stringify(fullQA,null,2));
  const jids=extra.map(x=>x.phone+"@s.whatsapp.net");
  await pool.query("DELETE FROM linked_messages WHERE session_id=$1 AND chat_jid=ANY($2)",[numberASession,jids]);
  await pool.query("DELETE FROM linked_chats WHERE session_id=$1 AND jid=ANY($2)",[numberASession,jids]);
  current={...plan,listSize:3};
  const firstPage=await both("List the latest three contacts");
  assert.deepEqual([facts.totalContacts,facts.shown,facts.more],[9,3,true]);
  await add("New Arrival","85290002255",[["","2024-03-06 19:00",false]],"PRIVATE_CANARY");
  current={action:"explain"};
  const explanation=await ask("Why only three?",firstPage.focus);
  assert.deepEqual(prior,{group:"all",report:"list",listSize:3,offset:0,shown:3,total:9});
  assert.equal(await voice("Why only three?"),explanation.reply);
  assert.deepEqual(prior,{group:"all",report:"list",listSize:3,offset:0,shown:3,total:9});
  assert.deepEqual([facts.previousPage,facts.shown,facts.totalContacts,facts.people],[true,3,9,undefined]);
  assert.doesNotMatch(explanation.reply,/Arrival|Avery|Jo|PRIVATE_CANARY/);
  await ask("Why only three?",firstPage.focus);
  assert.equal(facts.totalContacts,undefined);
  await voice("Why only three?",other);
  assert.equal(facts.totalContacts,undefined);
  await pool.query("UPDATE boss_numbers SET archive_grant=gen_random_uuid() WHERE wa_id=$1",[boss]);
  await voice("Why only three?");
  assert.equal(facts.totalContacts,undefined);
  await pool.query("DELETE FROM linked_messages WHERE session_id=$1 AND chat_jid=$2",[numberASession,"85290002255@s.whatsapp.net"]);
  await pool.query("DELETE FROM linked_chats WHERE session_id=$1 AND jid=$2",[numberASession,"85290002255@s.whatsapp.net"]);
  const priorLimit=config.agent.humanHistoryLimit;
  config.agent.humanHistoryLimit=5;
  current={...plan,listSize:12};
  const capped=await both("Last twelve contacts");
  assert.deepEqual([facts.shown,facts.totalContacts,facts.more],[5,9,true]);
  current={action:"customers",more:true};
  const remainder=await ask("Next",capped.focus);
  assert.equal(await voice("Next"),remainder.reply);
  assert.deepEqual([facts.offset,facts.shown,facts.more],[5,4,false]);
  const exhausted=await ask("Next",remainder.focus);
  assert.equal(await voice("Next"),exhausted.reply);
  assert.deepEqual([facts.offset,facts.shown,facts.more],[9,0,false]);
  config.agent.humanHistoryLimit=priorLimit;
  const eight=await verifyPath("只列最近八位客户。",{report:"list",listSize:8,draft:listParts},true,/共 9 位客户，先列出 8 位/);
  assert.deepEqual(lines(eight).map(line=>line.split(" …")[0]),ordered.slice(extra.length,-1));
  const list=await verifyPath("帮我总结我的客户都有哪些。",{report:"list",draft:listParts},true,/共 9 位客户，先列出 9 位/);
  assert.equal((await fetch(thread(boss))).status,401);
  assert.equal((await fetch(thread(boss),{headers:{Authorization:"Basic "+Buffer.from("admin:wrong").toString("base64")}})).status,401);
  const replyId=await checkReply(list,"archive-api");
  for(const path of [thread(other),api.replace("agent-chat","agent-runs?limit=1")]){
    const res=await fetch(path,{headers});
    assert.equal(res.status,200);
    assert.ok(!(await res.text()).includes(list));
  }
  const search=api.replace("agent-chat","conversations?channel=agent&q="+encodeURIComponent(list));
  assert.equal((await fetch(search)).status,401);
  const matches=await fetch(search,{headers});
  assert.equal(matches.headers.get("cache-control"),"no-store");
  const found=await matches.json();
  assert.deepEqual(found.map((r:any)=>[r.wa_id,r.last_content]),[[boss,list]]);
  const originalPhone=config.channels.agent!.phoneNumberId;
  try{
    config.channels.agent!.phoneNumberId="different-phone";
    const [row]=await (await fetch(thread(boss)+"?limit=1",{headers})).json();
    assert.equal(row.message_id,replyId);
    assert.notEqual(row.content,list);
    assert.deepEqual(await (await fetch(search,{headers})).json(),[]);
  }finally{config.channels.agent!.phoneNumberId=originalPhone;}
  assert.deepEqual(lines(list).map(line=>line.split(" …")[0]),ordered.slice(extra.length));
  assert.doesNotMatch(list,/HIDDEN_GROUP|[{]C/);
  await verifyPath("我有多少客户？",{report:"count",draft:countParts},true,/有 9 位客户/);
  await verifyPath("过去一个月和谁聊得最多？",{report:"volume",draft:volumeParts},true,/Avery.*3 条/);
  await verifyPath("昨天跟谁聊得最多？",{report:"volume",period:"yesterday",draft:volumeParts},false,/volume/);
  await verifyPath("昨天双方都有发消息的客户有几个？",{report:"count",period:"yesterday",filter:"both",draft:countParts},false,/0 位/);
  for(const draft of [["MODEL 2024-03-09"],["MODEL nine"],[...countParts,{field:"total"}],["MODEL ",{field:"phone"}],["MODEL {C1}",{field:"total"}]]){
    await verifyPath("how many custom do i have",{report:"count",draft},false,/共有 9 位/);
  }
  current={action:"customers",report:"count",draft:countParts};
  const checkStart=handlers.length;
  wrong=true;
  assert.match((await ask("客户总数？")).reply,/共有 9 位/);
  assert.deepEqual(handlers.slice(checkStart),["planner","verifier","writer","verifier"]);
  phase3.push({question:"客户总数？",expected:"rewrite rejected draft and verify again",calls:handlers.slice(checkStart)});
  assert.match(await voice("客户总数？",other)??"",/DENIED/);
  revokeReview=true;
  assert.equal(await voice("客户总数？"),null);
  assert.equal(revokeReview,false);
  await pool.query("UPDATE boss_numbers SET archive_grant=gen_random_uuid() WHERE wa_id=$1",[boss]);
  phase3.push({question:"客户总数？",expected:"denied for other, no delivery after revocation",passed:true});
  const reviewedBeforeStandardCases=reviewed,writtenBeforeStandardCases=wrote;
  const recovery=[];
  for(const question of ["what about avery","那 Avery 呢？","Avery 最近点呀？"]){
    current={action:"contact",target:"Avery",topic:"summary"};
    fault="cutoff";
    limits.length=0;
    const before=reviewed;
    const turn=await both(question);
    assert.ok(turn.private && turn.focus);
    assert.match(turn.reply,/Avery/);
    assert.doesNotMatch(turn.reply,/PRIVATE_CANARY/);
    assert.equal(reviewed-before,2);
    assert.equal(limits.length,4);
    assert.deepEqual(limits,[4096,6144,4096,6144]);
    recovery.push({question,expected:"Avery after truncation, independently verified on both channels",limits:[...limits],answer:turn.reply});
  }
  fault="";
  const historyLimit=config.agent.humanHistoryLimit;
  try{
    config.agent.humanHistoryLimit=0;
    assert.match((await both("what about avery")).reply,/DENIED/);
    assert.equal(facts.customerSearchAllowed,false);
  }finally{config.agent.humanHistoryLimit=historyLimit}
  current={action:"customers",report:"volume",period:"yesterday"};

  await both("昨天跟哪个客户聊得最多？");
  assert.equal(facts.totalContacts,2);
  assert.equal(facts.teamAndCustomer,0);
  current={...current,filter:"both"};
  await both("只统计双方都发过消息的客户，昨天跟谁聊得最多？");
  assert.equal(facts.totalContacts,0);
  current={...current,period:"today"};
  const mutual=await both("今天双方都发过消息的有谁？");
  assert.equal(facts.totalContacts,1);
  assert.match(mutual.reply,/Avery/);
  const followups=[];
  for(const [report,first] of [
    ["volume","这周跟谁聊得最多？"],["importance","这周哪位客户最重要？"],
    ["risk","这周谁有流失风险？"],["count","这周有多少位客户？"]
  ]){
    current={action:"customers",report,period:"week"};
    const begin=await both(first);
    current={action:"customers",previous:true,period:"lastWeek"};
    const question="那上周呢？";
    const next=await ask(question,begin.focus);
    assert.equal(prior.report,report);
    assert.equal(facts.report,report);
    assert.deepEqual(facts.period,{start:"2024-02-26",end:"2024-03-03"});
    assert.equal(await voice(question),next.reply);
    assert.equal(prior.report,report);
    assert.equal(facts.report,report);
    followups.push({first,question,expected:report,actual:facts.report,reply:next.reply});
  }
  current={action:"customers",report:"importance"};
  batches.length=0;
  const urgent=await both("哪个客户最需要优先处理？");
  assert.match(urgent.reply,/Chris/);
  assert.equal(facts.coverage.reviewed,9);
  assert.equal(facts.coverage.complete,true);
  assert.deepEqual(batches.map(b=>b.length),[8,8]);
  assert.equal(new Set([...batches[0],...facts.people.map((p:any)=>p.ref)]).size,9);
  assert.equal(batches.length,2);
  unknownCandidate=true;
  const invalid=await both("优先跟进哪位客户？");
  assert.equal(facts.readSucceeded,false);
  assert.doesNotMatch(invalid.reply,/Chris|Avery|C9999/);
  unknownCandidate=false;
  const normalLimit=config.agent.humanHistoryLimit;
  config.agent.humanHistoryLimit=5;
  const partial=await both("请分析最重要的客户");
  assert.deepEqual(facts.coverage,{reviewed:5,total:9,offset:0,complete:false,more:true,excerptsPerContact:4});
  current={action:"customers",more:true};
  const last=await ask("继续",partial.focus);
  assert.equal(await voice("继续"),last.reply);
  assert.deepEqual(facts.coverage,{reviewed:4,total:9,offset:5,complete:false,more:false,excerptsPerContact:4});
  config.agent.humanHistoryLimit=normalLimit;
  current={action:"customers",report:"importance"};
  batches.length=0;
  cancelSales=true;
  assert.equal(await voice("哪个客户最重要？"),null);
  assert.equal(batches.length,1);
  cancelSales=false;
  await pool.query("UPDATE boss_numbers SET archive_grant=gen_random_uuid() WHERE wa_id=$1",[boss]);
  console.log("Verified period changes, priority beyond first batch, and revocation on both paths");
  {
    const checks:object[]=[];
    const check=async(question:string,plan:object,inspect:()=>void)=>{
      current={action:"customers",report:"investigate",...plan};
      const preview=await ask(question);
      inspect();
      assert.equal(await voice(question),preview.reply);
      inspect();
      checks.push({question,plan,answer:preview.reply,coverage:facts.coverage});
      return preview.focus;
    };
    current={action:"customers",report:"list",listSize:1};
    const single=await both("Show the latest contact");
    current={action:"contact",previous:true,topic:"chat"};
    const linked=await ask("What did that person ask?",single.focus);
    assert.equal(await voice("What did that person ask?"),linked.reply);
    assert.ok(linked.reply.includes("Jo …"));
    checks.push({question:"What did that person ask?",answer:linked.reply});
    current={action:"contact",topic:"draft",target:"Avery"};
    for(const path of ["admin","boss"]){
      unsupported=true;
      const calls=wrote;
      const text="Draft a reply to Avery";
      if(path==="admin") await ask(text);
      else assert.ok(await voice(text));
      assert.equal(wrote-calls,2);
      assert.match(writerInput.issue,/unverified work/);
      checks.push({question:text,path,expected:"reject unsupported activity and rewrite",writes:wrote-calls});
    }
    const question="Compare Drew and Jules";
    const focus=await check(question,{targets:["Drew","Jules"]},()=>{
      assert.deepEqual(facts.people.map((p:any)=>p.messages[0].hkt),["2024-03-05 23:59","2024-03-06 10:23"]);
      assert.doesNotMatch(JSON.stringify(facts),/Urgent quote|HIDDEN_GROUP|FORBIDDEN|8529000/);
    });
    current={action:"customers",periodOnly:true,period:"yesterday"};
    const verifyDate=()=>{
      assert.equal(facts.people.length,2);
      assert.deepEqual(facts.people.map((p:any)=>p.messages[0].speaker),["outbound","inbound"]);
      assert.ok(facts.people.every((p:any)=>p.messages.length===1 && p.messages[0].hkt.startsWith("2024-03-05")));
    };
    const dated=await ask("Yesterday only",focus);
    verifyDate();
    assert.equal(await voice("Yesterday only"),dated.reply);
    verifyDate();
    checks.push({question:"Yesterday only",answer:dated.reply});
    await check("Compare Drew and Unknown",{targets:["Drew","Unknown"]},()=>{
      assert.equal(facts.unresolvedIndividual,true);
      assert.equal(facts.people,undefined);
    });
    await check("Who needs an urgent quote?",{},()=>{
      assert.equal(facts.coverage.reviewed,9);
      assert.equal(facts.coverage.complete,true);
      assert.match(JSON.stringify(facts.people[8]),/Urgent quote/);
    });
    const jid="85290001998@s.whatsapp.net";
    await pool.query(`INSERT INTO linked_messages(session_id,chat_jid,wa_message_id,raw_type,sent_at,text_body,from_me)
      SELECT $1,$2,'research-'||n,'text','2024-03-06 12:00+08'::timestamptz+n*interval '1 minute',
        CASE WHEN n=1 THEN 'Updated to 14 crates' ELSE 'Thank you' END,false FROM generate_series(1,7) n`,[numberASession,jid]);
    const earlier="Find the earlier correction to our crate count";
    await check(earlier,{},()=>{
      assert.equal(JSON.stringify(facts).split("Updated to 14 crates").length,2);
      assert.equal(facts.coverage.complete,true);
    });
    cancelSales=true;
    const before=wrote;
    assert.equal(await voice(earlier),null);
    assert.equal(wrote,before);
    cancelSales=false;
    await pool.query("UPDATE boss_numbers SET archive_grant=gen_random_uuid() WHERE wa_id=$1",[boss]);
    await pool.query("DELETE FROM linked_messages WHERE session_id=$1 AND chat_jid=$2 AND wa_message_id LIKE 'research-%'",[numberASession,jid]);
    assert.match(await voice(earlier,other)??"",/DENIED/);
    checks.push({question:earlier,disabled:"denied",revoked:"stopped before writing"});
    await writeFile("data/qa/customer-qa.investigation.json",JSON.stringify(checks,null,2));
    console.log("Verified bounded business investigation, named scope, context expansion and grant revocation");
  }
  {
    current={action:"customers",report:"trend",filter:"inbound",period:"today"};
    const trendQuestion="Compare numbers of customers who messaged us today versus yesterday.";
    const checkTrend=()=>{
      assert.equal(facts.totalContacts,4);
      assert.equal(facts.previousContacts,1);
      assert.equal(facts.previousMessages,1);
    };
    await ask(trendQuestion);
    checkTrend();
    assert.ok(await voice(trendQuestion));
    checkTrend();
    await pool.query("INSERT INTO google_account(client_id,client_secret,email,refresh_token) VALUES ('fixture','fixture','office@example.org','fixture')");
    const fake=Object.fromEntries(["Calendar","Gmail","Drive"].map(source=>[source,{limited:false,records:[
      {id:"late",at:"2024-03-05T16:00:00Z",label:"outside date",text:source+"OutsidePeriod"},
      {id:"inside",at:"2024-03-05T15:59:59Z",label:"eligible",text:source+"InsidePeriod"}
    ]}]));
    await pool.query(`INSERT INTO customer_google(chat_id,phone,generation,email,snapshot,checked_at)
      SELECT d.chat_id,d.phone,g.generation,'person@example.org',$1,now() FROM customer_directory d CROSS JOIN google_account g
      WHERE d.session_id=$2 AND d.saved_name='Drew'`,[fake,numberASession]);
    const cases=[];
    for(const [topic,sources,permitted] of [
      ["status",["Calendar"],["Calendar"]],["status",["Gmail","Drive"],["Gmail","Drive"]],
      ["documents",["Drive"],["Drive"]],["documents",undefined,[]],["status",undefined,["Calendar","Gmail","Drive"]]
    ] as const){
      current={action:"contact",topic,target:"Drew",period:"yesterday",sources};
      const question="Drew "+topic+" yesterday, WhatsApp"+(sources?" and "+sources.join(" + ")+" only":"");
      const inspect=(expected:readonly string[])=>{
        assert.match(facts.whatsApp,/2024-03-05 23:59/u);
        assert.doesNotMatch(JSON.stringify(facts),/2024-03-04|OutsidePeriod/u);
        for(const item of ["Calendar","Gmail","Drive"])
          assert.equal(JSON.stringify(facts).includes(item+"InsidePeriod"),expected.includes(item),question);
      };
      const preview=await ask(question);
      inspect([]);
      assert.ok(await voice(question));
      inspect(permitted);
      if(topic==="status" && sources?.[0]==="Calendar"){
        current={action:"contact",periodOnly:true,period:"yesterday"};
        await ask("Only March 5",preview.focus);
        inspect([]);
        assert.ok(await voice("Only March 5"));
        assert.equal(plannerInput.previousReply,undefined);
        assert.equal(writerInput.previousReply,undefined);
        inspect(permitted);
      }
      cases.push({question,permitted,preview:[],verified:true});
    }
    current={action:"contact",topic:"status",target:"Drew",sources:["Calendar"]};
    assert.match(await voice("Drew status with Calendar",other)??"",/DENIED/);
    assert.doesNotMatch(JSON.stringify(facts),/InsidePeriod|OutsidePeriod|Sample task/);
    await pool.query("DELETE FROM google_account WHERE email='office@example.org'");
    await writeFile("data/qa/customer-qa.source-periods.json",JSON.stringify(cases,null,2));
    console.log("Dated and restricted linked facts, preview, voice, follow-up and disabled permission passed");
  }
  const dates:Record<string,string>={"this week":"week","last week":"lastWeek","this month":"month","last month":"lastMonth"};
  for(const {text,filter,date,count} of [...activityScenarios(),...planScenarios()]){
    current={action:"customers",report:count?"count":"list",filter,period:dates[date]??date};
    const rows=expected(date,filter);
    const res=await both(text);
    assert.equal(facts.totalContacts,rows.length,text);
    if(date!=="all")assert.deepEqual(facts.period,{start:periods[date][0],end:periods[date][1]});
    for(const [name] of count?[]:rows)assert.ok(res.reply.includes(name),text);
    assert.doesNotMatch(res.reply,/HIDDEN_GROUP|FORBIDDEN|Number A|Google Drive/);
    data.push({question:text,filter,date,count,expected:rows.length,answer:res.reply});
  }
  console.log(data.length,"generated cohort questions passed on preview and simulated WhatsApp");
  for(const prefix of ["","你看","你觉得","请你分析一下","请问","帮我看看"])for(const who of ["哪个客户","哪位客户","哪一位客户"])for(const [suffix,goal] of [["聊得最多","volume"],["最重要","importance"],["有流失风险","risk"]]){
    current={action:"customers",report:goal};
    const question=prefix+(goal==="volume"?"我跟":"")+who+suffix+"？";
    const res=await both(question);
    assert.ok(res.reply.includes(goal));
    if(goal==="volume") assert.match(res.reply,/Avery …1998 3/);
    data.push({question,answer:res.reply,filter:goal,date:"last 30 days",count:false,expected:goal==="risk"?0:goal==="volume"?3:9});
  }
  current={action:"clarify"};
  const recovered="我想让你通过 database 分析哪个客户最重要。";
  const reviewedScope=await both(recovered);
  assert.equal(facts.report,"importance");
  assert.equal(facts.totalContacts,9);
  assert.ok(handlers.includes("scope"));
  data.push({question:recovered,answer:reviewedScope.reply,filter:"importance",date:"last 30 days",count:false,expected:9});
  for(const a of [""," "])for(const b of [""," "]){
    current={action:"capability"};
    const question="你知道"+a+"Number A"+b+"吗？";
    const res=await both(question);
    assert.match(res.reply,/capability/);
    data.push({question,answer:res.reply,filter:"capability",date:"n/a",count:false,expected:0});
  }
  current={action:"customers",report:"volume"};
  wrong=true;
  const ranking=await both("呃，这一个月内看看我跟哪个客户聊得最多吧。");
  current={action:"correction"};
  assert.equal((await ask("太笨了，听不明白我说话吗？",ranking.focus)).reply,ranking.reply);
  assert.equal(await voice("太笨了，听不明白我说话吗？"),ranking.reply);
  for(const report of ["trend","response","needs","followup","promises","opportunity","complaints"]){
    current={action:"customers",report};
    await both("Business analysis "+report);
    assert.equal(facts.report,report);
    if(report==="trend")assert.equal(facts.messages,14);
    if(report==="followup")assert.equal(facts.waiting,5);
  }
  for(const person of directory)await add(person.saved,person.phone,[["","2024-03-06 13:00",false]],person.marker);
  let named=0;
  for(const {person,kind,text} of customerScenarios()){
    current={action:"contact",target:person.names.find(name=>text.toLowerCase().includes(name.toLowerCase())),topic:kind==="overview"?"summary":kind,whatsappOnly:true};
    const res=await both(text);
    assert.ok(res.reply.includes(person.saved),text);
    assert.ok(JSON.stringify(facts).includes(person.marker),text);
    data.push({question:text,filter:kind,date:"all",count:false,expected:1,answer:res.reply});
    named++;
  }
  console.log(named,"named questions passed on preview and simulated WhatsApp");
  for(let i=0;i<6;i++) await add("Speed "+i,String(85290005000+i),[["","2024-03-06 13:00",false]],"Sample");
  config.agent.humanHistoryLimit=19;
  parallel=true;
  batches.length=0;
  current={action:"customers",report:"importance"};
  const priorityQuestion="哪些客户最需要我优先跟进？";
  await both(priorityQuestion);
  assert.equal(peak,2);
  assert.equal(inFlight,0);
  assert.deepEqual(batches.map(b=>b.length),[8,8,3,8,8,3]);
  assert.equal(facts.coverage.reviewed,19);
  assert.deepEqual(facts.people.map((p:any)=>p.ref),["{C1}","{C9}","{C19}"]);
  phase3.push({question:priorityQuestion,expected:"19 contacts in 3 ordered batches per interface, two in flight",peak,batches:batches.map(b=>b.length)});
  batches.length=0;
  cancelSales=true;
  assert.equal(await voice(priorityQuestion),null);
  assert.equal(batches.length,2);
  assert.equal(inFlight,0);
  phase3.push({question:priorityQuestion,expected:"revocation stops third batch and delivery",batches:batches.length});
  parallel=cancelSales=false;
  config.agent.humanHistoryLimit=normalLimit;
  await pool.query("UPDATE boss_numbers SET archive_grant=gen_random_uuid() WHERE wa_id=$1",[boss]);
  current={action:"contact",target:"Robin"};
  assert.match((await both("my customer Robin")).reply,/CLARIFY/);
  current={action:"customers",report:"count"};
  assert.match(await voice("who?",other)??"",/DENIED/);
  current={action:"remember",write:true,quote:"Prefer short replies"};
  const instruction="Please remember Prefer short replies";
  await ask(instruction);
  await voice(instruction,boss,true);
  approved=false;
  await voice(instruction);
  assert.equal((await pool.query("SELECT count(*)::int n FROM boss_rules")).rows[0].n,0);
  approved=true;
  await voice(instruction);
  current={action:"preferences"};
  assert.match(await voice("rules")??"",/Prefer short replies/);
  assert.doesNotMatch(await voice("rules",other)??"",/Prefer short replies/);
  current={action:"undo",write:true,quote:"undo"};
  await voice("undo");
  assert.equal((await pool.query("SELECT count(*)::int n FROM boss_rules")).rows[0].n,0);
  assert.equal(await approveWrite("add task","todo_add",{},async()=>true),true);
  assert.equal(await approveWrite("add task","calendar_delete",{},async()=>true),false);
  for(const forwarded of [true,false]) {
    current={action:"chat"};
    await voice("用简体中文回答",boss,forwarded);
    current={action:"remember",previous:true,write:true,quote:"记住上一句"};
    await voice("记住上一句");
    assert.equal((await pool.query("SELECT * FROM boss_rules WHERE rule='用简体中文回答'")).rowCount,forwarded?0:1);
  }
  const pending=async()=> (await pool.query("SELECT rule_pending FROM agent_runs ORDER BY id DESC LIMIT 1")).rows[0].rule_pending;
  const due=new Date((await pool.query("SELECT now()+interval '2 minutes' t")).rows[0].t);
  current={action:"schedule",write:true,quote:"daily",report:"list",filter:"waiting",minute:hongKongNow(due).minutes};
  current={...current,target:"EXTRA_FIELD"};
  const confirmation=await voice("daily EXTRA_FIELD");
  assert.ok(confirmation);
  assert.match(confirmation,/true/);
  await checkReply(confirmation,"memory-api");
  const proposal=await pending();
  assert.equal(proposal.plan.action,"schedule");
  assert.equal(proposal.plan.target,undefined);
  assert.equal(proposal.plan.quote,undefined);
  assert.equal(proposal.plan.minute,hongKongNow(due).minutes);
  assert.equal((await pool.query("SELECT * FROM yuni_reports")).rowCount,0);
  current={action:"confirm"};
  await voice("confirm");
  assert.equal((await pool.query("SELECT * FROM yuni_reports")).rowCount,1);
  await Promise.all([runReports(due),runReports(due)]);
  await runReports(due);
  assert.equal(deliveries.length,1);
  const scheduled=deliveries.pop()!;
  assert.equal(scheduled.to,boss);
  await checkReply(scheduled.body,"archive-api");
  const job=(await pool.query("SELECT id FROM yuni_reports")).rows[0].id;
  current={action:"cancel",id:job,quote:"cancel",write:true};
  await voice("cancel 9"+job);
  assert.equal(await pending(),null);
  await voice("cancel "+job);
  assert.equal((await pending()).plan.id,job);
  await pool.query("UPDATE boss_numbers SET archive_grant=gen_random_uuid() WHERE wa_id=$1",[boss]);
  current={action:"confirm"};
  await voice("confirm");
  assert.equal((await pool.query("SELECT id FROM yuni_reports WHERE enabled")).rowCount,1);
  current={action:"schedule",write:true,quote:"monitor",report:"followup",filter:"waiting",minute:480,event:true};
  await voice("monitor");
  current={action:"confirm"};
  await voice("confirm");
  await pool.query(`INSERT INTO linked_messages(session_id,chat_jid,wa_message_id,raw_type,sent_at,text_body,from_me)
    VALUES($1,'85290001998@s.whatsapp.net',$2,'text',now()-interval '1 minute','Need help',false)`,[numberASession,randomUUID()]);
  await Promise.all([runReports(due),runReports(due)]);
  await runReports(due);
  assert.equal(deliveries.length,1);
  assert.equal(deliveries.pop()?.to,boss);
  const newEvent=()=>pool.query(`INSERT INTO linked_messages(session_id,chat_jid,wa_message_id,raw_type,sent_at,text_body,from_me)
    VALUES($1,'85290001998@s.whatsapp.net',$2,'text',now(),'Still waiting',false)`,[numberASession,randomUUID()]);
  const activeJob=(await pool.query("SELECT id FROM yuni_reports WHERE event AND enabled")).rows[0].id;
  const eventCursor=async()=>(await pool.query("SELECT last_observed FROM yuni_reports WHERE id=$1",[activeJob])).rows[0].last_observed;
  const previousCursor=await eventCursor();
  await newEvent();
  fault="writer/timeout";
  await runReports(due);
  assert.equal(await eventCursor(),previousCursor);
  assert.equal(deliveries.length,0);
  fault="";
  await Promise.all([runReports(due),runReports(due)]);
  await runReports(due);
  assert.equal(deliveries.length,1);
  assert.equal(deliveries.pop()?.to,boss);
  assert.notEqual(await eventCursor(),previousCursor);
  assert.equal((await pool.query("SELECT 1 FROM yuni_report_runs WHERE report_id=$1 AND state='sent' AND attempts=2",[activeJob])).rowCount,1);
  await newEvent();
  let attempts=0;
  const uncertain=async()=>{attempts++; throw Error("Simulated lost receipt")};
  await Promise.all([runReports(due,uncertain),runReports(due,uncertain)]);
  await runReports(due,uncertain);
  assert.equal(attempts,1);
  assert.equal((await pool.query("SELECT 1 FROM yuni_report_runs WHERE report_id=$1 AND state='unknown'",[activeJob])).rowCount,1);
  await newEvent();
  revokeReview=true;
  await runReports(due,uncertain);
  assert.equal(revokeReview,false);
  assert.equal(attempts,1);
  await pool.query("UPDATE boss_numbers SET archive_grant=(SELECT grant_id FROM yuni_reports WHERE id=$2) WHERE wa_id=$1",[boss,activeJob]);
  current={action:"cancel",id:activeJob,quote:"cancel",write:true};
  await voice("cancel "+activeJob);
  await pool.query("UPDATE agent_runs SET finished_at=now()-interval '16 minutes' WHERE id=(SELECT max(id) FROM agent_runs)");
  current={action:"confirm"};
  await voice("confirm");
  assert.equal((await pool.query("SELECT 1 FROM yuni_reports WHERE id=$1 AND enabled",[activeJob])).rowCount,1);
  current={action:"cancel",id:activeJob,quote:"cancel",write:true};
  await voice("cancel "+activeJob);
  const memory=api.replace("agent-chat","memory");
  assert.equal((await fetch(memory)).status,401);
  assert.equal((await (await fetch(memory,{headers})).json()).reports,1);
  current={action:"confirm",id:job};
  await voice("confirm");
  assert.equal((await pool.query("SELECT 1 FROM yuni_reports WHERE id=$1 AND enabled",[activeJob])).rowCount,0);
  assert.equal((await pool.query("SELECT 1 FROM yuni_reports WHERE id=$1 AND enabled",[job])).rowCount,1);
  console.log("Schedule confirmation scope, expiry, cancellation, revocation, concurrent claims and uncertain sends passed");


  const stats=await fetch(memory,{headers});
  assert.equal(stats.status,200);
  const dashboard=await stats.text();
  assert.doesNotMatch(dashboard,/用简体中文回答|Prefer short replies|8529000/);
  assert.equal(JSON.parse(dashboard).reports,0);
  const request={method:"POST",headers:{Authorization:headers.Authorization,"Content-Type":"application/json"},body:"{}"};
  assert.equal((await fetch(memory+"/preview",request)).status,403);
  assert.equal((await fetch(api,request)).status,403);
  assert.equal((await fetch(api,{...request,headers,body:JSON.stringify({text:"x".repeat(4097)})})).status,400);
  const stored=await pool.query(`SELECT 1 FROM messages WHERE source IN ('archive-api','memory-api') AND
    (raw<>'{}'::jsonb OR text_body LIKE '%MODEL%' OR text_body LIKE '%Avery%')`);
  assert.equal(stored.rowCount,0);
  current={action:"customers",report:"volume"};
  const runApi=api.replace("agent-chat","agent-runs")+"?limit=1";
  assert.equal((await fetch(runApi)).status,401);
  const latest=async()=>{
    const res=await fetch(runApi,{headers});
    assert.equal(res.status,200);
    const [row]=await res.json();
    assert.ok(row.wait_ms>=0 && row.total_ms>=0);
    for(const event of row.stages) {
      assert.ok(Number.isInteger(event.ms) && event.ms>=0);
      assert.ok(Object.keys(event).every(k=>["stage","ms","reason","attempt","http"].includes(k)));
    }
    assert.doesNotMatch(JSON.stringify(row.stages),/PRIVATE_CANARY|Avery|8529000|fixture|简体/);
    return row;
  };
  for(const [stage,reason,question] of [...probes,["writer","truncated","what about avery"]]){
    fault=stage+"/"+reason;
    const response=await fetch(api,{method:"POST",headers,body:JSON.stringify({text:question})});
    assert.equal(response.status,503);
    assert.equal(response.headers.get("cache-control"),"no-store");
    const failure=await response.json();
    assert.doesNotMatch(JSON.stringify(failure),/PRIVATE_CANARY|Avery|8529000|fixture|Settings|AI models/i);
    assert.equal(failure.stage,stage);
    assert.equal(failure.reason,reason);
    recovery.push({question,expected:{stage,reason},failure:{...failure,focus:undefined}});
  }
  await pool.query("UPDATE llm_routes SET enabled=false");
  const missing=await fetch(api,{method:"POST",headers,body:JSON.stringify({text:"hello"})});
  assert.equal(missing.status,503);
  const absent=await missing.json();
  assert.equal(absent.reason,"missing_model");
  assert.match(absent.error,/Settings/);
  recovery.push({question:"hello",expected:{stage:"planner",reason:"missing_model"},failure:{...absent,focus:undefined}});
  await pool.query("UPDATE llm_routes SET enabled=true");
  const checked=[];
  for(const [stage,reason,question] of probes){
    fault=stage+"/"+reason;
    assert.equal(await voice(question),null);
    const {status,delivery_state,stages}=await latest();
    assert.equal(status,"failed");
    assert.equal(delivery_state,null);
    assert.equal(stages.at(-1).stage,stage);
    assert.equal(stages.at(-1).reason,reason);
    if(reason==="provider")assert.equal(stages.at(-1).http,429);
    assert.equal(stages.filter((e:{stage:string})=>e.stage===stage).length,reason==="timeout" || reason==="provider" ? 1:2);
    checked.push({question,expected:{stage,reason},actual:stages.at(-1),sent:false});
  }
  fault="";
  wrong=true;
  assert.match(await voice("谁聊得最多？")??"",/Avery/);
  const recoveredTrace=await latest();
  assert.equal(recoveredTrace.stages.at(-1).stage,"delivery");
  assert.ok(recoveredTrace.stages.some((e:{reason:string})=>e.reason==="rejected"));
  assert.equal(recoveredTrace.status,"replied");
  revoke=true;
  assert.equal(await voice("rank"),null);
  assert.equal((await latest()).stages.at(-1).reason,"access");
  fail=true;
  assert.equal(await voice("rank"),null);
  assert.equal((await pool.query("SELECT 1 FROM agent_runs WHERE status='running'")).rowCount,0);
  assert.ok(handlers.includes("sales") && reviewed>reviewedBeforeStandardCases && wrote-writtenBeforeStandardCases>reviewed-reviewedBeforeStandardCases);
  await exportQA(data);
  await writeFile("data/qa/customer-qa.phase3.json",JSON.stringify(phase3,null,2));
  await writeFile("data/qa/customer-qa.recovery.json",JSON.stringify(recovery,null,2));
  await writeFile("data/qa/customer-qa.followups.json",JSON.stringify(followups,null,2));
  await writeFile("data/qa/customer-qa.diagnostics.json",JSON.stringify(checked,null,2));
  console.log(checked.length,"stage failures, safe diagnostics, retry recovery and access checks passed");
  console.log(data.length,"new QA rows, source isolation, retries, confirmation, private monitoring, revocation and terminal model failure passed");
}finally{
  mock.timers.reset();
  globalThis.fetch=original;
  server.close();
  await pool.end();
}
