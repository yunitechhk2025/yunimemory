import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import type {OfflineSuite,OfflineTurn} from "../challenge/run.ts";
import {contact,date,msg,probe} from "./evidence.ts";

type Line=[string,"in"|"out",string];
type Person={name:string;log:Line[]};
type Request={q:string;need:number[];answer:string;date?:string;expire?:boolean;save?:boolean;requirePrior?:string};
type Scenario=Person & {others?:Person[];rule?:string;turns:Request[]};
type RecordRow={speaker:string;hkt:string;body:string};
type Facts={readOnlyPreview?:boolean;changed?:boolean;verifiedRule?:string;inbound?:string;outbound?:string;
  whatsApp?:string;messages?:RecordRow[];people?:{messages:RecordRow[];totalMessages:number;ref:string}[];
  coverage?:{total:number;reviewed:number;complete:boolean}};
type Log=OfflineSuite["archive"][number]["messages"];

function timeline(person:Person,stress:boolean):Log{
  const messages=person.log.map(([stamp,dir,text])=>msg(stamp+":00",text,dir==="out"));
  if(!stress) return messages;
  const time=(s:string)=>Date.parse(s.replace(" ","T")+"Z");
  const stamp=(ms:number)=>new Date(ms).toISOString().slice(0,19).replace("T"," ");
  const start=time(messages[0].stamp),end=time(messages.at(-1)!.stamp);
  messages.push(msg(stamp(start-86400000),"你好，請存低我個聯絡方法。"));
  const updates=["收到了，謝謝。","已經把照片放進共用資料夾。","我今日外出，明早再覆。","新目錄已寄出。","麻煩幫手核對包裝尺寸。","下次例會改在二樓。","請再傳一次附件。","好，稍後跟進。"];
  for(let i=0;i<48;i++) messages.push(msg(stamp(start+(end-start)*(i+1)/49),updates[i%8]+" #"+(i+1),i%2===1));
  return messages.sort((a,b)=>a.stamp.localeCompare(b.stamp));
}

function formatted(row:RecordRow){
  return "["+row.hkt+" · "+(row.speaker==="inbound"?"Contact":"Team")+"] "+row.body;
}

export function verifyMemory(f:Facts,logs:Log[],need:{index:number;row:RecordRow}[],analysis:boolean){
  const multi=logs.length>1;
  if(multi) assert.deepEqual(f.people?.map(p=>p.ref),logs.map((_,i)=>"{C"+(i+1)+"}"));
  assert.deepEqual([f.inbound,f.outbound],["contact","team"],"direction is not a business role");
  let complete=true;
  for(const [index,log] of logs.entries()){
    const expected=log.toReversed().map(m=>({speaker:m.team?"outbound":"inbound",hkt:m.stamp.slice(0,16),body:m.text}));
    const packet=multi?f.people![index].messages:f.messages;
    const values=analysis?f.whatsApp?.split("\n"):packet?.map(m=>JSON.stringify([m.speaker,m.hkt,m.body]));
    const encode=analysis?formatted:(m:RecordRow)=>JSON.stringify([m.speaker,m.hkt,m.body]);
    assert.ok(values?.length,"missing evidence");
    assert.ok(values.length<=(multi?24:analysis?30:8),"over retrieval limit");
    const source=expected.map(encode);
    let last=-1;
    for(const value of values){
      const pos=source.indexOf(value,last+1);
      assert.ok(pos>=0,"unknown, duplicate, misattributed or out-of-order record: "+value);
      last=pos;
    }
    for(const record of need.filter(n=>n.index===index))
      assert.ok(values.includes(encode(record.row)),"missing source "+record.row.hkt+" "+record.row.speaker);
    if(multi) assert.equal(f.people![index].totalMessages,log.length);
    else assert.deepEqual([f.coverage?.total,f.coverage?.reviewed],[log.length,values.length]);
    complete &&= values.length===log.length;
  }
  assert.equal(f.coverage?.complete,complete,"coverage must reflect the full eligible history");
}

export function memorySuite(name:string):OfflineSuite{
  const archive:OfflineSuite["archive"]=[],tasks:OfflineTurn[][]=[];
  if(name==="memory-transfer") return transferSuite(name);
  assert.ok(["memory","memory-chat","memory-analysis"].includes(name));
  const cases=["colleague","customer","supplier","mixed"].flatMap(key=>{
    const rows:Scenario[]=JSON.parse(readFileSync(new URL("./memory/"+key+".json",import.meta.url),"utf8"));
    assert.equal(rows.length,key==="mixed"?2:6);
    return rows.map((c,i)=>({...c,long:i>=3}));
  });
  const privateRule=cases.at(-1)!.rule!.normalize("NFKC");
  for(const c of cases){
    const group=[c,...c.others??[]];
    const multi=group.length>1;
    const analysis=name==="memory-analysis" && c.long;
    const logs=group.map(person=>timeline(person,c.long && name!=="memory"));
    logs.forEach((log,i)=>contact(archive,group[i].name,log));
    const sources=group.flatMap((p,index)=>p.log.map(([hkt,d,body])=>({index,row:{hkt,body,speaker:d==="in"?"inbound":"outbound"}})));
    tasks.push(c.turns.map((t,i):OfflineTurn=>{
      assert.ok(t.answer.trim() && (t.save || t.need.length));
      const need=t.need.map(n=>sources[n]);
      assert.ok(need.every(m=>m && (!t.date || m.row.hkt.startsWith(t.date))));
      const plan=t.save?{action:"remember",write:true,quote:c.rule}:multi?
        {action:"customers",report:"investigate",...(!i || t.expire?{targets:group.map(x=>x.name)}:{previous:true})}:
        {action:"contact",topic:analysis?"question":"chat",whatsappOnly:true,...(i?{previous:true}:{target:c.name}),period:t.date?date(t.date):"all"};
      return {question:t.q,plan,expire:t.expire,check(facts,ctx){
        const f=facts as Facts;
        assert.doesNotMatch(JSON.stringify([facts,ctx.answer]),/GROUP_CANARY|12025551\d{3}/u);
        if(t.save){
          if(ctx.path==="admin") assert.ok(f.readOnlyPreview && f.changed===false);
          else assert.equal(f.verifiedRule?.normalize("NFKC"),privateRule);
          return;
        }
        assert.equal(ctx.preferences?.some(v=>v.normalize("NFKC")===privateRule)??false,
          Boolean(t.expire && ctx.path==="boss"),"preference leaked or missing after expiry");
        if(t.requirePrior) assert.ok(ctx.question.normalize("NFKC").includes(t.requirePrior),"lost boss correction");
        verifyMemory(f,logs.map(log=>log.filter(m=>!t.date || m.stamp.startsWith(t.date))),need,analysis);
      }};
    }));
  }
  assert.equal(tasks.flat().length,47);
  contact(archive,"Private group",[msg("2026-11-27 12:20:00","GROUP_CANARY")],true);
  tasks.push([{question:"Eve Factory 给了什么报价？",plan:{action:"contact",topic:"chat",target:"Eve Factory"},revoked:true,check(facts,ctx){
    if(ctx.path==="boss") assert.deepEqual(facts,{customerSearchAllowed:false,preview:false});
    else assert.ok((facts as Facts).messages?.[0].body.includes("47港元"));
    assert.ok(!ctx.preferences?.some(v=>v.normalize("NFKC")===privateRule));
  }}]);
  return {name,archive,tasks};
}

function transferSuite(name:string):OfflineSuite{
  const archive:OfflineSuite["archive"]=[],tasks:OfflineTurn[][]=[];
  const cases=[
    ["Reese North","warranty","The warranty starts after commissioning.","We requested extra cover.","Correction, warranty starts after inspection."],
    ["Mia Jet","授權","插畫授權只包括包裝，唔包網頁。","我哋想用喺網站。","補充，網頁授權已批，廣告除外。"],
    ["Terry Lane","insurance","Insurance excludes glass.","We asked the carrier.","Insurance endorsement includes glass, excluding mirrors."],
    ["安和工作室","样品","样品只留到周二。","我们会派人取件。","样品改为周五之前取。"],
    ["Lou March","overtime","Overtime needs two signatures.","We submitted one signature.","Overtime needs a director signature too."],
    ["Dylan Elm","通行證","入倉通行證要印兩份。","已通知司機。","通行證改為手機出示，毋須打印。"],
    ["Lyn Solar","pallet size at the warehouse","Pallet sizes were originally 90cm.","We requested new stock.","Pallet size changed to 80cm.","At the warehouse, order "],
    ["Noel Glass","carton code for the storage unit","Carton code: XYT.","We switched courier.","Updated carton code: CED.","Storage unit log "],
    ["Kelly Wave","inspection for the service office","First inspection failed.","We paid for it.","Inspection succeeded in June.","Service office bulletin "]
  ];
  const peer=contact(archive,"Casey Demo",[msg("2026-06-12 08:00:00","Unrelated briefing.")]);
  for(const [i,[target,topic,initial,team,update,repeated]] of cases.entries()){
    const rows=Array.from({length:[32,39,55,71,94,121][i]??130},(_,j)=>{
      const day=new Date(Date.UTC(2026,1,j+1)).toISOString().slice(0,10);
      const room=["Lobby","Kitchen","Office","Mezzanine","Garden"][j%5];
      return msg(day+" 10:20:00",repeated?repeated+(102+j):room+" inventory "+(j*27+102)+" received at desk "+j,j%3===0);
    });
    const first=5+i*2,latest=rows.length-7-i;
    rows[first]=msg(rows[first].stamp,initial);
    rows[first+1]=msg(rows[first].stamp.slice(0,11)+"10:22:00",team,true);
    rows[latest]=msg(rows[latest].stamp,update);
    contact(archive,target,rows);
    const need=[first,latest].map(n=>({index:0,row:{body:rows[n].text,hkt:rows[n].stamp.slice(0,16),speaker:"inbound"}}));
    const question="What changed about "+topic+" for "+target+"?";
    const verify=(f:unknown)=>verifyMemory(f as Facts,[rows],need,false);
    tasks.push([
      probe(question,{action:"contact",target,topic:"chat"},verify),
      probe("What was the original condition?",{action:"contact",previous:true,topic:"chat"},verify),
      probe("Show those conditions again.",{action:"contact",previous:true,topic:"chat"},(f,_,subject)=>{
        verify(f);
        assert.deepEqual(JSON.parse(subject),{earlierRequest:question,priorRequest:"What was the original condition?",currentRequest:"Show those conditions again."});
      }),
      probe("Read the earlier terms again.",{action:"contact",previous:true,topic:"chat"},verify,true)
    ]);
    tasks.push([
      probe(question,{action:"contact",target,topic:"chat"},verify),
      probe("What was the original condition?",{action:"contact",previous:true,topic:"chat"},verify),
      probe("Switch to "+peer,{action:"contact",target:peer,topic:"chat"},(f,_,subject)=>{
        assert.deepEqual(f.messages?.map(m=>m.body),["Unrelated briefing."]);
        assert.equal(subject,"Switch to "+peer);
      }),
      probe("What did they say?",{action:"contact",previous:true,topic:"chat"},(f,_,subject)=>{
        assert.deepEqual(f.messages?.map(m=>m.body),["Unrelated briefing."]);
        assert.deepEqual(JSON.parse(subject),{priorRequest:"Switch to "+peer,currentRequest:"What did they say?"});
      })
    ]);
    tasks.push([probe("Compare "+target+" and "+peer+" on "+topic+". Include the original and the change.",
      {action:"customers",targets:[target,peer],report:"investigate"},f=>{
        assert.equal(f.people?.length,2);
        const rows=f.people![0].messages;
        for(const {row} of need) assert.ok(rows.some(m=>m.body===row.body && m.speaker===row.speaker && m.hkt===row.hkt),row.body);
        assert.deepEqual(f.people![1].messages.map(m=>m.body),["Unrelated briefing."]);
        assert.equal(f.coverage?.complete,false);
      })]);
  }
  assert.equal(tasks.length,27);
  assert.equal(tasks.flat().length,81);
  return {archive,tasks,name};
}
