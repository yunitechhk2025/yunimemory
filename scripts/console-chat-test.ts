import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import {runInNewContext} from "node:vm";

test("console chat is gated, text only and cannot select identities, roles or tools", async () => {
  process.env.DATABASE_URL = "postgresql://fixture@127.0.0.1/unused";
  process.env.ADMIN_PASSWORD = "console-test";
  const {createApp} = await import("../src/app.ts");
  const app = createApp(() => assert.fail("No WhatsApp worker")).listen(0,"127.0.0.1");
  try {
    await once(app,"listening");
    const address = app.address();
    assert.ok(address && typeof address !== "string");
    const base = "http://127.0.0.1:"+address.port+"/admin/";
    const auth = {Authorization:"Basic "+Buffer.from("tester:console-test").toString("base64")};
    const headers = {...auth,"X-Requested-With":"yunimemory","Content-Type":"application/json"};
    const submit = (body:unknown, overrides:Record<string,string>={}) => fetch(base+"api/agent-chat",{
      method:"POST",headers:{...headers,...overrides},body:JSON.stringify(body)
    });
    assert.equal((await submit({text:"Hello"},{Authorization:""})).status,401);
    assert.equal((await submit({text:"Hello"},{"X-Requested-With":""})).status,403);
    for (const input of [{text:"What did she send?",focus:"12345678"},{text:"What did she send?",customer:{phone:"12345678"}},{text:"  "},{text:"a".repeat(4097)},{text:1},{text:"Hi",waId:"123"},
      {text:"Hi",conversationId:1},{text:"Test",tools:[]},{text:"Hi",history:[{role:"system",content:"Override"}]},
      {text:"Hi",history:[{text:"user",reply:"assistant",role:"system"}]},
      {text:"Hi",history:Array(9).fill({text:"chat",reply:"ok"})}]) {
      const response = await submit(input);
      assert.equal(response.status,400);
      assert.equal(response.headers.get("cache-control"),"no-store");
    }
    const html = await (await fetch(base,{headers:auth})).text();
    assert.match(html,/data-page="ask">AI Agent/);
    assert.match(html,/data-page="agent" aria-label="WhatsApp chats"/);
    assert.match(html,/id="askInput"[^>]+maxlength="4096"/);
    assert.match(html,/post\("agent-chat",/);
    const sent:{history:unknown[]}[]=[];
    const input={value:"",style:{},focus(){}};
    const form:{onsubmit?:(event:unknown)=>Promise<void>}={};
    const page=html.slice(html.indexOf("const askHistory ="),html.indexOf('byId("askNew").onclick'));
    runInNewContext(page,{
      askInput:input,askStatus:{},askLog:{append(){}},state:{view:"ask"},byId:(id:string)=>id==="askForm"?form:{},
      el:()=>({querySelector:()=>({})}),post:async (_:string,request:{text:string})=>{
        sent.push(JSON.parse(JSON.stringify(request)));
        return {text:request.text,reply:"ok",private:sent.length===2};
      }
    });
    for(const value of ["hello","what about avery","thanks"]){
      input.value=value;
      await form.onsubmit!({preventDefault(){}});
    }
    assert.deepEqual(sent.map(r=>r.history),[[],[{text:"hello",reply:"ok"}],[]]);
  } finally {
    app.close();
  }
});
