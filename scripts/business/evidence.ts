import assert from "node:assert/strict";
import type {OfflineSuite,OfflineTurn} from "../challenge/run.ts";

type Archive=OfflineSuite["archive"];
type Message=Archive[number]["messages"][number];
type Fact={speaker:string;body:string;hkt:string};
type Evidence={people?:{messages:Fact[];totalMessages:number}[];messages?:Fact[];whatsApp?:string;coverage?:{complete:boolean};unresolvedIndividual?:boolean};
export const date=(day:string)=>({start:day,end:day});
export const msg=(stamp:string,text:string,team=false):Message=>({stamp,team,text});
export function contact(archive:Archive,name:string,messages:Message[],group=false){
  archive.push({name,phone:String(12025551000+archive.length),messages,group});
  return name;
}

export function probe(question:string,plan:OfflineTurn["plan"],verify:(f:Evidence,answer:string,subject:string)=>void,revoked=false):OfflineTurn{
  return {question,plan,revoked,check(facts,context){
    assert.ok(facts && typeof facts==="object");
    const {answer,denied}=context;
    assert.equal(denied,context.path==="boss" && revoked);
    assert.doesNotMatch(JSON.stringify({facts,answer}),/GROUP_CANARY|12025551\d{3}/u);
    assert.ok(answer.length>0 && answer.length<=4096);
    if(denied){
      assert.deepEqual(facts,{customerSearchAllowed:false,preview:false});
      assert.equal(answer,"No archive access.");
    } else verify(facts,answer,context.question);
  }};
}
export function historySuite():OfflineSuite{
  const archive:Archive=[],tasks:OfflineTurn[][]=[];
  const day="2026-11-10",period=date(day);
  const sectors=["catalogues","lunch boxes","badges","lamps","hampers","chairs","shirts","cartons"];
  for(const [sector,item] of sectors.entries()){
    const name=["Inkstone","Bento","Summit","Beacon","Orchid","Maple","Indigo","Cargo"][sector];
    const second=contact(archive,"Zoey Lam "+name,[msg(day+" 09:00:00","On hold pending artwork.")]);
    const critical="No production without my signed proof for "+item+".";
    for(const n of sector?[5,8,9,12,16,17]:[5,8,9,12,16,17,30,31,48,80]){
      const raw=Array.from({length:n},(_,i)=>msg(day+" 16:"+String(Math.floor(i/60)).padStart(2,"0")+":"+String(i%60).padStart(2,"0"),
        i?"Logistics update "+i+".":critical,i%2===1));
      const target=contact(archive,"Elise "+name+" Desk "+n,raw);
      const question="WhatsApp only. What condition did "+target+" set before production in the first message?";
      const check=(f:Evidence)=>{
        const rows=f.people?.[0]?.messages??f.messages;
        if(!rows){assert.ok(f.whatsApp?.includes(critical));return;}
        assert.ok(rows.some(m=>m.body===critical && m.hkt===day+" 16:00" && m.speaker==="inbound"));
        for(const m of rows) assert.ok(raw.some(r=>r.text===m.body && r.stamp.slice(0,16)===m.hkt &&
          m.speaker===(r.team?"outbound":"inbound")));
        if(f.people){
          assert.equal(f.people.length,2);
          assert.equal(f.people[1].messages[0].body,"On hold pending artwork.");
          assert.equal(f.coverage?.complete,rows.length===n);
        }
      };
      const single=(topic:string)=>({action:"contact",topic,target,whatsappOnly:true});
      const compare=probe("Check production conditions for "+target+" and "+second+". State gaps.",
        {action:"customers",report:"investigate",targets:[target,second]},check);
      if(n<=17) tasks.push([probe(question,single("chat"),check),compare]);
      if(!sector){
        for(const topic of ["question","requirements","messages","chat"]) tasks.push([probe(question,single(topic),check)]);
        tasks.push([probe(question+" Only on "+day+".",{...single("question"),period},check)],[compare],
          [probe(question,single("question"),check),probe("只睇 2026年11月10日，答案係咩？",{action:"contact",periodOnly:true,period},check)]);
      }
    }
  }
  const iris=contact(archive,"Iris Demo",[msg(day+" 14:05:00","Pending approval of draft.pdf"),msg("2026-11-11 14:05:00","Approved new.pdf today")]);
  const peter=contact(archive,"Peter Example",[msg("2026-11-11 14:05:00","Only Wednesday")]);
  for(const topic of ["status","documents","question"]) tasks.push([probe("What was the "+topic+" for Iris Demo on 2026-11-10 only? WhatsApp only.",
    {action:"contact",target:iris,topic,period,whatsappOnly:true},f=>{
      const input=JSON.stringify(f);
      assert.match(input,/Pending approval of draft.pdf/u);
      assert.doesNotMatch(input,/Approved new.pdf/u);
    })]);
  const targets=[iris,peter];
  tasks.push([probe("Compare Iris Demo and Peter Example",{action:"customers",report:"investigate",targets},f=>{
    assert.deepEqual(f.people?.map(p=>p.totalMessages),[2,1]);
  }),probe("Only 2026-11-10",{action:"customers",periodOnly:true,period},f=>{
    assert.deepEqual(f.people?.map(p=>p.messages.length),[1,0]);
    assert.equal(f.people?.[0].messages[0].body,"Pending approval of draft.pdf");
    assert.doesNotMatch(JSON.stringify(f),/Only Wednesday|Approved new/u);
  })]);
  const initial="What is the original approval condition for Iris Demo?";
  tasks.push([probe(initial,{action:"contact",target:iris,topic:"question"},()=>{}),
    ...Array.from({length:10},()=>probe("Check that again.",{action:"repeat"},(f,_,subject)=>{
      assert.ok(subject.includes(initial));
      assert.match(JSON.stringify(f),/Pending approval/u);
    }))]);
  assert.equal(tasks.length,123);
  return {archive,tasks,name:"history"};
}
