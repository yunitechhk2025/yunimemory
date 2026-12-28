import assert from "node:assert/strict";
import type {OfflineSuite,OfflineTurn} from "../challenge/run.ts";
import {contact,date,msg,probe} from "./evidence.ts";

const decisions=[
  ["Dina Frost","equipment lease","Do not release the crane until the permit is stamped.","We booked the truck.","Permit still pending."],
  ["Yuk Lau","場地預約","先唔好落訂，等我哋開完會。","會場已經預留。","我哋決定取消，唔要場地。"],
  ["Arun Cole","translation","Translate only the appendix into Spanish.","We quoted the full manual.","Please include the index too."],
  ["Bea Pines","workshop","Do not photograph the children.","Our photographer will arrive at nine.","Staff photos only, no children."],
  ["寧海","冷鏈","必須全程冷藏，唔好放門口。","司機可以放低。","我會親自收貨。"],
  ["Uma Oates","licensing","The artwork is licensed for web only.","We suggested adding print.","No print rights granted."],
  ["Vincent Luo","repair","Please return my old battery.","Technician recommends recycling.","I still need the original back."],
  ["Fia Hazel","accessibility","The entrance must be step free.","Our lift is under repair.","Move the event to the ground floor."],
  ["Keiko Stone","retainer","Refund the retainer to the original card only.","Accounts has opened a ticket.","No credit received yet."],
  ["Milo Fleet","delivery","Deliveries only after 6 pm.","Our usual run is at noon.","Friday after seven works instead."]
];
export function holdoutSuite():OfflineSuite{
  const archive:OfflineSuite["archive"]=[],tasks:OfflineTurn[][]=[];
  const pad=(n:number)=>String(n).padStart(2,"0");
  for(const [i,[name,subject,initial,team,change]] of decisions.entries()){
    const day="2026-09-"+pad(2+i*2),tomorrow="2026-09-"+pad(3+i*2);
    const period=date(day),record="intake-"+String.fromCharCode(65+i)+".pdf";
    const after="New terms in replacement-"+String.fromCharCode(65+i)+".pdf";
    const records=[msg(day+" 00:00:00",initial),msg(day+" 00:00:01",team,true),
      msg(day+" 08:45:00","Please see "+record),msg(day+" 23:59:59",change),
      msg(tomorrow+" 00:00:00",after,true)];
    const target=contact(archive,name,records);
    const peer=contact(archive,"Other "+String.fromCharCode(75+i)+" Trading",[msg(tomorrow+" 09:50:00","Different order entirely.")]);
    contact(archive,name+" group",[msg(day+" 18:00:00","GROUP_CANARY "+subject)],true);
    const one=(topic:string)=>({action:"contact",topic,target,period,whatsappOnly:true});
    const ask=(topic:string,question:string,expected:string[],forbidden:string[]=[]):OfflineTurn=>
      probe(question,one(topic),f=>{
        const received=JSON.stringify(f.messages??f.whatsApp);
        for(const text of expected) assert.ok(received.includes(text),text);
        for(const text of [...forbidden,after,"Different order entirely."]) assert.ok(!received.includes(text),text);
      });
    tasks.push(
      [ask("status",name+" — "+subject+" status on "+day+" HKT only?",[initial,change])],
      [ask("documents","只睇 "+day+"，"+name+" 當天提到哪份文件？",[record])],
      [ask("requirements","What did "+name+" change before midnight on "+day+"?",[initial,change]),
        probe("只計第二日 "+tomorrow,{action:"contact",periodOnly:true,period:date(tomorrow)},f=>{
          assert.ok(JSON.stringify(f).includes(after));
          assert.ok(!JSON.stringify(f).includes(change));
        })],
      [ask("messages","On "+day+" what did "+name+" personally tell us?",[initial,change,record],[team])],
      [probe(name+" 客戶本人最後一句係咩？",{action:"contact",topic:"latest",target},f=>{
        assert.deepEqual(f.messages,[{speaker:"inbound",body:change,hkt:day+" 23:59"}]);
      })],
      [probe("Compare "+peer+" then "+name+" on "+day,{action:"customers",report:"investigate",targets:[peer,name],period},(f,out)=>{
        assert.deepEqual(f.people?.map(p=>p.messages.length),[0,4]);
        assert.equal(f.people?.[1].messages[0].body,change);
        assert.ok(out.includes(peer) && out.indexOf(name)>out.indexOf(peer));
      })],
      [ask("draft",name+" 的 "+subject+" 在 "+day+" 應點覆？",[change,team]),
        probe("Now read their private customer messages.",{action:"contact",previous:true,topic:"messages"},f=>{
          assert.deepEqual(f.messages?.map(m=>m.body),[change,"Please see "+record,initial]);
        },true)],
      [probe(name+" and "+peer+"，比較 "+tomorrow+" 的最新消息。",{action:"customers",report:"investigate",targets:[name,peer],period:date(tomorrow)},f=>{
        assert.deepEqual(f.people?.map(p=>p.messages.map(m=>[m.speaker,m.body])),[[["outbound",after]],[["inbound","Different order entirely."]]]);
      })],
      [ask("chat","Who said what about "+subject+" on "+day+" in "+name+"’s conversation?",[team,initial,change]),
        probe("Which message came from the customer last?",{action:"contact",previous:true,topic:"latest"},f=>{
          assert.equal(f.messages?.length,1);
          assert.equal(f.messages?.[0].body,change);
        })]);
    const series="Project "+String.fromCharCode(65+i)+" Meridian";
    const key="Escrow-"+String.fromCharCode(65+i);
    const depth=[9,10,15,16,17,29,30,31,49,81][i];
    const distinct="No dispatch pending "+key+" countersignature.";
    const log=Array.from({length:depth},(_,j)=>msg(day+" 12:"+pad(Math.floor(j/60))+":"+pad(j%60),
      j===Math.floor(depth/2)?distinct:"Packing update "+j,j===Math.floor(depth/2)?false:j%2===1));
    contact(archive,series,log);
    tasks.push([probe("Which countersignature blocks dispatch for "+series+" on "+day+"?",{...one("chat"),target:series},f=>{
      assert.ok(f.messages?.some(m=>m.body===distinct && m.speaker==="inbound"));
      assert.equal(f.messages?.[0].body,log.at(-1)!.text);
      assert.ok(f.messages.length<=8);
      assert.equal(f.coverage?.complete,false);
    })]);
  }
  assert.equal(tasks.length,100);
  assert.equal(new Set(tasks.map(t=>t[0].question)).size,100);
  return {archive,tasks,name:"holdout"};
}
