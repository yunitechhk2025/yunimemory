import assert from "node:assert/strict";
import {randomBytes,randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {addDays,hongKongNow} from "../src/hk-time.ts";
import {textDelivery,receiptFailure} from "./challenge/evaluation.ts";
import pg from "pg";

const questions=(await readFile("/dev/stdin","utf8")).trim().split(/\r?\n/u);
assert.equal(questions.length,3);
const admin=new URL(process.env.YUNI_TEST_DATABASE_URL??"");
assert.ok(admin.protocol==="postgresql:" && admin.hostname==="127.0.0.1" && !admin.search && !admin.hash);
const client=new pg.Client({connectionString:admin.href});
const name="yuni_directory_"+randomBytes(8).toString("hex");
const today=hongKongNow().date;
const yesterday=addDays(today,-1);
const boss="85290007111",other="85290007222",guest="85290007333";
const rows:{path:string;check:string;pass:boolean;calls:string[]}[]=[];
const version=process.argv[2];
assert.ok(version==="v1" || version==="v2");
await client.connect();
try{
  await client.query("CREATE DATABASE "+name);
  try{
    delete process.env.YUNI_GEMINI_KEY;
    delete process.env.YUNI_FLASH_LITE_ONLY;
    Object.assign(process.env,{DATABASE_URL:new URL("/"+name,admin).href,ADMIN_PASSWORD:"fixture-only",
      WA_HUMAN_SOURCE:"linked",WA_AGENT_PHONE_NUMBER_ID:"challenge",WA_AGENT_ACCESS_TOKEN:"fixture",
      WA_AGENT_APP_SECRET:"fixture",WA_AGENT_VERIFY_TOKEN:"fixture",GRAPH_BASE_URL:"https://graph.invalid",
      GRAPH_API_VERSION:"",AGENT_HUMAN_HISTORY_LIMIT:"30",LLM_MODEL:"fixture",LLM_API_KEY:"fixture",
      LLM_BASE_URL:"https://planner.invalid",YUNI_V2_ALL:version==="v2"?"1":"0",YUNI_V2_PREVIEW:"0",YUNI_V2_BOSSES:""});
    const {pool,applySchema}=await import("../src/db.ts");
    const {numberADigits,numberASession}=await import("../src/number-a.ts");
    const {createApp}=await import("../src/app.ts");
    const {replyToAgentConversations}=await import("../src/conversation/agent.ts");
    const original=globalThis.fetch;
    const server=createApp(()=>assert.fail("Unexpected background job")).listen(0,"127.0.0.1");
    try{
      if(!server.listening) await once(server,"listening");
      const address=server.address();
      assert.ok(address && typeof address==="object");
      const api="http://127.0.0.1:"+address.port+"/admin/api/agent-chat";
      await applySchema();
      await applySchema();
      assert.equal((await original(api,{method:"POST"})).status,401);
      const headers={Authorization:"Basic "+Buffer.from("admin:fixture-only").toString("base64"),"X-Requested-With":"yunimemory","Content-Type":"application/json"};
      assert.equal((await original(new URL("/health",api))).status,200);
      assert.equal((await original(api,{method:"POST",headers:{Authorization:headers.Authorization}})).status,403);
      const ids=new Map<string,string>();
      for(const who of [boss,other,guest]){
        const {rows:[cv]}=await pool.query(`WITH c AS (INSERT INTO contacts(wa_id) VALUES ($1) RETURNING id)
          INSERT INTO conversations(contact_id,business_phone_number_id,channel) SELECT id,'challenge','agent' FROM c RETURNING id`,[who]);
        ids.set(who,cv.id);
        if(who!==guest) await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1)",[who]);
      }
      await pool.query("INSERT INTO linked_sessions(id,phone) VALUES ($1,$2) ON CONFLICT(id) DO UPDATE SET phone=$2",[numberASession,numberADigits]);
      const add=async(i:number,label:string,day:string,team:boolean,second:number,group=false,profile?:string)=>{
        const phone=String(85290004000+i),jid=phone+"@s.whatsapp.net";
        await pool.query(`INSERT INTO linked_chats(session_id,jid,phone_digits,saved_name,notify_name,is_group)
          VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,[numberASession,jid,phone,label,profile,group]);
        await pool.query(`INSERT INTO linked_messages(session_id,chat_jid,wa_message_id,raw_type,sent_at,text_body,from_me)
          VALUES($1,$2,$3,'text',$4::date::timestamp AT TIME ZONE 'Asia/Hong_Kong' + $5 * interval '1 second',$6,$7)`,
          [numberASession,jid,randomUUID(),day,second,"fixture",team]);
      };
      await add(1,"F01 BNI",today,false,0);
      await add(2,"F02 bni",yesterday,true,0);
      await add(3,"F03 BNI",today,false,0);
      await add(3,"F03 BNI",today,true,1);
      await add(4,"F04",today,false,0,false,"Profile BNI");
      await add(5,"F05 BNI",yesterday,false,-1);
      await add(6,"F06 BNI",today,false,0,true);
      const sends:{id:string;to:string;type:string;body:string}[]=[];
      let which=0,focus:string|undefined,calls:string[]=[],ruleSeen=false,priorSeen=false;
      let directConsent=false,doubledError=false,faults=false,badRule=false,stalePlan=false,refuse=false;
      const seenQueries:string[]=[];
      let traceProbe:"none"|"valid"|"swap"="none";
      let probePage=false,sourceAttempted=false;
      let revokeDuring=false,hasRawHistory=false,forward=false;
      globalThis.fetch=async (url,init)=>{
        const payload=JSON.parse(String(init?.body));
        if(String(url)==="https://graph.invalid/challenge/messages"){
          const id=randomUUID();
          if(payload.type==="text") sends.push({id,to:payload.to,type:payload.type,body:payload.text.body});
          return Response.json({messages:[{id}]});
        }
        assert.equal(String(url),"https://planner.invalid/chat/completions");
        const role=String(payload.messages[0].content).split(".")[0].replace("Yuni role ","");
        const input=JSON.parse(payload.messages[1].content);
        const f=input.facts;
        calls.push(role);
        const period=which===0?2:"today";
        let out;
        if(role==="planner"){
          priorSeen=Boolean(input.resumableTasks?.length);
          hasRawHistory=Boolean(input.previousReply);
          out=doubledError?{action:"customers",language:"cantonese",period:2,report:"list",filter:"all",listSize:"all",selection:{term:"BNI E",source:"saved",absent:false}}:
            faults && which===2?{action:"remember",period:"all",language:"cantonese",previous:true,write:true,selection:"standard"}:
            faults && which===0?{action:"customers",language:"cantonese",period:"yesterday",report:"list",filter:"all",listSize:"all",selection:{term:"BNI E",source:"chat",absent:false}}:
            stalePlan?{action:"customers",language:"cantonese",period:"today",periodQuote:"今日",report:"list",listSize:"unspecified",filter:"all",selection:"previous",previous:true}:
            traceProbe!=="none"?{action:"customers",language:"cantonese",period:2,report:"investigate",filter:"all",selection:"standard"}:
            probePage?{action:"customers",language:"cantonese",period:"unchanged",report:"list",filter:"waiting",more:true,previous:true,selection:"previous",listSize:"unspecified"}:
            which===2?{language:"cantonese",action:"remember",period:"all",quote:questions[2],write:true}:
            {action:"customers",language:"cantonese",period,report:which===0?"list":"followup",
              filter:"all",listSize:which===0?"all":"unspecified",
              selection:which===0?{term:"BNI",source:"chat",absent:false}:"standard"};
        }else if(role==="scope review"){
          const rule=input.rules?.find((r:{rule:string})=>r.rule===questions[2].normalize("NFKC"));
          ruleSeen=Boolean(rule);
          const last=input.observations?.at(-1);
          if(last) seenQueries.push((last.query.selection.source??last.query.filter)+"/"+last.contacts);
          if(revokeDuring) await pool.query("UPDATE boss_numbers SET archive_grant=NULL WHERE wa_id=$1",[boss]);
          out=traceProbe!=="none" || faults && which===0 && calls.filter(r=>r==="scope review").length===1?{tool:"existing",period:"today"}:
            faults && which===1 && calls.filter(r=>r==="scope review").length===1?{tool:"list",period,size:"all",language:"cantonese",selection:"standard"}:{tool:"list",filter:which===0?"all":"waiting",period,selection:which===0?{term:doubledError?"BNI E":"BNI",source:"saved",absent:false}:"standard",
            size:"all",language:"cantonese"};
        }else if(role==="memory source") out={rule:badRule?"ungrounded":questions[2],usePrevious:false};
        else if(role==="consent") {
          if(version==="v2") directConsent=input.current===questions[2] && input.operation?.action==="remember" &&
            input.operation.quote===input.current && input.operation.previous===false &&
            Object.keys(input.operation).sort().join(",")==="action,previous,quote" && !("confirmation" in input);
          if(faults) assert.ok(input.operation?.previous===false && input.operation.quote===questions[2],"wrong consent target");
          out={approved:!refuse,...(version==="v2" && {listLayout:"numbered",formatQuote:"point form"})};
        }else if(role==="sales" && traceProbe!=="none"){
          const person=f.people.find((p:{messages:{body:string}[]})=>p.messages.some(m=>m.body==="BNI"));
          if(!sourceAttempted && person){
            sourceAttempted=true;
            out={next:false,older:[],lead:{ref:person.ref,source:person.messages[0].source,term:"BNI"}};
          }else out={next:false,older:[]};
        }
        else if(role==="sales") out={analysis:"fixture"};
        else if(role==="writer" && traceProbe!=="none"){
          const people=f.people.filter((p:{messages:{body:string}[]})=>p.messages.some(m=>m.body==="BNI"));
          assert.equal(people.length,2,"Missing grounded lead");
          assert.ok(people.every((p:{messages:{messageId?:string}[]})=>!p.messages[0].messageId));
          out={answer:[f.coverage.reviewed,f.coverage.total,people[0].ref+"["+people[traceProbe==="swap"?1:0].messages[0].source+"]",
            people[1].ref+"["+people[1].messages[0].source+"]"].join(" ")};
        }
        else if(role==="writer" && faults && which===2) out={answer:"unverified promise"};
        else if(role==="writer") out={answer:f.customerSearchAllowed===false?"No archive access.":
          f.report==="list"?f.totalContacts+" / "+f.shown+" "+(f.contactBlock??""):
          f.report==="followup"?f.people.map((p:{ref:string})=>p.ref).join(" "):
          f.verifiedRule?"saved":"read only"};
        else{
          assert.equal(role,"verifier");
          out={valid:true,requested:f.selection??"standard",unsupportedClaims:[],needsDiscussion:false};
        }
        return Response.json({choices:[{message:{content:JSON.stringify(out)},finish_reason:"stop"}]});
      };
      async function turn(path:"admin"|"boss"|"other",index:number,denied=false){
        which=index; calls=[];seenQueries.length=0;ruleSeen=false;priorSeen=false;
        const text=questions[index];
        if(path==="admin"){
          const res=await original(api,{method:"POST",headers,body:JSON.stringify({text,focus})});
          const result=await res.json();
          if(traceProbe==="swap" && res.status===503 && result.reason==="rejected" && !result.reply) return "blocked";
          assert.equal(res.status,200,JSON.stringify({stage:result.stage,reason:result.reason}));
          focus=result.focus;
          return String(result.reply);
        }
        const who=path==="other"?other:boss,cv=ids.get(who);
        const {rows:[trigger]}=await pool.query(`INSERT INTO messages(wa_message_id,conversation_id,direction,type,text_body,sent_at,raw,source)
          VALUES ($1,$2,'inbound','text',$3,now(),$4,'webhook') RETURNING id`,[randomUUID(),cv,text,forward?{context:{forwarded:true}}:{}]);
        await replyToAgentConversations();
        const sent=sends.splice(0);
        const {rows:[receipt]}=await pool.query(`SELECT r.archive_grant,r.status,r.delivery_state,t.subject,m.wa_message_id
          FROM agent_runs r LEFT JOIN agent_turn_memory t ON t.run_id=r.id LEFT JOIN messages m ON m.id=r.reply_message_id
          WHERE r.conversation_id=$1 AND r.trigger_message_id=$2`,[cv,trigger.id]);
        if((revokeDuring || traceProbe==="swap") && sent.length===0 && !receipt.subject && receipt.status==="failed") return "blocked";
        const delivery=textDelivery(sent,who);
        assert.ok(delivery,"Missing or duplicate delivery");
        assert.equal(receiptFailure(receipt,delivery.id,denied),undefined);
        return String(delivery.answer);
      }
      const check=(path:string,check:string,pass:boolean)=>rows.push({path,check,pass,calls:[...calls]});
      const idsIn=(text:string)=>text.match(/F\d+/gu)?.join(",")??"";
      for(const path of ["admin","boss"] as const){
        const labels=await turn(path,0);
        check(path,"wrong source repaired",idsIn(labels)==="F03,F01,F02" && labels.includes(yesterday) && labels.includes(today));
        if(version==="v2") check(path,"observed zero text then three labels",seenQueries.join(",")==="chat/0,saved/3");
        const waiting=await turn(path,1);
        check(path,"today fresh waiting list",idsIn(waiting)==="F01,F04" && !waiting.includes(yesterday) && waiting.split("\n").filter(s=>s.includes("F0")).length===2);
        if(version==="v2") check(path,"last inbound HKT times",waiting.includes("HKT") && waiting.match(/00:00/gu)?.length===2);
        check(path,"prior task available",priorSeen);
        check(path,"no prior private roster in planner",!hasRawHistory);
        const reply=await turn(path,2);
        if(version==="v2" && path==="boss") check(path,"verified format receipt",reply.includes("已儲存") && reply.includes("逐項編號") && !calls.includes("writer"));
        const rules=await pool.query("SELECT boss_wa_id FROM boss_rules");
        check(path,"personal storage",path==="admin"?rules.rowCount===0:rules.rowCount===1 && rules.rows[0].boss_wa_id===boss);
      }
      await pool.query("UPDATE agent_turn_memory SET expires_at=now()-interval '1 second'");
      for(const path of ["boss","admin","other"] as const){
        const result=await turn(path,1);
        const numbered=/^1\. F01/mu.test(result) && /^2\. F04/mu.test(result);
        check(path,"numbering isolation",path==="boss"?numbered && ruleSeen && !priorSeen:!numbered && !ruleSeen);
      }
      if(version==="v2"){
        for(const path of ["admin","boss"] as const){
          await turn(path,0);
          stalePlan=true;
          const fresh=await turn(path,1);
          stalePlan=false;
          check(path,"stale selection discarded",idsIn(fresh)==="F01,F04" && seenQueries.join(",")==="waiting/2");
        }
        doubledError=true;
        for(const path of ["boss","admin"] as const){
          const corrected=await turn(path,0);
          check(path,"spoken length overrides a repeated transcription error",idsIn(corrected)==="F03,F01,F02" && seenQueries.join(",")==="saved/3");
        }
        doubledError=false;
        faults=true;
        const unsupported=await turn("admin",2);
        check("admin","no unverified promise",unsupported.includes("未儲存") && !calls.includes("writer"));
        const saved=await turn("other",2);
        const stored=await pool.query(`SELECT h.list_layout,h.trigger_id=h.source_id AS same FROM boss_rule_history h
          WHERE h.boss_wa_id=$1 AND h.after_rule=$2`,[other,questions[2].normalize("NFKC")]);
        check("other","direct preference review excludes planner guesses and pending confirmation flags",directConsent);
        check("other","current rule repaired before consent",stored.rows[0]?.same && stored.rows[0]?.list_layout==="numbered" &&
          calls.includes("consent") && !calls.includes("writer") && saved.includes("逐項編號"));
        await pool.query("DELETE FROM boss_rules WHERE boss_wa_id=$1",[other]);
        badRule=true;
        const ungrounded=await turn("other",2);
        check("other","ungrounded preference blocked",!calls.includes("consent") && !calls.includes("writer") && ungrounded.includes("未能確認") &&
          (await pool.query("SELECT 1 FROM boss_rules WHERE boss_wa_id=$1",[other])).rowCount===0);
        badRule=false;
        for(const path of ["admin","boss"] as const){
          const labels=await turn(path,0);
          check(path,"reject unexamined zero fallback",idsIn(labels)==="F03,F01,F02" && labels.includes(today) && labels.includes(yesterday) &&
            calls.filter(role=>role==="scope review").length===3);
          const fresh=await turn(path,1);
          check(path,"repair omitted waiting filter",idsIn(fresh)==="F01,F04" && calls.filter(role=>role==="scope review").length>=2);
        }
        faults=false;
      }
      refuse=true;
      await turn("other",2);
      refuse=false;
      check("other","denied consent never writes",(await pool.query("SELECT 1 FROM boss_rules WHERE boss_wa_id=$1",[other])).rowCount===0);
      forward=true;
      await turn("other",2);
      forward=false;
      check("other","forward cannot save",(await pool.query("SELECT 1 FROM boss_rules WHERE boss_wa_id=$1",[other])).rowCount===0);
      for(let i=7;i<27;i++) await add(i,"F"+i,today,false,0);
      const many=await turn("boss",1);
      check("boss","no sampled cutoff",idsIn(many).split(",").length===22 && many.includes("22. F26"));
      if(version==="v2"){
        await pool.query("UPDATE linked_messages SET text_body='BNI' WHERE chat_jid IN ($1,$2)",
          ["85290004001@s.whatsapp.net","85290004026@s.whatsapp.net"]);
        for(const path of ["admin","boss"] as const){
          traceProbe="valid";sourceAttempted=false;
          const sourced=await turn(path,0);
          check(path,"issued source finds second chat",sourceAttempted && idsIn(sourced)==="F01,F26" && !sourced.includes("[M"));
          traceProbe="swap";sourceAttempted=false;
          const mismatch=await turn(path,0);
          check(path,"mismatched source blocked",mismatch==="blocked" && sourceAttempted && calls.includes("writer"));
          traceProbe="none";
        }
      }
      for(let i=27;i<170;i++) await add(i,"F"+i+" "+"測".repeat(40),today,false,0);
      for(const path of ["admin","boss"] as const){
        const page=await turn(path,1);
        const count=idsIn(page).split(",").length;
        check(path,"length and partial scope",page.length<=4096 && count>22 && count<165 &&
          page.includes(count+"/165") && (path==="admin" || page.includes(count+". F"+(count+4))));
        if(version==="v2"){
          probePage=true;
          let all=idsIn(page).split(",");
          for(let i=0;i<6 && all.length<165;i++){
            const next=await turn(path,1);
            assert.ok(next.length<=4096);
            all=all.concat(idsIn(next).split(","));
          }
          const expected=["F01","F04",...Array.from({length:163},(_,i)=>"F"+(i+7))];
          check(path,"cursor covers exact ordered set",all.join(",")===expected.join(","));
          probePage=false;
        }
      }
      if(version==="v2"){
        revokeDuring=true;
        const blocked=await turn("boss",0);
        check("boss","revoked during decision",blocked==="blocked" && calls.at(-1)==="scope review");
        revokeDuring=false;
      }
      await pool.query("UPDATE boss_numbers SET archive_grant=NULL WHERE wa_id=$1",[boss]);
      const denied=await turn("boss",1,true);
      check("boss","revoked before turn",!priorSeen && !calls.includes("scope review") && denied==="No archive access.");
      if(version==="v2"){
        await pool.query("UPDATE boss_numbers SET archive_grant=$1 WHERE wa_id=$2",[randomUUID(),boss]);
        await turn("boss",0);
        check("boss","replacement grant cannot resume previous task",!priorSeen && !hasRawHistory);
        const {identify}=await import("../src/intelligence/owner.ts");
        const {directoryEnabled}=await import("../src/intelligence/directory.ts");
        const {rows:[run]}=await pool.query(`WITH m AS (
          INSERT INTO messages(wa_message_id,conversation_id,direction,type,text_body,sent_at,raw,source)
          VALUES ($1,$2,'inbound','text',$3,now(),'{}','webhook') RETURNING id,conversation_id)
          INSERT INTO agent_runs(conversation_id,trigger_message_id,status)
          SELECT conversation_id,id,'running' FROM m RETURNING id,trigger_message_id`,[randomUUID(),ids.get(guest),questions[0]]);
        const request={conversationId:ids.get(guest)!,afterId:"0",triggerMessageId:run.trigger_message_id};
        calls=[];
        check("guest","rollout never creates a boss identity",directoryEnabled(guest) &&
          !await identify(run.id,{...request,waId:guest}) && !await identify(run.id,{...request,waId:boss}));

      }
      await mkdir("data/qa",{recursive:true});
      await writeFile("data/qa/customer-qa.directory-"+version+".json",JSON.stringify({version,simulated:true,rows},null,2));
      console.table(rows.map(({path,check,pass})=>({path,check,pass})));
      assert.equal(rows.length,version==="v1"?19:45,"Required replay coverage missing");
      if(rows.some(r=>!r.pass)) process.exitCode=1;
    } finally { globalThis.fetch=original; server.close(); await pool.end(); }
  } finally { await client.query("DROP DATABASE "+name); }
} finally { await client.end(); }
