import { webPort as configuredPort } from '../src/port.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync,mkdtempSync,realpathSync,rmSync } from 'node:fs';
import { resolve,join,sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { base,instance,data,directory,evidence,save,read,sha,receipts,until,identity,verifyHost } from './m32-harness.mjs';
import { browserEnvironment } from './m32-browser-env.mjs';

const phase=process.argv[3]||'fresh';
const dir=directory('six/'+instance);
const report={phase,instance,start:new Date().toISOString(),checks:{},turns:[],screens:[],errors:[]};
const file=join(dir,phase+'.json');
const persist=()=>save(file,report);
const host=receipts().findLast(r=>r.kind==='listening');
report.pid=host.pid;
const clients=['agy','claude-code','codex','dsh','kimi','opencode'];
const actor=identity('six');
const root=resolve('.');
const temp=realpathSync('.tmp');
const sandbox=mkdtempSync(join(temp,'m32-six-'));
Object.assign(process.env,{TEMP:sandbox,TMP:sandbox,TMPDIR:sandbox});
const query=(sql,...args)=>{
  const db=new DatabaseSync(join(data,'ledger.sqlite'),{readOnly:true});
  try {return db.prepare(sql).all(...args).map(r=>({...r}));} finally {db.close();}
};
const sessions=()=>Object.fromEntries(query('SELECT memberId,sessionId FROM native_sessions WHERE threadId=?',actor.state.threadId)
  .map(m=>[m.memberId,sha(m.sessionId)]));
const ids=values=>[...values].sort();
const project=()=>actor.snapshot();
const timeout=205;
let browser,page;
async function shot(key) {
  const name=phase+'-'+key+'.png';
  await page.screenshot({path:join(dir,name),animations:'disabled'});
  report.screens.push(name);
  persist();
}
async function observe(type,action) {
  const [reply]=await Promise.all([page.waitForResponse(r=>r.url()===base+'/api/commands' &&
    r.request().method()==='POST' && r.request().postDataJSON().type===type,{timeout:25000}),action()]);
  assert.equal(reply.status(),200);
  const result=await reply.json();
  return {input:reply.request().postDataJSON(),result};
}
async function uiTurn(text) {
  await page.locator('#text').fill(text);
  const {input,result}=await observe('message.send',()=>page.locator('#send').click());
  assert.equal(input.text,text);
  assert.equal(input.threadId,actor.state.threadId);
  assert.deepEqual(ids(result.targets),clients);
  return result;
}
const collect=async({turnId,messageId},name,expected='completed')=>{
  const rows=await until(async()=>{
    const thread=await project();
    const matching=thread.messages.filter(m=>m.turnId===turnId);
    const users=matching.filter(m=>m.role==='user');
    const answers=matching.filter(m=>m.role==='assistant');
    assert.equal(users.length,1);
    assert.equal(users[0].id,messageId);
    if(answers.length===6 && answers.every(m=>m.status!=='running')) return answers;
  },name,timeout);
  const trace=receipts().filter(e=>e.turnId===turnId);
  const proof={...evidence({turnId,messageId,trace,rows}),name,bindings:sessions()};
  report.turns.push(proof);persist();
  console.log(name,rows.map(m=>m.memberId+'/'+m.status+'/'+m.text.length).join(' '));
  assert.deepEqual(ids(rows.map(m=>m.memberId)),clients);
  assert.equal(new Set(rows.map(m=>m.id)).size,6);
  for(const row of rows) {
    assert.equal(row.sourceId,messageId);
    assert.equal(row.status,expected,row.memberId+' '+row.error);
    const signals=trace.filter(e=>e.memberId===row.memberId);
    const processes=signals.filter(e=>e.kind==='native.spawn' && e.pid && e.pid!==host.pid);
    assert.ok(processes.length,'missing native launch: '+row.memberId);
    if(expected==='completed') {
      assert.ok(row.text.trim()&&!/^\s*Error:/im.test(row.text));
      assert.ok(!/DSML|<\/?(?:AskUserQuestion|ExitPlanMode|council)\b|## Plan Workflow|You have been invoked in|Primary working directory:|(?:计划|规划)模式|plan mode|工作区(?:位于|路径|目录|[:：])|\[redacted-path\]/iu.test(row.text),'Unexpected native control text in '+name+' '+row.memberId);
      assert.deepEqual(row.events.map(e=>e.seq),Array.from({length:row.events.length},(_,i)=>i+1));
      const ctx=signals.filter(e=>e.kind==='agent.context');
      assert.equal(ctx.length,1);
      assert.equal(ctx[0].sources.filter(s=>s.kind==='group-delivery'&&s.digest.length===64).length,1);
      if(ctx[0].appendSha256) {
        const prepared=signals.filter(e=>e.kind==='native.prepared');
        const sent=signals.filter(e=>e.kind==='native.prompt-sent');
        assert.equal(prepared.length,1);
        assert.equal(sent.length,1);
        assert.ok(ctx[0].at<=prepared[0].at&&prepared[0].at<=sent[0].at&&processes.some(p=>p.pid===sent[0].pid));
      }
      const bound=signals.filter(e=>e.kind==='session.bound');
      assert.equal(bound.length,1);
      assert.equal(sha(bound[0].nativeId),proof.bindings[row.memberId]);
      assert.equal(bound[0].resumed,name!=='first');
      assert.doesNotMatch(row.text,/L0：只用当前身份|会话来源（仅作参考）|## Plan Workflow|You have been invoked in|Primary working directory:/i);
      if(name==='second') assert.ok(row.text.includes('@all hi'),'Missing quoted user text: '+row.memberId);
      assert.ok(row.model,'No observed model: '+row.memberId);
      assert.equal(row.modelSource,signals.findLast(e=>e.kind==='agent.model')?.result);
      assert.ok(['served','session'].includes(row.modelSource),'Missing session model: '+row.memberId);
    }
  }
  return proof;
};
try {
  if(phase==='fresh') {
    assert.equal(actor.state.cookie,undefined);
    const before=query('SELECT (SELECT count(*) FROM members) AS members,(SELECT count(*) FROM teams) AS teams,(SELECT count(*) FROM threads) AS threads,(SELECT count(*) FROM projects) AS projects,(SELECT count(*) FROM messages) AS messages')[0];
    assert.ok(Object.values(before).every(n=>n===0));
    report.before=before;
    const {chromium}=await import('playwright-core');
    browser=await chromium.launch({executablePath:process.env.SPIKE_CHROME||join(process.env.ProgramFiles,'Google/Chrome/Application/chrome.exe'),
      headless:true,downloadsPath:sandbox,env:browserEnvironment(sandbox),args:['--enable-automation','--disable-background-networking','--disable-component-update',
        '--disable-breakpad','--disable-crash-reporter','--disable-sync','--no-first-run','--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--disk-cache-dir='+join(sandbox,'cache')]});
    const cdp=await browser.newBrowserCDPSession();
    report.browserPid=(await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(p=>p.type==='browser').id;
    const profile=(await cdp.send('Browser.getBrowserCommandLine')).arguments.find(v=>v.startsWith('--user-data-dir=')).slice(16);
    assert.ok(realpathSync(profile).startsWith(sandbox+sep));
    const context=await browser.newContext({viewport:{width:1280,height:800},locale:'zh-CN',serviceWorkers:'block'});
    await context.route('**/*',route=>route.request().url().startsWith(base+'/')?route.continue():route.abort());
    page=await context.newPage();
    page.on('pageerror',e=>report.errors.push(e.message));
    page.setDefaultTimeout(20000);
    await page.goto(base,{waitUntil:'domcontentloaded'});
    await page.locator('#setup').waitFor();
    await page.waitForFunction(()=>document.querySelectorAll('#providers .client input[type=checkbox]:checked:enabled').length===6,null,{timeout:75000});
    const cookies=await context.cookies();
    const owner=cookies.find(c=>c.name==='v2_'+configuredPort());
    assert.ok(owner?.httpOnly);
    actor.state.cookie=owner.name+'='+owner.value;
    actor.persist();
    assert.equal(await verifyHost(actor),report.pid);
    const providers=await actor.api('providers');
    const actual=await page.locator('#providers .client input[type=checkbox]:checked:enabled').evaluateAll(nodes=>nodes.map(n=>n.value));
    assert.deepEqual(ids(actual),clients);
    assert.deepEqual(ids(providers.filter(p=>p.available).map(p=>p.id)),clients);
    report.profiles=providers.map(({id,pluginId,model,effort,carrier,accountId,accountLabel,status,sha256,version})=>
      ({id,pluginId,model,effort,carrier,accountId,accountLabel,status,sha256,version}));
    const log=receipts();
    for(const p of providers) {
      assert.equal(log.filter(r=>r.kind==='probe'&&r.id===p.id&&r.available).length,1);
      assert.ok(log.some(r=>r.kind==='started' && r.id===p.pluginId && r.sha256===p.sha256));
    }
    report.checks['J1-03']='PASS';
    await shot('01-empty');
    await page.locator('#name').fill('六端验收 '+randomUUID().slice(0,8));
    const {input,result}=await observe('project.create',()=>page.locator('#create').click());
    assert.deepEqual(ids(input.members.map(m=>m.provider)),clients);
    Object.assign(actor.state,result);actor.persist();
    const firstThread=await project();
    assert.equal(firstThread.members.length,6);
    assert.deepEqual(ids(firstThread.members.map(m=>m.provider)),clients);
    report.threadId=result.threadId;
    report.members=firstThread.members.map(({id,provider,name,carrier,accountId})=>({id,provider,name,carrier,accountId}));
    report.checks['J1-01']='PASS';
    await shot('02-team');
    const first=await uiTurn('@all hi');
    await page.locator('#stop').waitFor();
    await shot('03-running');
    const one=await collect(first,'first');
    await page.waitForFunction(id=>document.querySelectorAll('#messages [data-turn="'+id+'"][data-status=completed]').length===6,first.turnId);
    await shot('04-answers');
    const beforeReload=await project();
    await page.reload({waitUntil:'domcontentloaded'});
    await page.locator('#messages [data-message="'+first.messageId+'"]').waitFor();
    await page.waitForFunction(()=>document.querySelectorAll('#messages [data-message]').length===7);
    const visible=await page.locator('#messages [data-message]').evaluateAll(rows=>rows.map(r=>[r.dataset.message,r.dataset.member,r.dataset.status]));
    const after=await project();
    assert.deepEqual(after.members,beforeReload.members);
    assert.equal(after.threadId,firstThread.id);
    assert.deepEqual(visible,after.messages.map(m=>[m.id,m.memberId||'',m.status]));
    assert.deepEqual(after.messages,beforeReload.messages);
    assert.doesNotMatch(await page.locator('#messages').textContent(),/Error:/);
    report.reloaded=visible;
    report.checks['J1-02']='PASS';
    await shot('05-refresh');
    const second=await uiTurn('@all 只复述我在这个对话中发出的第一条消息，请勿使用工具。');
    const two=await collect(second,'second');
    assert.deepEqual(two.bindings,one.bindings);
    report.checks.sameNativeSession=6;
    await shot('06-resumed');
    const long=await uiTurn('@all 请写一篇至少六千字的四季风景散文，每个季节八段具体风景，不要提纲或概述，直接输出正文，不用工具。');
    const active=await until(async()=>{
      const trace=receipts().filter(e=>e.turnId===long.turnId);
      const active=clients.flatMap(memberId=>{
        const logs=trace.filter(e=>e.memberId===memberId);
        if(logs.some(e=>e.kind==='session.bound')) throw Error('Completed before stop: '+memberId);
        const proc=logs.findLast(e=>e.kind==='native.spawn');
        if(!proc || logs.some(e=>e.pid===proc.pid && e.kind==='native.exit')) return [];
        const ready=logs.find(e=>e.at>=proc.at && (proc.role==='acp'
          ? e.kind==='acp.prompt-sent' && e.pid===proc.pid : e.kind==='native.prompt-sent' && e.pid===proc.pid));
        if(!ready) return [];
        return [{pid:proc.pid,memberId,role:proc.role,dispatch:ready.kind,dispatchAt:ready.at}];
      });
      if(active.length!==6) return;
      const stream=(await project()).messages.filter(m=>m.turnId===long.turnId && m.role==='assistant' && m.status==='running');
      if(stream.length===6 && stream.some(m=>m.text.length)) return active.map(e=>({
        ...e,publicChars:stream.find(m=>m.memberId===e.memberId).text.length,
      }));
    },'six dispatched native turns while streaming',60);
    report.runningPids=active;
    report.stopClickAt=Date.now();
    await observe('turn.stop',()=>page.locator('#stop').click());
    await collect(long,'stop','canceled');
    await until(async()=>{
      const logs=receipts().filter(e=>e.turnId===long.turnId);
      return active.every(e=>logs.some(r=>r.memberId===e.memberId && r.pid===e.pid && r.kind==='native.exit'));
    },'all native children stopped',30);
    const stopped=receipts().filter(e=>e.turnId===long.turnId);
    for (const e of active) {
      const related=stopped.filter(r=>r.memberId===e.memberId&&r.pid===e.pid);
      e.terminateAt=related.find(r=>r.kind==='native.terminate')?.at;
      e.exitAt=related.find(r=>r.kind==='native.exit')?.at;
      assert.ok(e.dispatchAt<=report.stopClickAt && e.terminateAt>=report.stopClickAt && e.exitAt>=e.terminateAt,
        'No verified stop of active process: '+e.memberId);
    }
    await wait(1500);
    const canceled=(await project()).messages.filter(m=>m.turnId===long.turnId && m.role==='assistant');
    assert.equal(canceled.length,6);
    assert.ok(canceled.every(m=>m.status==='canceled'));
    assert.deepEqual(sessions(),one.bindings);
    report.checks.canceled=6;
    await shot('07-canceled');
  } else {
    assert.equal(phase,'restart');
    const previous=read(join(dir,'fresh.json'));
    assert.equal(previous.status,'PASS');
    assert.notEqual(host.pid,previous.pid);
    assert.equal(await verifyHost(actor),host.pid);
    await until(async()=>(await actor.api('providers')).filter(p=>p.available).length===6,'restart all',65);
    const before=await project();
    assert.equal(before.messages.filter(m=>m.status==='canceled').length,6);
    const restored=await actor.command('message.send',{text:'@all 仅答继续两个字，不使用工具。'});
    const proof=await collect(restored,'restart');
    assert.deepEqual(proof.bindings,previous.turns[0].bindings);
    report.checks.resumedAfterRestart=6;
  }
  report.level50=receipts().filter(e=>e.level===50).length;
  assert.equal(report.level50,0);
  assert.deepEqual(report.errors,[]);
  report.status='PASS';
} catch(error){
  report.error=error.message.slice(0,560);
  if(page && browser?.isConnected()) await shot('failure').catch(()=>{});
  report.status='FAIL';throw error;
} finally {
  await browser?.close();
  assert.equal(realpathSync(sandbox),sandbox);
  assert.ok(sandbox.startsWith(temp+sep+'m32-six-'));
  rmSync(sandbox,{recursive:true,force:true,maxRetries:6});
  report.cleaned=!existsSync(sandbox);
  report.finished=new Date().toISOString();
  persist();
}
