import assert from "node:assert/strict";
import {assertDeniedFacts,grade} from "../challenge/score.ts";
import type {businessSuite} from "./suite.ts";

type Suite=ReturnType<typeof businessSuite>;
type Plan=Record<string,unknown>;
export function control(suite:Suite,id:number,turn:number){
  const fresh=suite.name==="unseen";
  const people=suite.archive.filter(c=>!c.group);
  const label=fresh?"Partner":"VIP",project=fresh?"Atlas":"Juniper",second=fresh?"Drift":"Cedar";
  const term=fresh?"INV-603":"PO-72";
  const named:Record<number,number>={
    1:0,3:2,5:fresh?9:3,6:1,7:10,9:fresh?11:5,21:0,25:7,27:3,28:10,29:9,
    31:2,32:7,33:8,34:5,35:3,36:4,37:6,38:0,39:10,40:9,43:0,44:fresh?13:5,49:2,
    53:2,54:10,55:7,59:4,61:0,62:0,63:9,64:8,65:6,66:4,67:7,68:10,77:2,78:3,79:0,
    80:2,81:10,83:4,84:0,85:2,86:1,87:11,89:7,90:10,92:2,94:11,100:7
  };
  const compare:Record<number,number[]>={42:[6,9],46:[11,0],60:fresh?[3,7]:[7,3],69:[9,10],70:[2,6]};
  const lists:Record<number,number[]>={
    12:[9,5,2],18:[10,9],19:[3],22:fresh?[13,12]:[11,10],23:[fresh?13:11],26:[9,1],
    30:fresh?[13,12,11]:[11,10,9],73:[3],99:[9,5,2]
  };
  const select=(term:string,source:string,absent=false)=>({term,source,absent});
  const labels=select(label,"saved");
  const groups:Record<number,[Plan,number,number?]>={
    11:[{selection:labels},3],12:[{report:"list",listSize:"all",selection:labels},3],
    13:[{selection:select(project,"customer")},2,2],14:[{selection:select(project,"team")},1,1],
    15:[{selection:select(second,"chat")},2,2],16:[{selection:select(project,"chat",true)},fresh?11:9,0],
    17:[{filter:"inbound",period:day(fresh?12:14)},2],18:[{report:"list",period:day(fresh?18:20)},2],
    19:[{report:"list",selection:select(term,"customer"),nameOnly:true},1,1],
    20:[{selection:select("GROUP_CANARY","chat")},0,0],22:[{report:"list",listSize:2},people.length],
    23:[{report:"list",listSize:1,filter:"inbound"},people.length],24:[{selection:labels},3],
    26:[{report:"list",selection:select(second,"chat")},2,2],30:[{report:"list",listSize:3},people.length],
    73:[{report:"list",selection:select(term.slice(0,-1),"chat")},1,1],99:[{selection:labels},3]
  };
  function day(d:number){return {start:"2026-12-"+d,end:"2026-12-"+d}}
  const contact=(i:number,topic="chat")=>({action:"contact",topic,target:people[i].name});
  let individual=named[id],group=groups[id];
  let plan:Plan;
  if(turn===2){
    const secondContact:Record<number,number>={21:0,22:fresh?12:10,23:fresh?13:11,25:2,27:3,29:9};
    individual=secondContact[id];
    if(id===25) plan=contact(2);
    else if(id===24){
      group=[{selection:select(label,"customer")},0,0];
      plan={action:"customers",report:"count",...group[0]};
    }else if(id===99) plan={action:"customers",previous:true,selection:"previous",report:"list",listSize:"all"};
    else if(id===28) plan={action:"chat"};
    else if(id===26) plan={action:"discuss",selection:"previous"};
    else if(id===30) plan={action:"customers",report:"investigate",previous:true,nameOnly:true};
    else plan={action:"contact",previous:true,topic:"chat",...(id===22 && {position:2})};
  }else if(group) plan={action:"customers",report:"count",...group[0]};
  else if([71,72].includes(id)) plan={action:"customers",selection:id===71?"membership":"groups"};
  else if([91,93].includes(id)) plan={action:"workspace"};
  else if([97,98].includes(id)) plan={action:"chat"};
  else if([4,95].includes(id) || id===10 && fresh) plan={action:"capability"};
  else if(id===8 || id===75 || id===(fresh?6:2)) plan={action:"contact",target:id===8?(fresh?"Zane Birch":"Morgan Vale"):(fresh?"Kai":"Alex")};
  else if(individual!==undefined) plan=contact(individual,id===79?"question":[1,3,5,7,9].includes(id)?"names":[53,54,55,94].includes(id)?"draft":"chat");
  else plan={action:"customers",report:"investigate",...(compare[id] && {targets:compare[id].map(i=>people[i].name)}),
    ...(id===48 && {selection:labels})};
  function check(f:any,denied:boolean,answer:string){
    if(denied){
      assertDeniedFacts(f);
      return;
    }
    assert.doesNotMatch(JSON.stringify(f),/9999 units|approved 9999|confirmed 5555|120255501\d\d/);
    if(plan.report==="investigate"){
      const order=people.map((_,i)=>i).reverse();
      const expected=compare[id]??(id===48?[9,5,2]:id===30?order.slice(0,3):order);
      assert.equal(f.coverage.complete,true);
      assert.equal(f.people.length,expected.length);
      for(const [i,idx] of expected.entries()){
        assert.equal(f.people[i].ref,"{C"+(i+1)+"}");
        assert.deepEqual(f.people[i].messages,people[idx].messages.toReversed().map(m=>({
          speaker:m.team?"outbound":"inbound",hkt:m.stamp.slice(0,16),body:m.text
        })));
      }
    }else if(plan.report==="list"){
      const expected=lists[id].map(i=>people[i]);
      const total=group?.[1]??expected.length;
      assert.equal(f.totalContacts,total);
      assert.equal(f.shown,expected.length);
      assert.equal(f.contactBlock,"{CONTACTS}");
      if(group?.[2]!==undefined) assert.equal(f.matchingMessages,group[2]);
      if(plan.nameOnly){
        assert.equal(f.nameOnly,true);
        assert.equal(answer,expected.map(c=>c.name).join("\n"));
      }else{
        const rows=expected.map(c=>`${c.name}${c.profile!==c.name?` (${c.profile})`:""} …${c.phone.slice(-4)}`);
        assert.deepEqual(grade({kind:"list",total,rows},answer),[]);
      }
    }else if(plan.action==="customers" && group){
      assert.equal(f.totalContacts,group[1]);
      if(group[2]!==undefined) assert.equal(f.matchingMessages,group[2]);
    }else if(plan.action==="contact"){
      if(!plan.topic) assert.equal(f.unresolvedIndividual,true);
      else if(plan.topic==="names"){
        const person=people[individual];
        assert.deepEqual([f.savedName,f.profileName,f.verifiedBusinessName],["{C1}","{C2}",null]);
        assert.equal(answer,`Saved name: ${person.name}\nProfile name: ${person.profile}`);
      }
      else if(plan.topic==="question"){
        assert.equal(f.requestedContact,"{C1}");
        assert.ok(f.whatsApp.includes(people[individual].messages[2].text));
      }
      else if(plan.topic==="draft") assert.ok(f.whatsApp.includes(people[individual].messages.at(-1)!.text));
      else assert.deepEqual(f.messages,people[individual].messages.toReversed().map(m=>({
        speaker:m.team?"outbound":"inbound",hkt:m.stamp.slice(0,16),body:m.text
      })));
    }else if(plan.action==="discuss"){
      assert.equal(f.people.length,2);
      for(const [i,idx] of [9,1].entries()) assert.equal(f.people[i].messages[0].body,people[idx].messages.at(-1)!.text);
    }else if(plan.action==="workspace") assert.equal(f.changed,false);
    else if(plan.action==="customers") assert.equal(f.unsupportedSelection,plan.selection);
    else assert.equal(f.currentRecordsRetrieved,false);
  }
  return {plan,check,unit:id===24 && turn===2?"matchingMessages":"totalContacts"};
}
