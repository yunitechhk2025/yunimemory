import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeWebhook } from "../src/sensitive.ts";

test("only Number A can import matching customer history, including on replay", () => {
  const customer = "85291110000";
  const staff = "85266116071";
  const message = { id:"one", from:customer, timestamp:"1700000000", type:"text", text:{body:"CVV is 123"} };
  const changes = ["a","b","other"].map(phone_number_id => ({field:"history",value:{
    metadata:{phone_number_id,display_phone_number:staff},
    messages:[{...message,id:"injected"}],
    history:[{threads:[{id:customer,messages:[
      message, {...message,id:"two",from:staff,to:customer},
      {...message,id:"spoof",from:"85291112222"},
      {...message,id:"wrong",from:staff,to:"85292221111"},
      {...message,id:"bad",timestamp:"invalid"},
    ]}]}],
  }}));
  const clean = (data:unknown) => sanitizeWebhook(data, id=>id==="a" || id==="b", "a");
  const retired = structuredClone(changes[0]);
  retired.value.metadata.display_phone_number = "+852 6307 6218";
  assert.deepEqual(clean({entry:[{changes:[retired]}]}).entry, []);
  const missingDisplay = structuredClone(changes[0]);
  Reflect.deleteProperty(missingDisplay.value.metadata, "display_phone_number");
  assert.deepEqual(clean({entry:[{changes:[missingDisplay]}]}).entry, []);
  const saved = clean({entry:[{changes}]});
  assert.equal(saved.entry[0].changes.length,1);
  assert.deepEqual(clean(JSON.parse(JSON.stringify(saved))),saved);
  const json = JSON.stringify(saved);
  assert.match(json,/one"/);
  assert.match(json,/two"/);
  assert.match(json,/CARD DETAIL REMOVED/);
  assert.doesNotMatch(json,/spoof|wrong|bad|injected|CVV is 123/);
});
