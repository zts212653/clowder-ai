import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { createKernel } from '../src/kernel/index.mjs';
import { publicText } from '../src/kernel/stream.mjs';

const clients = ['alpha','beta','gamma'].map(id => ({id,name:id,provider:'fixture'}));
const transient = () => Object.assign(Error('尚未交接'), { delivery:'not_sent', retryable:true });
function setup(t, act) {
  let now = Date.now();
  const calls = [];
  const dbPath = join(mkdtempSync(join(process.env.TEMP,'dispatch-')), 'ledger.sqlite');
  const open = () => createKernel({dbPath,now:()=>now,invoke:async a=>{
    calls.push(a);
    return act(a);
  }});
  let kernel = open();
  t.after(()=>kernel.close());
  const {id} = kernel.createTeam('owner',{name:'交付',members:clients});
  const command = (type,data={})=>kernel.command('owner',{type,requestId:randomUUID(),threadId:id,...data});
  return {calls,command,id,get k(){return kernel;},read:()=>kernel.snapshot('owner',id),
    send:(text,targets=['alpha'],extra={})=>command('message.send',{text,targets,...extra}),
    restart:()=>{kernel.close();kernel=open();},
    advance:async ms=>{now+=ms;kernel.tick();await setImmediate();}};
}

test('J4-01 only a transient failure explicitly known to precede handoff is replayable',async t=>{
  const called = new Map();
  const f = setup(t, a=>{
    called.set(a.text,(called.get(a.text)??0)+1);
    if(a.text==='broken') throw Error('永久错误');
    if(a.text==='ambiguous') throw Object.assign(Error('回执丢失'),{delivery:'unknown',retryable:true});
    if(a.text==='partial'){ a.onDelta('真实片段');throw transient(); }
    if(a.text==='retry' && called.get(a.text)===1) throw transient();
    return {text:'ok'};
  });
  const at=Date.now();
  f.send('broken');f.send('ambiguous');f.send('partial');f.send('retry');
  await setImmediate();
  assert.deepEqual(f.read().turns.map(r=>r.status),['failed','failed','failed','backoff']);
  assert.ok(Date.now()-at<5000);
  const waiting=f.read();
  assert.equal(waiting.canStop,true);
  assert.equal(waiting.progress.filter(x=>x.status==='running').length,0);
  assert.equal(waiting.progress.find(x=>x.status==='backoff').attempts.length,1);
  await f.advance(9900);
  assert.equal(called.get('retry'),1);
  f.restart();await setImmediate();
  assert.equal(called.get('retry'),1);
  for(const ms of [101,20000,40000,80000]) await f.advance(ms);
  assert.deepEqual(Object.fromEntries(called),{broken:1,ambiguous:1,partial:1,retry:2});
  const rows=f.read();
  assert.deepEqual(rows.turns.map(r=>r.status),['failed','failed','failed','completed']);
  assert.equal(rows.messages.filter(r=>r.text==='真实片段').length,1);
  assert.equal(rows.messages.filter(r=>r.text==='ok').length,1);
  assert.deepEqual(rows.progress.find(x=>x.status==='completed').attempts.map(x=>x.status),['not_sent','completed']);
  assert.equal(rows.canStop,false);
});

test('J4-02/03 backoff stop, a separate queued twin, revocation and restart do not replay canceled work',async t=>{
  let block=true;
  const f=setup(t,()=>{if(block)throw transient();return {text:'ok'};});
  const hold=f.send('same');
  await setImmediate();
  const other=f.send('same');
  await setImmediate();
  const before=f.read();
  assert.equal(f.calls.length,1);
  assert.deepEqual(before.queue.items.map(i=>i.id),[other.messageId]);
  assert.deepEqual(before.messages.filter(m=>m.text==='same').map(m=>m.id),[hold.messageId]);
  assert.equal(before.canStop,true);
  assert.ok(before.progress.some(p=>p.turnId===hold.turnId&&p.status==='backoff'&&p.canStop));
  f.command('queue.withdraw',{messageId:other.messageId,revision:before.queue.revision});
  block=false;
  f.command('turn.stop');
  f.restart();await f.advance(45000);
  assert.equal(f.calls.length,1);
  assert.equal(f.read().canStop,false);
  assert.deepEqual(f.read().turns.map(r=>r.status),['canceled','canceled']);
  assert.throws(()=>f.command('turn.retry',{turnId:hold.turnId,memberId:'alpha'}),{status:409});
});

test('C20 user rank beats urgent and FIFO, revision locks edits, sibling in another thread runs',async t=>{
  const gate=Promise.withResolvers();
  const f=setup(t,a=>a.text==='hold'?gate.promise:{text:'done'});
  f.send('hold');
  const a=f.send('old');const b=f.send('urgent',['alpha'],{priority:'urgent'});
  const c=f.send('new');
  const order=[c.messageId,a.messageId,b.messageId];
  const q=f.read().queue;
  assert.deepEqual(q.items.map(r=>r.text),['urgent','old','new']);
  f.command('queue.edit',{messageId:c.messageId,text:'edited',revision:q.revision});
  assert.throws(()=>f.command('queue.withdraw',{messageId:b.messageId,revision:q.revision}),{status:409});
  assert.throws(()=>f.command('queue.edit',{messageId:c.messageId,text:'@beta surprise',revision:f.read().queue.revision}),{status:409});
  f.command('queue.reorder',{order,revision:f.read().queue.revision});
  const outside=f.command('thread.create',{projectId:f.read().projectId,name:'副本',threadId:undefined});
  f.send('outside',['alpha'],{threadId:outside.threadId});
  await setImmediate();
  assert.deepEqual(f.calls.map(c=>c.text),['hold','outside']);
  gate.resolve({text:'end'});await setImmediate();
  assert.deepEqual(f.calls.map(c=>c.text),['hold','outside','edited','old','urgent']);
  assert.equal(f.read().queue.items.length,0);
  assert.throws(()=>f.command('queue.steer',{messageId:c.messageId,revision:f.read().queue.revision}),{status:409});
});

test('C21 same invocation append has one delivery, queued steer replaces generation and late work stays dead',async t=>{
  const old=Promise.withResolvers();
  const deliveries=[];
  const f=setup(t,a=>{
    if(a.text==='start'){
      a.onDelta('first');
      a.onInput(async d=>{deliveries.push(d);return {status:'accepted'};});
      return old.promise;
    }
    return {text:'ack '+a.text};
  });
  const active=f.send('start');
  const queued=f.send('pending');
  const front=f.send('steer');
  const addition={requestId:'one',turnId:active.turnId,memberId:'alpha',text:'extra'};
  f.command('turn.append',addition);
  f.command('turn.append',addition);
  await setImmediate();
  assert.equal(deliveries.length,1);
  assert.equal(f.calls.length,1);
  assert.equal(f.read().progress.find(p=>p.turnId===active.turnId).appends[0].status,'accepted');
  f.command('queue.steer',{messageId:front.messageId,revision:f.read().queue.revision});
  assert.equal(f.calls[0].signal.aborted,true);
  old.resolve({text:'late',sessionId:'unacceptable'});
  f.calls[0].onDelta('late');
  await setImmediate();
  assert.deepEqual(f.calls.map(c=>c.text),['start','steer','pending']);
  const state=f.read();
  assert.equal(state.messages.find(m=>m.turnId===active.turnId&&m.role==='assistant').text,'first');
  assert.equal(state.turns.find(t=>t.id===active.turnId).status,'canceled');
  assert.equal(state.turns.find(t=>t.id===queued.turnId).status,'completed');
  assert.doesNotMatch(JSON.stringify(state),/\blate\b|unacceptable/);
});

test('C21 targeted stop cancels one member while another completes, input remains scoped to the active generation',async t=>{
  const gate=Promise.withResolvers();
  const f=setup(t,a=>a.member.id==='alpha'?gate.promise:{text:'done'});
  const {turnId}=f.send('parallel',['alpha','beta']);
  assert.throws(()=>f.command('turn.append',{turnId,memberId:'alpha',text:'no'}),{status:409});
  f.command('turn.stop',{turnId,memberId:'alpha'});
  gate.resolve({text:'late'});await setImmediate();
  assert.deepEqual(f.read().turns[0].targets.map(m=>m.status),['canceled','completed']);
  assert.throws(()=>f.command('turn.steer',{turnId,memberId:'alpha',text:'no'}),{status:409});
});


test('C21 normal stop leaves unrelated approvals and held events alive while emergency ends both',async t=>{
  const f=setup(t,()=>new Promise(()=>{}));
  const start=text=>f.command('task.start',{ownerId:'beta',text});
  const a=start('proposal'), b=start('hold');
  const task=id=>f.read().council.tasks.find(row=>row.id===id);
  const ref=id=>({taskId:id,revision:task(id).revision});
  f.command('approval.request',{...ref(a.taskId),text:'Proceed?'});
  f.command('task.wait',{...ref(b.taskId),text:'Hold',dueAt:Date.now()+60000});
  f.send('start');
  f.command('turn.stop');
  assert.equal(task(a.taskId).status,'approval');
  assert.equal(task(b.taskId).status,'waiting');
  assert.equal(f.read().turns.at(-1).status,'canceled');
  f.send('星星罐子');
  assert.equal(task(a.taskId).status,'stopped');
  assert.equal(task(b.taskId).status,'stopped');
  assert.equal(f.read().council.approvals[0].status,'withdrawn');
  assert.equal(f.calls.length,1);
});
test('C21 C24 private queue carries the recipient and edit discards the superseded correction',async t=>{
  const block=Promise.withResolvers();
  const f=setup(t,a=>a.text==='blocking'?block.promise:{text:'done'});
  const hidden={privateTo:'alpha'};
  f.send('blocking',['alpha'],hidden);
  const job=f.send('四象限',['alpha'],hidden);
  const before=f.read();
  const item={messageId:job.messageId,revision:before.queue.revision};
  assert.equal(before.queue.items[0].privateTo,'alpha');
  assert.ok(before.progress.every(p=>p.privateTo==='alpha'));
  for(const text of ['星星罐子','@all hi','@beta hi']){
    assert.throws(()=>f.command('queue.edit',{...item,text}),e=>e.status===400||e.status===409);
  }
  f.command('queue.edit',{...item,text:'another instruction'});
  block.resolve({text:'done'});await setImmediate();
  assert.equal(f.calls.length,2);
  assert.equal(f.calls[1].text,'another instruction');
  assert.equal(f.calls[1].privateTo,'alpha');
  assert.equal(f.calls[1].context.correction,undefined);
});

test('C24 diagnostic paths with spaces do not retain names, nearby public text remains readable',()=>{
  const drive='Z'+':';
  for(const body of [drive+'\\Shared clients\\private name\\receipt.txt',drive+'/Test A/private file.json']){
    const safe=publicText('失败 '+body+'，请重试\n普通文本');
    assert.ok(!/private|clients|receipt/.test(safe));
    assert.ok(safe.includes('请重试')&&safe.includes('普通文本'));
  }
});

test('C21 a live input lane also rules out a retry before the first output',async t=>{
  const f=setup(t,a=>{a.onInput(()=>{});throw transient();});
  f.send('bound');
  await setImmediate();
  assert.equal(f.read().turns[0].status,'failed');
  await f.advance(30000);
  assert.equal(f.calls.length,1);
});

test('C21 an unanswered extra input becomes unknown when its run ends',async t=>{
  const extra=Promise.withResolvers();
  const run=Promise.withResolvers();
  const f=setup(t,a=>{a.onInput(()=>extra.promise);return run.promise;});
  const {turnId}=f.send('open');
  f.command('turn.append',{turnId,memberId:'alpha',text:'unconfirmed'});
  await setImmediate();
  run.resolve({text:'finished'});
  await setImmediate();
  const read=()=>f.read().progress[0].appends[0].status;
  assert.equal(read(),'unknown');
  extra.resolve({status:'accepted'});
  await setImmediate();
  assert.equal(read(),'unknown');
});

test('C24 private intent on a public edit or steering command is rejected before any state change',t=>{
  const f=setup(t,a=>{a.onInput(()=>{});return new Promise(()=>{});});
  const {turnId}=f.send('original');
  const {messageId}=f.send('waiting');
  const before=f.read();
  for (const type of ['turn.append','queue.edit','turn.steer']) {
    assert.throws(()=>f.command(type,{messageId,turnId,memberId:'alpha',revision:before.queue.revision,
      privateTo:'alpha',text:'secret'}),{status:400});
  }
  assert.equal(f.calls[0].signal.aborted,false);
  assert.deepEqual(f.read(),before);
});

test('C20 a historical edit invalidates the original retry including a second generation',async t=>{
  const f=setup(t,()=>{throw Error('permanent');});
  const first=f.send('issued');
  await setImmediate();
  const retry=turnId=>f.command('turn.retry',{turnId,memberId:'alpha'});
  const second=retry(first.turnId);
  await setImmediate();
  assert.ok(f.read().progress.find(x=>x.turnId===second.turnId).canRetry);
  f.command('message.edit',{messageId:first.messageId,text:'new instruction'});
  assert.throws(()=>retry(second.turnId),{status:409});
  assert.equal(f.read().progress.find(x=>x.turnId===second.turnId).canRetry,false);
  assert.equal(f.calls.length,2);
});

for(const operation of ['task.stop','task.takeover','queue.steer']){
  test('C24 C27 public readers see cancellation through '+operation+' without private events',t=>{
    const f=setup(t,()=>new Promise(()=>{}));
    f.command('access.grant',{grantee:'reader'});
    const steer=operation==='queue.steer';
    const run=steer?f.send('shared'):f.command('discussion.start',{leaderId:'alpha',targets:['beta','gamma'],text:'topic'});
    const reader=()=>f.k.projection('reader',f.id);
    const current=reader();
    assert.equal(current.thread.turns[0].status,'running');
    if(steer) {
      const next=f.send('private-content',['alpha'],{privateTo:'alpha'});
      f.command('queue.steer',{messageId:next.messageId,revision:f.read().queue.revision});
    } else {
      f.command(operation,{taskId:run.taskId,revision:f.read().council.tasks[0].revision});
    }
    assert.equal(reader().thread.turns[0].status,'canceled');
    assert.deepEqual(f.k.eventsSince('reader',current.cursor).map(e=>e.type),['turn.stopped']);
    if(steer){
      const nextCursor=reader().cursor;
      f.command('turn.stop',{turnId:f.calls[1].turnId});
      assert.deepEqual(f.k.eventsSince('reader',nextCursor),[]);
      assert.doesNotMatch(JSON.stringify(reader()),/private-content|新引导/);
    }
  });
}
