import { randomBytes } from 'node:crypto';
import { basename, join } from 'node:path';
import { checkHost } from '../scripts/m31-freeze.mjs';
import { browserRun } from './m31-browser.mjs';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { build,cmd,identity,proof,read,runRoot,url as origin } from './m31-harness.mjs';
const acp=process.argv[2]==='acp';
const seal=process.env.SPIKE_BUNDLE && basename(build);
const withReader=process.argv.includes('--reader');
const key=acp?'native-acp':withReader?'native-ui':'native';
const check=phase=>seal && checkHost(build,seal,'check',key+'-'+phase);
const run=runRoot(seal?key+'-'+seal:key);
const report={checkBefore:check('before'),before:await run.start(),mappings:[],rounds:[],concurrency:[]};
let screen;
const path=join(run.out,'sessions.json');
const expected=read(acp?'packages-local/agent-kimi.json':'packages-local/agent-codex-compat.json');
const A=identity(),B=identity();
const query=threadId=>'projection?threadId='+threadId;
async function round(scopes,second) {
  const rows=await Promise.all(scopes.map(async ({threadId,marker})=>{
    const text=second?'只输出我在此会话第一条消息指定的核验码原文，不要标签，不用工具，不查文件。'
      :'本会话专用核验码是 '+marker+'。请记住它，只需回答包含它的完整 HTML 文档，必须为单一 html 代码块，有 title 和 h1。不要调用工具或查文件。';
    const {turnId}=await A.command(cmd('message.send',{threadId,text,targets:['member']}));
    return {threadId,turnId,marker};
  }));
  const deadline=Date.now()+230000;
  const live=new DatabaseSync(join(run.data,'ledger.sqlite'),{readOnly:true});
  const running=live.prepare("SELECT threadId,turnId,timestamp FROM messages WHERE role='assistant' AND status='running'");
  let peak=[];
  for (let step=0;step<90;step++) {
    const observed=running.all().filter(m=>rows.some(r=>r.turnId===m.turnId));
    if(observed.length>peak.length) peak=observed;
    if(peak.length===3) break;
    await wait(50);
  }
  live.close();
  report.concurrency.push({second,at:new Date().toISOString(),simultaneous:peak});
  const results=await Promise.all(rows.map(async row=>{
    while(Date.now()<deadline){
      await wait(500);
      const {thread}=await A.api(query(row.threadId));
      const turn=thread.turns.find(t=>t.id===row.turnId);
      if (['queued','running'].includes(turn?.status)) continue;
      const answer=thread.messages.find(m=>m.turnId===row.turnId && m.role==='assistant');
      return {...row,status:turn.status,answer:answer?.text.slice(0,400),error:answer?.error?.slice(0,180),artifact:thread.artifacts[0]?.id};
    }
    throw Error('Native client did not finish');
  }));
  const db=new DatabaseSync(join(run.data,'ledger.sqlite'),{readOnly:true});
  const sessions=db.prepare('SELECT * FROM native_sessions ORDER BY threadId').all();
  db.close();
  report.rounds.push(results);
  report.mappings.push(sessions);
  proof(path,report);
  console.log(results.map(({status,answer,marker,error})=>({status,correct:answer?.includes(marker),error})));
  assert.equal(new Set(sessions.map(r=>r.sessionId)).size,3);
  for (const r of results) {
    assert.equal(r.status,'completed');
    assert.ok(r.answer.includes(r.marker));
    assert.ok(!results.some(other=>r!==other && r.answer.includes(other.marker)));
    assert.ok(r.artifact);
  }
  assert.equal(new Set(peak.map(r=>r.threadId)).size,3);
}
try {
  if (withReader) {
    const env={...process.env};
    for (const key of ['USERPROFILE','APPDATA','LOCALAPPDATA','HOME']) {
      const original=process.env['M31_DESKTOP_'+key];
      if (original) env[key]=original;
      else if(key==='HOME') delete env[key];
    }
    // Retry only a browser startup that did not issue a single page request.
    // Any failure after the first request terminates the check with its own record.
    for (let attempt=1;attempt<=3;attempt++) {
      screen=await browserRun(run,1100,740,env);
      screen.page.setDefaultNavigationTimeout(75000);
      try {
        await screen.ready();
        await screen.page.goto('about:blank');
        break;
      } catch (error) {
        run.record({kind:'cold-screen-failure',attempt,reason:error.message,requests:screen.report.requests});
        if (attempt===3||error.name!=='TimeoutError'||screen.report.requests.length) throw error;
        await screen.chrome.close();
      }
    }
  }
  report.client=await run.manage('install',{file:expected.file,expected});
  const provider=(await A.api('providers')).find(p=>p.id===(acp?'kimi':'codex'));
  assert.ok(provider?.available,provider?.reason);
  assert.equal(provider.carrier,acp?'acp':'cli');
  report.provider=provider;
  report.panelCount=(await A.api('panels')).length;
  assert.equal(report.panelCount,0);
  const name='同名协作项目';
  const one=await A.command(cmd('project.create',{name,members:[{
    id:'member',name:'本地协作成员',provider:provider.id,carrier:provider.carrier,accountId:'isolated-existing',
  }]}));
  const two=await A.command(cmd('project.create',{name,teamId:one.teamId}));
  const three=await A.command(cmd('thread.create',{name:'第三个线程',projectId:one.projectId}));
  const scopes=[one,two,three].map(scope=>({...scope,marker:'M31-'+randomBytes(5).toString('hex')}));
  await round(scopes,false);
  await run.stop(true);
  report.after=await run.start();
  await round(scopes,true);
  assert.deepEqual(report.mappings[0],report.mappings[1]);
  const {threadId,artifact,marker}=report.rounds[0][0];
  const url='teams/'+threadId+'/artifacts/'+artifact;
  assert.ok((await A.api(url)).includes(marker));
  await B.api(url,null,403);
  await B.api('search?threadId='+threadId+'&q='+marker,null,403);
  const grantee=(await B.api('projection')).userId;
  await A.command(cmd('access.grant',{threadId,grantee}));
  assert.ok((await B.api(url)).includes(marker));
  await A.command(cmd('access.revoke',{threadId,grantee}));
  await B.api(url,null,403);
  report.access={beforeGrant:403,readGrant:200,afterRevoke:403};
  await run.manage('disable',{id:expected.id});
  assert.equal((await A.api('providers')).length,0);
  assert.ok((await A.api(url)).includes(marker));
  report.verdict='PASS';
  proof(path,report);
  if (withReader) {
    const viewerProof={};
    const {context,page,ready,shot}=screen;
    viewerProof.browser=screen.report;
    try {
      await ready();
      const cookie=(await context.cookies(origin)).find(c=>c.name==='v2_'+new URL(origin).port&&c.httpOnly);
      const viewer=identity(cookie.name+'='+cookie.value);
      const pristine=await viewer.api('projection');
      assert.deepEqual(pristine.projects,[]);
      await viewer.api(url,null,403);
      await shot('reader-before');
      const user=pristine.userId;
      await A.command(cmd('access.grant',{threadId,grantee:user}));
      const view=await viewer.api(query(threadId));
      assert.equal(view.thread.role,'reader');
      assert.deepEqual(view.projects.flatMap(p=>p.threads.map(r=>r.id)),[threadId]);
      await viewer.command(cmd('message.send',{threadId,text:'只读时拒绝写入'}),403);
      const link=page.locator('[data-thread="'+threadId+'"]');
      await link.waitFor();
      await link.click();
      await page.locator('#messages .assistant button').first().waitFor();
      assert.equal(await page.locator('[data-thread]').count(),1);
      await shot('reader-granted');
      await page.locator('#messages .assistant button').first().click();
      const reader=page.frameLocator('dialog.v2-reader iframe').locator('body');
      await reader.waitFor();
      assert.ok((await reader.innerText()).includes(marker));
      await shot('reader-work');
      await A.command(cmd('access.revoke',{threadId,grantee:user}));
      await link.waitFor({state:'detached'});
      await page.locator('dialog.v2-reader').waitFor({state:'detached'});
      assert.equal(await page.locator('#messages').innerText(),'');
      await viewer.api(url,null,403);
      await viewer.api(query(threadId),null,403);
      await shot('reader-revoked');
      assert.deepEqual(screen.report.external,[]);
      assert.deepEqual(screen.report.errors,[]);
      assert.ok(screen.report.bad.every(([status,path])=>status===403&&path==='/api/projection'));
      Object.assign(viewerProof,{marker,threadId,before:403,grant:'reader',visible:1,write:403,revoked:403,workClosed:true,verdict:'PASS'});
    } finally { proof(join(run.out,'viewer.json'),viewerProof) }
  }
} finally {
  await run.stop();
  report.checkAfter=check('after');
  proof(path,report);
  await screen?.chrome.close();
}
