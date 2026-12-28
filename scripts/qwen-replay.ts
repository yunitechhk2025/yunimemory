import assert from "node:assert/strict";
import {randomBytes,randomUUID} from "node:crypto";
import {once} from "node:events";
import {readFile} from "node:fs/promises";
import {addDays,hongKongNow} from "../src/hk-time.ts";
import {textDelivery,receiptFailure} from "./challenge/evaluation.ts";
import pg from "pg";
const limit=Number(process.env.QWEN_TEST_LIMIT);
assert.ok(Number.isSafeInteger(limit) && limit>=1 && limit<=12);
const dry=process.argv[2]==="dry";
const outcomes:{correct:boolean}[]=[];
let requests=0,stopped=false;

const questions=(await readFile("/dev/stdin","utf8")).trim().split(/\r?\n/u);
assert.equal(questions.length,3);
const admin=new URL(process.env.YUNI_TEST_DATABASE_URL??"");
assert.ok(admin.protocol==="postgresql:" && admin.hostname==="127.0.0.1" && !admin.search && !admin.hash);
const client=new pg.Client({connectionString:admin.href});
const name="yuni_directory_"+randomBytes(8).toString("hex");
const today=hongKongNow().date;
const yesterday=addDays(today,-1);
const boss="85290007111",other="85290007222";
await client.connect();
try{
  await client.query("CREATE DATABASE "+name);
  try{

    if(dry) Object.assign(process.env,{YUNI_QWEN_KEY:"fixture-aaaaaaaaaaaaaaaa",YUNI_QWEN_BASE_URL:"https://dashscope-intl.aliyuncs.com/compatible-mode/v1"});
    else assert.match(process.env.PRIOR_MODEL??"",/^qwen/iu);
    Object.assign(process.env,{DATABASE_URL:new URL("/"+name,admin).href,ADMIN_PASSWORD:"fixture-only",
      WA_HUMAN_SOURCE:"linked",WA_AGENT_PHONE_NUMBER_ID:"challenge",WA_AGENT_ACCESS_TOKEN:"fixture",
      WA_AGENT_APP_SECRET:"fixture",WA_AGENT_VERIFY_TOKEN:"fixture",GRAPH_BASE_URL:"https://graph.invalid",
      GRAPH_API_VERSION:"",AGENT_HUMAN_HISTORY_LIMIT:"30",YUNI_FLASH_LITE_ONLY:"true",YUNI_V2_ALL:"1",
      YUNI_GEMINI_KEY:"fixture-not-for-requests",YUNI_TEXT_PROVIDER:"qwen-plus"});
    const {qwen}=await import("../src/qwen.ts");
    if(!qwen) throw Error("Model setup failed");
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
      for(const who of [boss,other]){
        const {rows:[cv]}=await pool.query(`WITH c AS (INSERT INTO contacts(wa_id) VALUES ($1) RETURNING id)
          INSERT INTO conversations(contact_id,business_phone_number_id,channel) SELECT id,'challenge','agent' FROM c RETURNING id`,[who]);
        ids.set(who,cv.id);
        await pool.query("INSERT INTO boss_numbers(wa_id) VALUES ($1)",[who]);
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
      const {safeTimings}=await import("../src/diagnostics.ts");
      const deliveries:any[]=[];
      const steps:{stage:string;http:number;labels:string[]}[]=[];
      globalThis.fetch=async(url,init)=>{
        if(String(url)==="https://graph.invalid/challenge/messages"){
          const payload=JSON.parse(String(init?.body)),id=randomUUID();
          if(payload.type==="text")deliveries.push({id,to:payload.to,type:payload.type,body:payload.text.body});
          return Response.json({messages:[{id}]});
        }
        const body=JSON.parse(String(init?.body));
        if(stopped || requests>=limit || String(url)!==qwen.baseUrl+"/chat/completions" ||
          new Headers(init?.headers).get("Authorization")!=="Bearer "+qwen.apiKey ||
          init?.method!=="POST" || init.redirect!=="error" || body.model!==qwen.model || body.enable_thinking!==false ||
          !body.messages.every((m:{content:unknown})=>typeof m.content==="string")) {
          stopped=true;
          throw Error("Out of scope");
        }
        const stage=/^Yuni role ([a-z ]{1,24})\./u.exec(body.messages[0].content)?.[1]??"other";
        requests++;
        const res=dry?new Response("{}",{status:429}):await original(url,init).catch(()=>{stopped=true;throw Error("Network failure")});
        if(!res.ok) stopped=true;
        const labels:string[]=[];
        if(res.ok){
          try{
            const value=JSON.parse((await res.clone().json()).choices[0].message.content);
            if(value.selection?.term)labels.push("literal="+String(questions[0].includes(value.selection.term)),"polarity="+typeof value.selection.absent);
            if(value.quote)labels.push("format="+String(value.quote.includes("point form")));
            for(const k of ["report","listSize","action","tool","filter","period","source","previous","write","listLayout","approved"]){
              const item=k==="source"?value.selection?.source:value[k];
              if([true,false,2,"today","yesterday","remember","customers","waiting","all","chat","saved","list","count","existing","clarify","numbered","unrelated"].includes(item))
                labels.push(k+"="+String(item));
            }
          }catch{labels.push("invalid")}
        }
        steps.push({stage,http:res.status,labels});
        return res;
      };
      try{
        for(let i=0;i<3;i++){
          if(stopped || requests>=limit)break;
          const start=Date.now(),before=steps.length;
          const cv=ids.get(boss);
          const {rows:[trigger]}=await pool.query(`INSERT INTO messages(wa_message_id,conversation_id,direction,type,text_body,sent_at,raw,source)
            VALUES ($1,$2,'inbound','text',$3,now(),'{}','webhook') RETURNING id`,[randomUUID(),cv,questions[i]]);
          await replyToAgentConversations();
          const {rows:[r]}=await pool.query(`SELECT r.status,r.ai_route,r.archive_grant,r.delivery_state,r.stage_timings,t.subject,m.wa_message_id
            FROM agent_runs r LEFT JOIN agent_turn_memory t ON t.run_id=r.id LEFT JOIN messages m ON m.id=r.reply_message_id
            WHERE r.conversation_id=$1 AND r.trigger_message_id=$2`,[cv,trigger.id]);
          const delivery=textDelivery(deliveries.splice(0),boss);
          const confirmed=Boolean(delivery && !receiptFailure(r,delivery.id,false));
          const answer=String(delivery?.answer??"");
          const f=r?.subject?.focus;
          const {rows:rules}=await pool.query(`SELECT h.list_layout,p.boss_wa_id FROM boss_rules p JOIN boss_rule_history h
            ON p.id=h.rule_id AND p.boss_wa_id=h.boss_wa_id AND p.rule=h.after_rule WHERE h.conversation_id=$1 AND NOT h.undone`,[cv]);
          const stored=rules.length===1 && rules[0].boss_wa_id===boss && rules[0].list_layout==="numbered";
          const seen=answer.match(/F[0-9]+/gu)?.join(",")??"";
          const correct=steps.length>before && confirmed && (i===0?seen==="F03,F01,F02" && f?.selection?.source==="saved" && f.selection.term.toLowerCase()==="bni" && !f.selection.absent && f.period?.start===yesterday && f.period.end===today && f.total===3 && !rules.length:
            i===1?seen==="F01,F04" && f?.filter==="waiting" && !f.selection && f.period?.start===today && f.period?.end===today && f.total===2 && answer.split("\n").filter(l=>l.includes("F0")).length===2 && !rules.length:
            r.ai_route==="remember" && stored && /逐項編號|逐项编号|Numbered items/u.test(answer) && !/(?:所有|全部|每次|每個|每一個)(?:的|嘅)?(?:回覆|回答|回复)/u.test(answer));
          const evidence=i===0?{labels:seen==="F03,F01,F02",source:f?.selection?.source==="saved",
            term:f?.selection?.term?.toLowerCase()==="bni",inclusive:f?.selection?.absent===false,
            dates:f?.period?.start===yesterday && f?.period?.end===today,total:f?.total===3}:undefined;
          const row={number:i+1,correct,evidence,confirmed,stored,route:r?.ai_route,ms:Date.now()-start,stages:safeTimings(r?.stage_timings),probes:steps.slice(before)};
          outcomes.push(row);
          console.log(JSON.stringify(row));
        }
      }finally{
        console.log(JSON.stringify({requests,stopped,passed:outcomes.filter(r=>r.correct).length}));
        if(dry)assert.ok(requests===1 && stopped && steps[0]?.http===429);
        else if(stopped || outcomes.length!==3 || outcomes.some(r=>!r.correct))process.exitCode=1;
      }
    } finally { globalThis.fetch=original; server.close(); await pool.end(); }
  } finally { await client.query("DROP DATABASE "+name); }
} finally { await client.end(); }
