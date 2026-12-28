#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const modes = ['doctor','customers','preview','boss','benchmark','all'];
const mode = process.argv[2] ?? 'all';
assert.ok(modes.includes(mode) && process.argv.length <= 4, 'verify.mjs doctor|customers|preview|boss|benchmark|all [checkout]');
const root = resolve(process.argv[3] || '.');
const output = resolve('data/qa/verify-yuni');
process.chdir(root);
assert.ok(existsSync('scripts/start-test-server.ts') && existsSync('src/admin/agent-chat.ts'),
  'This checkout lacks the current Yuni test server. Pass the implementation checkout as the second argument.');
const require = createRequire(join(root,'package.json'));
const pg = require('pg');
const runtime = join(homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node');
const {chromium} = require(require.resolve('playwright',{paths:[root,runtime,join(homedir(),'.cache/yuni-verify')]}));
const load = name => import(pathToFileURL(join(root,name)).href);
const {startTestServer} = await load('scripts/start-test-server.ts');
const {numberASession,numberADigits} = await load('src/number-a.ts');
const bin = join(homedir(),'.cache/yuni-verify/node_modules/@embedded-postgres',process.platform+'-'+process.arch,'native/bin');
const tool = name => existsSync(join(bin,name)) ? join(bin,name) : name;
const run = (cmd,...args) => execFileSync(cmd,args,{encoding:'utf8',timeout:35000}).trim();
const revision = () => run('git','rev-parse','HEAD');
const report = {mode, root, revision:revision(), started:new Date(), postgres:run(tool('initdb'),'--version'),
  changes:run('git','status','--short','--','src','db','prompts','scripts/start-test-server.ts','package*.json'),
  actions:[], browserRequests:[], providerRoles:[], graph:[], blocked:[], cleanup:[], passed:false};
mkdirSync(output,{recursive:true});
const proof = mkdtempSync(join(output,'run-'));
const work = mkdtempSync(join(tmpdir(),'yuni-verify-'));
const cluster = join(work,'db');
const save = (file,data) => writeFileSync(join(proof,file),data);
const record = (action,result) => { report.actions.push({action,result}); console.log(action,JSON.stringify(result)); };
const local = '127.0.0.1';
const password = randomUUID(), secret = randomUUID(), boss = '12025550189';
const question = 'How many contacts have VIP in their saved WhatsApp name?';
const answer = '1 contact.';
const auth = {Authorization:'Basic '+Buffer.from('admin:'+password).toString('base64')};
let app, browser, db, page, mock, running=false;
console.log('Evidence',proof);
const cleanup = [];
let interrupted = false;
for(const signal of ['SIGINT','SIGTERM']) process.on(signal,()=>{
  interrupted=true;
  process.exitCode=1;
  void browser?.close().catch(()=>{});
});
const stop = async () => {
  for (const [name,fn] of cleanup.reverse()) {
    try {await fn(); report.cleanup.push(name);}
    catch { report.passed=false; process.exitCode=1; console.error('Cleanup failed',name,work); }
  }
  save('proof.json',JSON.stringify(report,null,2));
};
async function launch() {
  const pw = join(work,'pg-password');
  const dbPass = randomUUID();
  writeFileSync(pw,dbPass,{mode:0o600});
  cleanup.push(['scratch removed',()=>{assert.ok(!running); rmSync(work,{recursive:true,force:true});}]);
  run(tool('initdb'),'-D',cluster,'-U','verify','-A','scram-sha-256','--pwfile='+pw,'--no-locale','-E','UTF8');
  rmSync(pw);
  const reserve = createServer().listen(0,local);
  await once(reserve,'listening');
  const port = reserve.address().port;
  await new Promise(resolve=>reserve.close(resolve));
  cleanup.push(['PostgreSQL stopped',()=>{
    if (existsSync(join(cluster,'postmaster.pid'))) run(tool('pg_ctl'),'-D',cluster,'-w','-m','fast','stop');
    running=false;
  }]);
  run(tool('pg_ctl'),'-D',cluster,'-l',join(work,'pg.log'),'-w','-t','20','-o',"-c listen_addresses=127.0.0.1 -c unix_socket_directories='' -p "+port,'start');
  running=true;
  const url='postgresql://verify:'+dbPass+'@127.0.0.1:'+port+'/postgres';
  db=new pg.Client({connectionString:url});
  await db.connect();
  cleanup.push(['database disconnected',()=>db.end()]);
  const {rows:[owner]}=await db.query("select current_setting('data_directory') as dir");
  assert.equal(run('realpath',owner.dir),run('realpath',cluster));
  report.isolatedCluster=true;
  mock=createServer(async(req,res)=>{
    res.setHeader('content-type','application/json');
    try {
      const chunks=[];
      for await(const chunk of req) chunks.push(chunk);
      const body=JSON.parse(Buffer.concat(chunks).toString());
      if(req.url==='/fixture-agent/messages'){
        report.graph.push({kind:body.type??body.status,to:body.to,text:body.text?.body});
        res.end(JSON.stringify({messaging_product:'whatsapp',messages:[{id:'wamid.'+randomUUID()}]}));
        return;
      }
      assert.equal(req.url,'/chat/completions');
      const role=body.messages[0].content.split(' ')[2].replace(/\.$/,'');
      report.providerRoles.push(role);
      const {facts}=JSON.parse(body.messages[1].content);
      let result;
      if(role==='planner') result={action:'customers',report:'count',language:'english',selection:{term:'VIP',source:'saved',absent:false}};
      else if(role==='writer') result={answer:String(facts.totalContacts)+' contact.'};
      else if(role==='verifier') result={valid:true,requested:{term:'VIP',source:'saved',absent:false},needsDiscussion:false};
      else throw Error('Unexpected role');
      res.end(JSON.stringify({choices:[{message:{role:'assistant',content:JSON.stringify(result)},finish_reason:'stop'}]}));
    } catch {report.blocked.push('unexpected provider call');res.writeHead(400).end('{}');}
  }).listen(0,local);
  await once(mock,'listening');
  cleanup.push(['mock stopped',()=>{mock.closeAllConnections();return new Promise(resolve=>mock.close(resolve));}]);
  const origin='http://127.0.0.1:'+mock.address().port;
  app=await startTestServer({DATABASE_URL:url,ADMIN_PASSWORD:password,MEDIA_DIR:join(work,'media'),
    LINKED_AUTH_DIR:join(work,'linked-auth'),WA_HUMAN_SOURCE:'linked',WA_AGENT_PHONE_NUMBER_ID:'fixture-agent',
    WA_AGENT_APP_SECRET:secret,WA_AGENT_ACCESS_TOKEN:'fixture',WA_AGENT_VERIFY_TOKEN:'fixture',
    LLM_MODEL:'gemini-fixture',LLM_API_KEY:'fixture',LLM_BASE_URL:origin,GRAPH_BASE_URL:origin,GRAPH_API_VERSION:''});
  cleanup.push(['app stopped',()=>app.close()]);
  report.origin=app.origin;
  await db.query('INSERT INTO boss_numbers(wa_id) VALUES ($1)',[boss]);
  await db.query('INSERT INTO linked_sessions(id,phone) VALUES ($1,$2) ON CONFLICT(id) DO UPDATE SET phone=$2',[numberASession,numberADigits]);
  for (const [phone,label,profile,group,texts] of [
    ['12025550166','Alex VIP','Alex Green',false,['Quote 20 notebooks.','Which colour?','Correction, 30 green notebooks.']],
    ['12025550167','Mina Lake','VIP Mina',false,['Thank you.']],
    ['12025550168','VIP group','Club',true,['GROUP_CANARY']]
  ]){
    const jid=phone+(group?'@g.us':'@s.whatsapp.net');
    await db.query('INSERT INTO linked_chats(session_id,jid,phone_digits,saved_name,notify_name,is_group) VALUES ($1,$2,$3,$4,$5,$6)',[numberASession,jid,phone,label,profile,group]);
    for(const [i,text] of texts.entries()) await db.query("INSERT INTO linked_messages(session_id,chat_jid,wa_message_id,raw_type,sent_at,text_body,from_me) VALUES($1,$2,$3,'text',now()-$4::int*interval '1 minute',$5,$6)",[numberASession,jid,randomUUID(),5-i,text,i===1]);
  }
}
async function request(path,status,headers={},options={}){
  const res=await fetch(app.origin+path,{redirect:'error',signal:AbortSignal.timeout(6000),headers,...options});
  record((options.method||'GET')+' '+path, res.status);
  assert.equal(res.status,status);
  return res;
}
async function doctor(){
  assert.equal(revision(),report.revision);
  assert.equal(new URL(app.origin).hostname,local);
  assert.equal((await (await request('/health',200)).json()).ok,true);
  for(const path of ['/admin/','/admin/api/number-a/chats','/admin/api/agent-runs','/admin/api/benchmark']) await request(path,401);
  assert.match(await (await request('/admin/',200,auth)).text(),/Yuni Memory/);
  const rows=await (await request('/admin/api/number-a/chats',200,auth)).json();
  assert.deepEqual(rows.map(r=>r.saved_name).sort(),['Alex VIP','Mina Lake']);
  await request('/admin/api/number-a/chats/'+rows[0].id+'/messages',401);
  record('Ready · authenticated directory',rows.map(r=>r.saved_name));
}
async function openBrowser(){
  browser=await chromium.launch({headless:true,...(existsSync(chromium.executablePath())?{}:{channel:'chrome'})});
  cleanup.push(['browser closed',()=>browser.close()]);
  const context=await browser.newContext({httpCredentials:{origin:app.origin,username:'admin',password},serviceWorkers:'block',viewport:{width:1280,height:850}});
  await context.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin===app.origin) return route.continue();
    report.blocked.push(url.protocol+' external');return route.abort();
  });
  page=await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('response',res=>report.browserRequests.push([res.request().method(),new URL(res.url()).pathname,res.status()]));
  page.on('pageerror',e=>report.blocked.push(e.name));
}
async function snap(name){
  await page.screenshot({path:join(proof,name+'.png')});
  save(name+'.aria.txt',await page.locator('body').ariaSnapshot());
}
async function visit(view){
  await page.goto(app.origin+'/admin/'+(view?'?view='+view:''),{waitUntil:'domcontentloaded'});
  await page.getByRole('heading',{name:'Yuni Memory'}).waitFor();
}
const click = async selector => {await page.locator(selector).click();record('Click',selector);};
async function customers(){
  for(const entry of ['menu','link','settings','default']){
    await visit({menu:'ask',link:'customers',settings:'connections',default:''}[entry]);
    if(entry==='settings') await click('#connections [data-page=customers]');
    if(entry==='menu') await click('header [data-page=customers]');
    const search=page.getByRole('searchbox',{name:'Search conversations'});
    await page.locator('.conv').filter({hasText:'Mina Lake'}).waitFor();
    await search.fill('missing-zebra');
    await page.getByText('No matching chats',{exact:true}).waitFor();
    await snap('customers-'+entry+'-empty');
    await search.fill('notebooks');
    const alex=page.locator('.conv').filter({hasText:'Alex VIP'});
    await alex.waitFor();
    assert.equal(await page.locator('.conv').count(),1);
    await snap('customers-'+entry+'-search');
    await alex.click();
    const thread=page.locator('#messages .msg .bubble');
    await thread.filter({hasText:'Correction, 30 green notebooks.'}).waitFor();
    const text=await thread.allTextContents();
    assert.equal(text.length,3);
    for (const [i,word] of ['20 notebooks','Which colour','30 green notebooks'].entries()) assert.ok(text[i].includes(word));
    record(entry+' · search missing-zebra, notebooks, open Alex VIP',text);
    await snap('customers-'+entry+'-thread');
  }
}
async function preview(){
  await request('/admin/api/agent-chat',403,auth,{method:'POST',body:'{}'});
  await request('/admin/api/agent-chat',400,{...auth,'X-Requested-With':'yunimemory','Content-Type':'application/json'},{method:'POST',body:JSON.stringify({text:'x'.repeat(4097)})});
  const before=report.graph.length;
  for(const entry of ['send','enter','submenu']){
    await visit({send:'customers',enter:'ask',submenu:'agent'}[entry]);
    if(entry==='submenu') await click('#agentNav [data-page=ask]');
    if(entry==='send') await click('header [data-page=ask]');
    const input=page.getByRole('textbox',{name:'Message Yuni'});
    assert.equal(await input.getAttribute('maxlength'),'4096');
    await input.fill(question);
    await snap('preview-'+entry+'-question');
    const pending=page.waitForResponse(r=>r.url().endsWith('/api/agent-chat')&&r.request().method()==='POST');
    if(entry==='enter') await input.press('Enter'); else await click('#askSend');
    const response=await pending;
    assert.equal(response.status(),200);
    const {reply}=await response.json();
    assert.equal(reply,answer);
    await page.locator('#askLog .turn:not(.mine) p').filter({hasText:answer}).waitFor();
    record('Preview '+entry+' · '+question,reply);
    await snap('preview-'+entry+'-reply');
    await click('#askNew');
    assert.equal(await page.locator('#askLog .turn').count(),0);
  }
  assert.equal(report.graph.length,before);
}
async function benchmark(){
  for(const entry of ['menu','link']){
    await visit(entry==='menu'?'customers':'benchmark');
    if(entry==='menu'){await click('header [data-page=ask]');await click('#agentNav [data-page=benchmark]');}
    const input=page.getByRole('searchbox',{name:'Find a case'});
    await input.fill('Y001');
    await snap('benchmark-'+entry+'-search');
    await page.locator('#benchmarkReport summary').filter({hasText:'Y001'}).click();
    await page.locator('#benchmarkReport .facts').filter({hasText:'Expected plan'}).waitFor();
    assert.equal(await page.locator('#benchmarkReport details').count(),1);
    const download=page.waitForEvent('download');
    await page.getByRole('button',{name:'Download JSON'}).click();
    const file=join(proof,'benchmark-'+entry+'.json');
    await (await download).saveAs(file);
    const data=JSON.parse(readFileSync(file));
    assert.equal(data.rows.length,500);
    assert.deepEqual(data.rows,(await (await request('/admin/api/benchmark',200,auth)).json()).rows);
    assert.ok((await page.locator('#benchmarkReport summary').innerText()).includes(data.rows[0].question));
    record(entry+' · open Y001 and download JSON',data.rows.length);
    await snap('benchmark-'+entry+'-download');
  }
}
async function bossChat(){
  const message={from:boss,id:'wamid.'+randomUUID(),timestamp:String(Math.floor(Date.now()/1000)),type:'text',text:{body:question}};
  const body=JSON.stringify({object:'whatsapp_business_account',entry:[{id:'test',changes:[{field:'messages',value:{
    messaging_product:'whatsapp',metadata:{display_phone_number:'12025550180',phone_number_id:'fixture-agent'},
    contacts:[{wa_id:boss,profile:{name:'Taylor Verify'}}],messages:[message]
  }}]}]});
  const signature='sha256='+createHmac('sha256',secret).update(body).digest('hex');
  const send=(sig,status)=>request('/webhook/agent',status,{'content-type':'application/json','x-hub-signature-256':sig},{method:'POST',body});
  await send('invalid',401);
  assert.equal((await db.query('SELECT * FROM webhook_events')).rowCount,0);
  record('Boss text · signed synthetic webhook and redelivery',question);
  await send(signature,200);
  await send(signature,200);
  for (let i=0;i<100;i++){
    const result=await db.query("SELECT id FROM agent_runs WHERE status='replied' AND delivery_state='sent'");
    if(result.rowCount===1) break;
    await pause(150);
  }
  const rows=await (await request('/admin/api/conversations?channel=agent',200,auth)).json();
  assert.equal(rows.length,1);
  assert.equal(rows[0].last_content,answer);
  const search='/admin/api/conversations?channel=agent&q='+encodeURIComponent(answer);
  await request(search,401);
  assert.deepEqual((await (await request(search,200,auth)).json()).map(r=>r.id),[rows[0].id]);
  record('Admin search and preview show the delivered customer reply',answer);
  const path='/admin/api/conversations/'+rows[0].id+'/messages';
  await request(path,401);
  const messages=await (await request(path,200,auth)).json();
  assert.deepEqual(messages.map(m=>[m.direction,m.content]),[['inbound',question],['outbound',answer]]);
  for(const entry of ['menu','link','settings']){
    await visit({menu:'customers',link:'agent',settings:'connections'}[entry]);
    if(entry==='settings') await click('#connections [data-page=agent]');
    if(entry==='menu'){await click('header [data-page=ask]');await click('#agentNav [data-page=agent]');}
    const contact=page.locator('.conv').filter({hasText:'Taylor Verify'});
    await contact.filter({hasText:answer}).waitFor();
    await snap('boss-'+entry+'-inbox');
    await contact.click();
    await page.locator('#messages .msg.outbound.agent .bubble').filter({hasText:answer}).waitFor();
    assert.ok((await page.locator('#messages .msg.inbound').innerText()).includes(question));
    await snap('boss-'+entry+'-thread');
  }
  const runs=await db.query('SELECT status,delivery_state FROM agent_runs');
  assert.deepEqual(runs.rows,[{status:'replied',delivery_state:'sent'}]);
  assert.equal((await db.query('SELECT id FROM messages')).rowCount,2);
  assert.deepEqual(report.graph.map(e=>e.kind).sort(),['reaction','read','text']);
  assert.deepEqual(report.graph.filter(e=>e.kind==='text'),[{kind:'text',to:boss,text:answer}]);
  record('One reply across delivery, API and browser',runs.rows);
}
try {
  await launch();
  await doctor();
  assert.ok(!interrupted);
  if(mode!=='doctor') await openBrowser();
  const journeys={customers,preview,benchmark,boss:bossChat};
  for(const [name,journey] of Object.entries(journeys)){
    if(mode!=='all' && name!==mode) continue;
    const before=report.providerRoles.length;
    await journey();
    if(name==='customers'||name==='benchmark') assert.equal(report.providerRoles.length,before);
    else assert.ok(report.providerRoles.slice(before).includes('planner'));
    if(name!=='boss'){
      assert.equal((await db.query('SELECT id FROM messages')).rowCount,0);
      assert.equal(report.graph.length,0);
    }
    record(name,'verified');
  }
  assert.deepEqual(report.blocked,[]);
  assert.equal((await db.query('SELECT id FROM linked_messages')).rowCount,5);
  assert.equal(revision(),report.revision);
  assert.ok(!interrupted);
  report.passed=true;
} catch(error){
  report.error=error.name;
  if(page) await snap('failure').catch(()=>{});
  console.error(error);
  process.exitCode=1;
} finally {
  await stop();
}
assert.ok(existsSync(join(proof,'proof.json')) && !existsSync(work));
console.log(report.passed?'PASS':'FAIL',proof);
