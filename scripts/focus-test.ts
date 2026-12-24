import test from "node:test";
import assert from "node:assert/strict";
import {rememberDelivered,previousFocus,startFocus,takeFocus} from "../src/conversation/follow-up.ts";

const focus={kind:"activity",filter:"waiting",report:"importance",language:"simplified",count:false,chinese:true} as const;
test("every boss focus dimension and expiry must match across 288 bounded states",t=>{
  t.mock.timers.enable({apis:["Date"],now:1});
  rememberDelivered("conversation","owner","grant","trigger","reply",focus);
  let states=0;
  for(const age of [0,899999,900000]){
    t.mock.timers.setTime(age+1);
    for(let mask=0;mask<32;mask++) for(const quote of [null,"reply","other"]){
      const run={conversationId:mask&1?"other":"conversation",waId:mask&2?"other":"owner",afterId:mask&4?"other":"trigger"};
      const actual=previousFocus(run,mask&8?"other":"grant",mask&16?"other":"reply",quote);
      assert.equal(actual,mask===0 && quote!=="other" && age<900000?focus:undefined,JSON.stringify({mask,age,quote}));
      states++;
    }
  }
  assert.equal(states,288);
});
test("admin focus is single-use, expires at 15 minutes and is separate from boss history",t=>{
  t.mock.timers.enable({apis:["Date"],now:1});
  const token=startFocus(focus);
  assert.equal(takeFocus("other"),undefined);
  assert.equal(takeFocus(token),focus);
  assert.equal(takeFocus(token),undefined);
  const stale=startFocus(focus);
  t.mock.timers.setTime(900001);
  assert.equal(takeFocus(stale),undefined);
});
