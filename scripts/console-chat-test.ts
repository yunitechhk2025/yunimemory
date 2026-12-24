import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import {runInNewContext} from "node:vm";

test("console chat is gated, strictly typed and cannot select identities, roles or tools", async () => {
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
    const page=html.slice(html.indexOf("const askHistory ="),html.indexOf('window.addEventListener("pagehide"'));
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

test("new and existing proxy sites stream only the chat upload route above the webhook cap",async()=>{
  const {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync}=await import("node:fs");
  const {tmpdir}=await import("node:os");
  const {execFileSync}=await import("node:child_process");
  const template="deploy/nginx/host/yunimemory.conf.template";
  const media="location = /admin/api/agent-chat/media";
  for(const path of [template,"deploy/nginx/templates/default.conf.template"]){
    const source=readFileSync(path,"utf8");
    assert.ok(source.includes("client_max_body_size 6m;"));
    const location=source.split(media)[1].split("}")[0];
    for(const setting of ["client_max_body_size 17m;","proxy_request_buffering off;","proxy_http_version 1.1;","proxy_read_timeout 420s;"])
      assert.ok(location.includes(setting));
  }
  const dir=mkdtempSync(tmpdir()+"/yuni-proxy-");
  try {
    mkdirSync(dir+"/conf.d");
    const path=dir+"/conf.d/vhosts";
    const other="server {\n server_name unrelated.test;\n location / { proxy_pass http://other; }\n}\n";
    writeFileSync(path,other+"server {\n server_name yuni.test;\n location / { proxy_pass http://old; }\n}\n");
    const script=readFileSync("deploy/deploy.sh","utf8").split("<<'PY'\n")[1].split("\nPY\n")[0];
    for(const port of [3000,4000]){
      execFileSync("python3",["-","yuni.test","127.0.0.1:"+port,template,dir],{input:script});
      const rendered=readFileSync(path,"utf8");
      assert.ok(rendered.startsWith(other));
      assert.equal(rendered.split(media).length,2);
      assert.equal(rendered.split("proxy_pass http://127.0.0.1:"+port+";").length,3);
    }
  } finally {rmSync(dir,{recursive:true,force:true})}
});
