import { webPort as configuredPort } from '../src/port.mjs';
import assert from 'node:assert/strict';
import { existsSync,mkdtempSync,realpathSync,rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join,sep } from 'node:path';
import { followup } from './m33-followup.mjs';
import { checkExampleTable, renderedSample, visibleProse } from '../scripts/m33-evidence.mjs';
import { browserEnvironment } from './m32-browser-env.mjs';
import { base,instance,directory,identity,receipts,until,save,verifyHost,sha } from './m32-harness.mjs';

const mode=process.argv[3];
assert.ok(['control','debate','handoff','followup'].includes(mode));
const nonce=randomBytes(5).toString('hex');
const evidence=directory('console/'+instance);
const actor=identity('dev');
const temp=realpathSync('.tmp');
const sandbox=mkdtempSync(join(temp,'m33-controls-'));
Object.assign(process.env,{TEMP:sandbox,TMP:sandbox,TMPDIR:sandbox});
const report={status:'RUNNING',started:Date.now(),instance,mode,nonce,screens:[],errors:[],events:[]};
const persist=()=>save(join(evidence,mode+'.json'),report);
let browser,page;
const q=selector=>page.locator(selector);
const user=id=>q('#messages [data-message="'+id+'"]');
const pending=id=>q('#live-actions [data-queue-id="'+id+'"]');
const action=(row,type)=>row.locator('[data-action="'+type+'"]');
const turn=id=>q('#messages .assistant[data-turn="'+id+'"]');
const state=actor.snapshot;
const proof=(id,kind)=>receipts().filter(e=>e.turnId===id&&e.kind===kind);
async function observe(type,control){
  const [res]=await Promise.all([page.waitForResponse(r=>r.url()===base+'/api/commands'&&r.request().method()==='POST'&&
    r.request().postDataJSON().type===type),control.click()]);
  const {requestId,threadId,revision}=res.request().postDataJSON();
  const out=await res.json();
  report.events.push({type,requestId,threadId,revision,result:res.status(),at:Date.now()});
  assert.equal(res.status(),200,out.error||type);
  return out;
}
async function shot(label){
  const name=label+'.png';
  const rect=await page.evaluate(()=>({width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth-innerWidth}));
  await page.screenshot({path:join(evidence,name),animations:'disabled'});
  report.screens.push({name,...rect});
  persist();
  assert.ok(rect.overflow<=2);
}
async function send(text){
  await q('#text').fill(text);
  const sent=await observe('message.send',q('#send'));
  await page.waitForFunction(()=>document.querySelector('#text').value==='');
  return sent;
}
async function queue(){
  report.controlStart=Date.now();
  const long=await send('@青竹 请直接从第一段开始写一篇约一千五百字的科普文章，分十二段介绍各地的树木，不使用工具。');
  assert.deepEqual(long.targets,['claude-code']);
  await q('#stop').waitFor();
  await q('#live-actions [data-turn="'+long.turnId+'"][data-status=running]').waitFor();
  const edit=await send('@青竹 等待修订 '+nonce);
  await pending(edit.messageId).waitFor();
  await q('#urgent').check();
  const withdraw=await send('@青竹 此消息应撤回 '+nonce);
  await pending(withdraw.messageId).waitFor();
  const list=async()=>q('#live-actions [data-queue-id]').evaluateAll(items=>items.map(x=>x.dataset.queueId));
  assert.deepEqual(await list(),[withdraw.messageId,edit.messageId]);
  assert.equal(await user(edit.messageId).count(),0);
  assert.equal(await user(withdraw.messageId).count(),0);
  await shot('01-urgent');
  await observe('queue.reorder',pending(edit.messageId).locator('[data-move=up]'));
  await page.waitForFunction(id=>document.querySelector('[data-queue-id]')?.dataset.queueId===id,edit.messageId);
  assert.deepEqual(await list(),[edit.messageId,withdraw.messageId]);
  await action(pending(edit.messageId),'queue.edit').click();
  const amended='@青竹 不用工具，请只原样回复本条标记 '+nonce+'，不再继续原任务。';
  await q('#action-dialog [name=text]').fill(amended);
  await shot('02-edit');
  await observe('queue.edit',action(q('#action-dialog'),'queue.edit'));
  await q('#action-dialog').waitFor({state:'hidden'});
  await pending(edit.messageId).getByText(amended,{exact:true}).waitFor();
  await observe('queue.withdraw',action(pending(withdraw.messageId),'queue.withdraw'));
  await pending(withdraw.messageId).waitFor({state:'detached'});
  const stream=await until(async()=>{
    const s=await state();
    const r=s.messages.find(m=>m.turnId===long.turnId&&m.role==='assistant');
    if(r?.status!=='running')throw Error('Long request ended while queued operations were in flight');
    return r?.text.length>8?r:null;
  },'actual partial response',180);
  const painted=await page.waitForFunction(visibleProse,{id:stream.id,live:true});
  const prefix=await painted.jsonValue();
  report.visibleAfterMs=Date.now()-report.controlStart;
  report.first={id:stream.id,chars:stream.text.length,sha256:sha(stream.text),painted:prefix.length,paintedSHA256:sha(prefix)};
  const progress=q('#live-actions [data-progress-id="'+stream.id+'"] .job-description');
  report.runningLabel=await progress.evaluate(node=>({ label:node.innerText, title:node.title,
    onlyStatus:!!node.querySelector('b')&&node.innerText===node.querySelector('b').innerText&&node.title===node.innerText }));
  assert.ok(report.runningLabel.onlyStatus);
  await shot('03-in-flight');
  const before=await state();
  assert.equal(before.queue.items.length,1);
  assert.equal(before.queue.items[0].text,amended);
  const at=Date.now();
  await observe('queue.steer',action(pending(edit.messageId),'queue.steer'));
  await pending(edit.messageId).waitFor({state:'detached'});
  await user(edit.messageId).waitFor();
  const result=await until(async()=>{
    const s=await state();
    return !s.canStop&&s.messages.some(m=>m.sourceId===edit.messageId)?s:null;
  },'steered result',180);
  const old=result.messages.find(m=>m.id===stream.id);
  const actual=result.messages.filter(m=>m.sourceId===edit.messageId);
  const first=proof(long.turnId,'native.prompt-sent')[0];
  const killed=proof(long.turnId,'native.terminate').find(e=>e.pid===first?.pid);
  const gone=proof(long.turnId,'native.exit').find(e=>e.pid===first?.pid);
  const next=proof(edit.turnId,'native.prompt-sent')[0];
  report.steer={from:long,to:edit,withdraw,original:first?.pid,child:next?.pid,at,terminate:killed?.at,ended:gone?.at,
    old:old.status,partial:old.text.length,editId:edit.messageId,newStatus:actual[0]?.status,
    echo:actual[0]?.text.includes(nonce),distinct:actual[0]?.turnId!==old.turnId};
  persist();
  assert.equal(old.status,'canceled');
  assert.ok(old.text.startsWith(stream.text));
  const retained=async()=>{
    await q('#messages .assistant[data-status="canceled"][data-message="'+stream.id+'"]').waitFor({state:'visible'});
    return renderedSample(prefix,await page.evaluate(visibleProse,{id:stream.id,live:false}));
  };
  report.steer.rawPrefixSHA256=sha(old.text.slice(0,stream.text.length));
  report.steer.rendered=await retained();
  assert.ok(first&&next&&next.pid!==first.pid&&killed?.at>=at&&gone?.at>=killed.at);
  assert.equal(actual.length,1);
  assert.ok(actual[0].status==='completed'&&actual[0].text.includes(nonce));
  assert.equal(result.messages.find(m=>m.id===edit.messageId).text,amended);
  assert.equal(result.queue.items.length,0);
  assert.equal(proof(withdraw.turnId,'native.spawn').length,0);
  assert.equal(proof(long.turnId,'session.bound').length,0);
  assert.equal(proof(edit.turnId,'session.bound').length,1);
  assert.ok(!result.messages.some(m=>m.turnId===withdraw.turnId));
  await turn(edit.turnId).getByText(nonce,{exact:false}).first().waitFor();
  // A withdrawn entry still has a turn in the ledger. It cannot label the new reply.
  const readStatus=async()=>{
    const el=q('#progress');
    await q('#progress[data-turn="'+edit.turnId+'"][data-status=completed]').waitFor();
    const footer=await el.evaluate(node=>({turnId:node.dataset.turn,status:node.dataset.status,text:node.innerText}));
    assert.deepEqual(footer,{turnId:edit.turnId,status:'completed',text:'青竹 · 已完成'});
    return footer;
  };
  report.turns=result.turns.map(({id,status})=>[id,status]);
  assert.deepEqual(report.turns,[[long.turnId,'canceled'],[edit.turnId,'completed'],[withdraw.turnId,'canceled']]);
  report.beforeRefresh=await readStatus();
  const costCell=turn(edit.turnId).locator('[data-measure="cost"]');
  const cost=actual[0].usage?.cost??null;
  report.charge={cost,visible:await costCell.textContent(),exact:await costCell.getAttribute('title')};
  assert.equal(report.charge.visible,cost==null?'未上报':Number(cost.toPrecision(12))+' USD');
  assert.equal(report.charge.exact,cost==null?null:cost+' USD');
  await shot('04-steered');
  await page.reload({waitUntil:'domcontentloaded'});
  await user(edit.messageId).waitFor();
  assert.equal(await user(edit.messageId).count(),1);
  assert.equal(await user(withdraw.messageId).count(),0);
  assert.equal(await list().then(r=>r.length),0);
  assert.equal(await turn(long.turnId).getAttribute('data-status'),'canceled');
  const reloaded=await state();
  assert.deepEqual(reloaded.messages,result.messages);
  report.renderedAfterRefresh=await retained();
  assert.deepEqual(report.renderedAfterRefresh,report.steer.rendered);
  report.reloadedTurns=reloaded.turns.map(({id,status})=>[id,status]);
  assert.deepEqual(report.reloadedTurns,report.turns);
  report.refreshed=await readStatus();
  assert.deepEqual(report.refreshed,report.beforeRefresh);
  await shot('05-reload');
  await q('#private-to').selectOption('kimi');
  const privateTurn=await send('请逐字复述这个私密编号 '+nonce+'，不使用工具。');
  assert.deepEqual(privateTurn.targets,['kimi']);
  const reply=await until(async()=>{
    const m=(await state()).messages.find(r=>r.sourceId===privateTurn.messageId);
    return m && m.status!=='running'?m:null;
  },'private reply',100);
  assert.equal(reply.privateTo,'kimi');
  assert.ok(reply.status==='completed'&&reply.text.includes(nonce));
  await turn(privateTurn.turnId).getByText(nonce,{exact:false}).first().waitFor();
  for(const row of [user(privateTurn.messageId),turn(privateTurn.turnId)]){
    assert.match(await row.locator('.message-meta').innerText(),/私密.*白露/);
  }
  report.private={user:privateTurn.messageId,recipient:reply.privateTo,reply:reply.id,echo:true};
  await shot('06-private');
}

async function workflow(){
  await q('#tasks-open').click();
  await q('#task-board [data-start="workflow.start"]').click();
  const roles={designerId:'codex',implementerId:'claude-code',reviewerId:'kimi',testerId:'agy'};
  const panel=q('#assignment-dialog');
  for(const [field,member] of Object.entries(roles))await panel.locator('[name='+field+']').selectOption(member);
  await panel.locator('[name=text]').fill('编号 '+nonce+'。货架有十个位置。设计和实现一个 JavaScript 纯函数 isFull(n)，判断非负整数件数是否已达到十件。实现者贴代码，评审和测试各自手算 9、10、11 的结果并记录依据。各自的证据正文中请列一个 JSON 二维数组，依次列出三行 [件数,实际布尔结果]，用小写 true 或 false。每人正文不超过 160 字，不使用工具。');
  await shot('01-assign');
  const work=await observe('workflow.start',action(panel,'workflow.start'));
  report.start=work;
  const card=q('#task-board [data-task="'+work.taskId+'"]');
  await card.waitFor();
  const {task,rows}=await until(async()=>{
    const s=await state();
    const t=s.council.tasks.find(t=>t.id===work.taskId);
    return t.status==='running'?null:{task:t,rows:s.messages.filter(m=>m.role==='assistant'&&m.turnId===work.turnId)};
  },'workflow',300);
  const steps=task.history.filter(h=>h.type==='response');
  report.outcomes=steps.map(({stage,action,ownerId,responseId,text,status})=>({stage,action,ownerId,responseId,text,status}));
  report.settled=task.status;
  persist();
  if(task.status==='completed')await card.locator('strong').filter({hasText:/已完成/}).first().waitFor();
  await card.locator('details summary').click();
  const review=card.locator('details p').filter({hasText:/回复 · 评审 ·/});
  const verification=card.locator('details p').filter({hasText:/回复 · 测试 ·/});
  await shot('02-history');
  assert.equal(task.status,'completed');
  assert.deepEqual(steps.map(s=>s.ownerId),Object.values(roles));
  assert.deepEqual(steps.map(s=>s.stage),['design','implement','review','test']);
  assert.deepEqual(steps.map(s=>s.action),['handoff','handoff','pass','pass']);
  assert.equal(rows.length,4);
  assert.match(rows[1].text,/=>|function\s*\w*\s*\(/);
  for(const item of [review,verification]){
    const line=await item.first().innerText();
    assert.ok(line.split(' · ').includes('通过'));
  }
  await verification.first().scrollIntoViewIfNeeded();
  await shot('03-decisions');
  await page.keyboard.press('Escape');
  const bound=proof(work.turnId,'session.bound');
  report.providers=bound.map(e=>e.provider);
  async function visibleDecision(step){
    const row=user(step.responseId);
    const title=row.locator('strong').first();
    assert.equal(await title.locator('span').first().innerText(),'通过');
    assert.match(await title.innerText(),step.stage==='review'?/评审/:/测试/);
    const body=(await row.locator(':scope > :is(p,pre,ol,ul,blockquote,h3,h4,h5,h6)').allInnerTexts()).join('\n');
    assert.doesNotMatch(body,/<council>/);
    const parsed=checkExampleTable(body,'capacity');
    assert.deepEqual(parsed,checkExampleTable(step.text,'capacity'));
    return {responseId:step.responseId,bodySha256:sha(body),parsed};
  }
  report.visible=[];
  assert.deepEqual(report.providers,Object.values(roles));
  for(const [i,step] of steps.entries()){
    const row=rows[i];
    assert.equal(step.responseId,row.id);
    assert.equal(row.status,'completed');
    assert.equal(row.sourceId,i?rows[i-1].id:work.messageId);
    assert.equal(bound[i].deliveryId,row.id);
    if(i>=2)report.visible.push(await visibleDecision(step));
  }
  async function checkSummaries() {
    const nav=q('#projects [data-thread="'+report.threadId+'"]');
    const preview=await nav.getAttribute('title');
    assert.doesNotMatch(preview,/<council>/);
    const expected=rows[3].text.split('<council>')[0].trimEnd()||steps[3].text;
    assert.ok(preview.endsWith(expected.slice(0,120)));
    await q('#tasks-open').click();
    await q('#task-view').selectOption('progress');
    const progress=[];
    for(const step of steps.slice(2)){
      const line=q('#task-board [data-record-id="'+step.responseId+'"] .job-description span');
      const text=await line.innerText();
      assert.doesNotMatch(text,/<council>/);
      progress.push(checkExampleTable(text,'capacity'));
    }
    await page.keyboard.press('Escape');
    return {preview,progress};
  }
  report.summaries=await checkSummaries();
  await shot('04-visible');
  await page.reload({waitUntil:'domcontentloaded'});
  await user(steps[3].responseId).waitFor();
  const after=await state();
  assert.deepEqual(after.council.tasks.find(r=>r.id===task.id),task);
  assert.equal(proof(work.turnId,'session.bound').length,4);
  report.refreshed=await Promise.all(steps.slice(2).map(visibleDecision));
  assert.deepEqual(report.refreshed,report.visible);
  assert.deepEqual(await checkSummaries(),report.summaries);
  report.sameAfterReload=true;
  await shot('05-refresh');
}

async function debate(){
  await q('#discuss').click();
  await q('#discussion-dialog [name=leaderId]').selectOption('codex');
  for(const member of ['kimi','claude-code'])await q('#discussion-dialog input[value="'+member+'"]').check();
  await q('#discussion-dialog [name=text]').fill('编号 '+nonce+'，为城市图书馆选择延长开放时间还是开数字借阅服务。南星主持，邀请白露和青竹分别给出方案与风险，白露向青竹追问预算，收到实际答复再回应，南星总结并保留编号。每次最多写 100 字，不用工具。');
  await shot('01-discussion');
  // Observe the real message pane while independent clients are streaming.
  // Store counts only. A collapsed source inspector is not a chat message.
  const watched=await q('#messages').evaluateHandle(node=>{
    let samples=0, leaks=0;
    const inspect=()=>{
      samples++;
      if (/<\/?council>/i.test(node.innerText)) leaks++;
    };
    const observer=new MutationObserver(inspect);
    observer.observe(node,{childList:true,subtree:true,characterData:true});
    return ()=>{inspect();observer.disconnect();return {samples,leaks};};
  });
  const work=await observe('discussion.start',action(q('#discussion-dialog'),'discussion.start'));
  report.start=work;
  await q('#stop').waitFor();
  let witnessed=false;
  const result=await until(async()=>{
    const s=await state();
    const task=s.council.tasks.find(t=>t.id===work.taskId);
    if(!witnessed&&task.branches.length===2){
      await shot('02-branches');
      witnessed=true;
    }
    return task.status==='running'?null:{task,s};
  },'discussion',270);
  const {s,task}=result;
  const replies=s.messages.filter(m=>m.role==='assistant');
  report.history=task.history.map(({type,stage,ownerId,sourceId,targets,responseId,action,status})=>
    ({type,stage,ownerId,sourceId,targets,responseId,action,status}));
  report.replies=replies.map(({id,memberId,sourceId,text})=>({id,memberId,sourceId,sha256:sha(text),chars:text.length}));
  persist();
  await q('#stop').waitFor({state:'hidden'});
  await shot('03-summary');
  assert.equal(task.status,'completed');
  assert.equal(task.stage,'summary');
  assert.equal(task.ownerId,'codex');
  assert.equal(task.branches.length,2);
  assert.ok(task.branches.every(x=>x.status==='completed'));
  assert.ok(replies.at(-1).text.includes(nonce));
  assert.equal(replies.at(-1).memberId,'codex');
  assert.equal(new Set(replies.map(m=>m.memberId)).size,3);
  assert.equal(s.turns[0].targets.length,3);
  assert.equal(s.turns[0].status,'completed');
  assert.equal(proof(work.turnId,'session.bound').length,replies.length);
  assert.equal(await turn(work.turnId).count(),replies.length);
  report.rendered=await watched.evaluate(finish=>finish());
  await watched.dispose();
  persist();
  assert.ok(report.rendered.samples>1);
  assert.equal(report.rendered.leaks,0);
  assert.doesNotMatch(await q('#messages').innerText(),/<council>/);
  assert.match(await q('#messages').innerText(),/汇总/);
  assert.ok(report.history.some(h=>h.type==='response'&&h.action==='question'));
  await q('#tasks-open').click();
  const card=q('#task-board [data-task="'+task.id+'"]');
  await card.locator('details summary').click();
  assert.match(await card.innerText(),/已完成/);
  assert.match(await card.innerText(),/汇总/);
  const taskText=await card.innerText();
  assert.doesNotMatch(taskText,/<\/?council>/i);
  report.rendered.card=sha(taskText);
  const labels=card.locator('details .dispatch-targets');
  report.dispatches=await labels.evaluateAll(nodes=>nodes.map(n=>({
    sourceId:n.dataset.sourceId,label:n.innerText,visible:!!n.getClientRects().length,
  })));
  report.names=Object.fromEntries(s.members.map(m=>[m.id,m.name]));
  assert.deepEqual(report.dispatches,task.history.filter(e=>e.type==='dispatch').map(e=>({
    sourceId:e.sourceId,label:'→ '+e.targets.map(id=>report.names[id]).join('、'),visible:true,
  })));
  await shot('04-custody');
  await page.keyboard.press('Escape');
  await page.reload({waitUntil:'domcontentloaded'});
  await user(work.messageId).waitFor();
  const final=await state();
  assert.deepEqual(final.council.tasks,s.council.tasks);
  assert.deepEqual(final.messages,s.messages);
  assert.equal(await turn(work.turnId).count(),replies.length);
  const refreshed=await q('#messages').innerText();
  assert.doesNotMatch(refreshed,/<\/?council>/i);
  report.rendered.reloaded=sha(refreshed);
  await shot('05-reconnect');
  await q('#history-open').click();
  const records=q('#history-dialog .history-record .record-body');
  await records.first().waitFor();
  const history=await records.allInnerTexts();
  assert.equal(history.length,s.messages.filter(m=>m.status!=='running').length);
  assert.doesNotMatch(history.join('\n'),/<\/?council>/i);
  report.rendered.history=history.map(sha);
  await shot('06-history');
}
try {
  const {chromium}=await import('playwright-core');
  browser=await chromium.launch({executablePath:process.env.SPIKE_CHROME||join(process.env.ProgramFiles,'Google/Chrome/Application/chrome.exe'),
    headless:true,downloadsPath:sandbox,env:browserEnvironment(sandbox),args:['--enable-automation','--disable-background-networking',
      '--disable-component-update','--disable-breakpad','--disable-crash-reporter','--disable-sync','--no-first-run','--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--disk-cache-dir='+join(sandbox,'cache')]});
  const cdp=await browser.newBrowserCDPSession();
  report.browserPid=(await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(p=>p.type==='browser').id;
  const dir=(await cdp.send('Browser.getBrowserCommandLine')).arguments.find(v=>v.startsWith('--user-data-dir=')).slice(16);
  assert.ok(realpathSync(dir).startsWith(sandbox+sep));
  const context=await browser.newContext({viewport:{width:1100,height:740},locale:'zh-CN',serviceWorkers:'block'});
  await context.route('**/*',route=>route.request().url().startsWith(base+'/')?route.continue():route.abort());
  page=await context.newPage();
  page.setDefaultTimeout(22000);
  page.on('pageerror',e=>report.errors.push(e.message.slice(0,120)));
  await page.goto(base,{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.querySelectorAll('#providers .client input[type=checkbox]:checked:enabled').length===6,null,{timeout:95000});
  const owner=(await context.cookies()).find(c=>c.name==='v2_'+configuredPort());
  assert.ok(owner?.httpOnly);
  actor.state.cookie=owner.name+'='+owner.value;
  report.pid=await verifyHost(actor);
  const names={codex:'南星',kimi:'白露','claude-code':'青竹'};
  if(mode==='handoff')names.agy='夏至';
  if(mode==='followup') { delete names.kimi; names.dsh='深海'; }
  for(const id of ['agy','dsh','opencode','kimi'].filter(id=>!(id in names)))await q('#providers [data-id="'+id+'"] input[type=checkbox]').uncheck();
  for(const [id,name] of Object.entries(names))await q('#providers [data-id="'+id+'"] input[name=name]').fill(name);
  await q('#name').fill('讨论组 '+nonce);
  const ids=await observe('project.create',q('#create'));
  Object.assign(actor.state,ids);actor.persist();
  report.threadId=ids.threadId;
  assert.equal((await state()).members.length,Object.keys(names).length);
  await q('#text').waitFor();
  await shot('00-team');
  if(mode==='control')await queue();
  else if(mode==='handoff')await workflow();
  else if(mode==='followup')await followup({page,report,q,observe,action,shot,send,state,user,persist});
  else await debate();
  assert.deepEqual(report.errors,[]);
  report.status='PASS';
}catch(e){
  report.status='FAIL';
  report.error=e.message.slice(0,300);
  report.at=e.stack?.split('\n').find(s=>s.includes('m33-console.mjs:'))?.split('m33-console.mjs:')[1];
  if(page&&browser?.isConnected())await shot('error').catch(()=>{});
  process.exitCode=1;
}finally{
  await browser?.close();
  assert.equal(realpathSync(sandbox),sandbox);
  assert.ok(sandbox.startsWith(temp+sep+'m33-controls-'));
  rmSync(sandbox,{recursive:true,maxRetries:6});
  report.cleaned=!existsSync(sandbox);
  report.finished=Date.now();
  persist();
  console.log(mode,report.status,report.error??'',report.at??'');
}
