import test from "node:test";
import assert from "node:assert/strict";
Object.assign(process.env,{DATABASE_URL:"postgresql://127.0.0.1:1/test",WA_HUMAN_SOURCE:"cloud",
  WA_AGENT_PHONE_NUMBER_ID:"A1",WA_AGENT_APP_SECRET:"one",WA_AGENT_VERIFY_TOKEN:"demo",
  WA_HUMAN_PHONE_NUMBER_ID:"H1",WA_HUMAN_APP_SECRET:"two",WA_HUMAN_VERIFY_TOKEN:"demo"});
const {config,webhookScope}=await import("../src/config.ts");

test("a webhook app may supply only its own numbers on initial processing and replay",()=>{
  for(const id of [undefined,"","retired","A1","H1"]){
    assert.equal(webhookScope("human")(id),id==="H1");
    assert.equal(webhookScope("agent")(id),id==="A1");
    for(const source of ["old",null,"toString"]) assert.equal(webhookScope(source)(id),false);
  }
  config.channels.human!.appSecret=config.channels.agent!.appSecret;
  assert.equal(webhookScope("agent")("H1"),true);
  assert.equal(webhookScope("human")("A1"),true);
  assert.equal(webhookScope("agent")("retired"),false);
});
