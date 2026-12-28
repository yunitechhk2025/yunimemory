import test from "node:test";
import assert from "node:assert/strict";
import {directReply,checkpoint,activeBackground} from "../src/conversation/follow-up.ts";

const focus={kind:"activity",filter:"waiting",report:"importance",language:"simplified",count:false,chinese:true} as const;
test("every boss focus dimension and expiry must match across 288 bounded states",t=>{
  t.mock.timers.enable({apis:["Date"],now:1});
  const item={conversation:"conversation",sender:"owner",grant:"grant",trigger:"trigger",reply:"reply",expires:900001};
  let states=0;
  for(const age of [0,899999,900000]){
    t.mock.timers.setTime(age+1);
    for(let mask=0;mask<32;mask++) for(const quote of [null,"reply","other"]){
      const run={conversationId:mask&1?"other":"conversation",waId:mask&2?"other":"owner",afterId:mask&4?"other":"trigger"};
      const actual=directReply({...run,grant:mask&8?"other":"grant",preceding:mask&16?"other":"reply",quote},item,Date.now());
      assert.equal(actual,mask===0 && quote!=="other" && age<900000,JSON.stringify({mask,age,quote}));
      states++;
    }
  }
  assert.equal(states,288);
});
test("checkpoint stores references without question, answer or contact label",()=>{
  const task={focus:{phone:"12025550107",label:"Avery"},request:"private question",answer:"private answer",origin:"41"};
  assert.deepEqual(JSON.parse(JSON.stringify(checkpoint(task))),{focus:{phone:"12025550107",label:""},origin:"41"});
});

test("topic background expires independently, stays on one contact and never enters the boss checkpoint",()=>{
  const background={phone:"12025550107",request:"Original dated request",expires:100};
  const task={active:true,background,focus:{phone:background.phone,label:"Private"},request:"Then?",origin:"45",rootId:"41",expires:200};
  assert.equal(activeBackground(task,99),background);
  assert.equal(activeBackground(task,100),undefined);
  assert.equal(activeBackground({...task,focus:{phone:"12025550133",label:""}},1),undefined);
  assert.equal(activeBackground({...task,focus},1),undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(checkpoint(task))),{focus:{phone:background.phone,label:""},origin:"45",rootId:"41"});
});
