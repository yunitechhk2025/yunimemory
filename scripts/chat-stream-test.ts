import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

test("local chat streams leave connections for status, saved chats and other tabs",async()=>{
  process.env.DATABASE_URL="postgresql://fixture@127.0.0.1/unused";
  process.env.ADMIN_PASSWORD="fixture-admin";
  const { createApp }=await import("../src/app.ts");
  const server=createApp(()=>assert.fail("No worker")).listen(0,"127.0.0.1");
  const controller=new AbortController();
  try {
    await once(server,"listening");
    const address=server.address();
    assert.ok(address && typeof address!=="string");
    const base="http://127.0.0.1:"+address.port+"/admin/";
    const url=base+"api/chat-updates";
    const headers={Authorization:"Basic "+Buffer.from("admin:fixture-admin").toString("base64")};
    const open=()=>fetch(url,{headers,signal:controller.signal});
    assert.equal((await fetch(url)).status,401);
    const streams=await Promise.all(Array.from({length:7},open));
    const live=streams.filter(r=>r.status===200);
    assert.ok(live.length>=1 && live.length<=4,"Six live connections can block the customer list");
    assert.ok(streams.every(r=>r.status===204 || r.headers.get("content-type")?.startsWith("text/event-stream")));
    assert.equal((await fetch(base,{headers})).status,200);
    await live[0].body!.cancel();
    for (let i=0;i<20;i++) {
      await delay(10);
      if ((await open()).status===200) return;
    }
    assert.fail("Closed stream did not release its slot");
  } finally {
    controller.abort();
    server.close();
    server.closeAllConnections();
  }
});

test("only visible chat pages hold a live connection",()=>{
  const html=readFileSync(new URL("../src/admin.html",import.meta.url),"utf8");
  const source=html.slice(html.indexOf("let chatUpdates ="),html.indexOf("const initialView ="));
  const document={hidden:false,addEventListener(){}};
  const state={view:"ask"};
  let live=0;
  class EventSource {
    constructor(){live++}
    close(){live--}
  }
  const update=runInNewContext(source+"\nupdateChatStream",{document,state,window:{EventSource,addEventListener(){}},EventSource,location:{origin:"http://localhost"}});
  update();
  assert.equal(live,0);
  state.view="chats";
  update();
  update();
  assert.equal(live,1);
  document.hidden=true;
  update();
  assert.equal(live,0);
  document.hidden=false;
  update();
  assert.equal(live,1);
  state.view="wiki";
  update();
  assert.equal(live,0);
  assert.match(html,/state\.view = wikiPage[^;]+;\s*updateChatStream\(\)/);
});

test("the list shows a neutral preview and the thread explains unavailable replies",()=>{
  const html=readFileSync(new URL("../src/admin.html",import.meta.url),"utf8");
  const source=html.slice(html.indexOf("function displayedMessage("),html.indexOf("const pageSize ="));
  const {displayedMessage,chatPreview}=runInNewContext(source+"\n({displayedMessage,chatPreview})");
  const marker="[Number A private lookup]";
  const reply=displayedMessage(marker,"outbound","");
  assert.match(reply,/Reply text was not saved/);
  assert.equal(chatPreview({last_content:marker,last_direction:"outbound"}),"AI agent reply");
  assert.equal(displayedMessage(marker,"inbound"),marker);
  assert.match(displayedMessage(marker,"outbound","昨天我跟谁聊过？"),/请在 WhatsApp 查看/);
  assert.match(displayedMessage(marker,"outbound","昨天我跟誰聊過？"),/請在 WhatsApp 查看/);
  assert.equal(displayedMessage("actual text","outbound","谁"),"actual text");
  assert.ok(html.includes("displayedMessage(m.content,m.direction,lastQuestion)"));
  assert.match(html,/getElementById\("threadHead"\).replaceChildren\([\s\S]*?\.filter\(Boolean\)\)/);
});
