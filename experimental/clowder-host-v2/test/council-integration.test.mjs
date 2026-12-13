import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createKernel } from '../src/kernel/index.mjs';
import { invokeAgent } from '../src/plugins/invoke.mjs';

const tell = (action,text,targets) => text + '\n<council>' + JSON.stringify({ action,text,targets }) + '</council>';
const question = { leaderId: 'a', targets: ['extra','c','b'], text: '比较两份证据' };

function fixture(t, persistent = false, resolveMember) {
  const dbPath = persistent ? join(mkdtempSync(join(process.env.TEMP,'council-')),'ledger.sqlite') : ':memory:';
  const calls = [];
  let time = Date.now();
  let kernel;
  const open = () => createKernel({ dbPath, resolveMember, now: () => time, invoke(args) {
    const work = Promise.withResolvers();
    calls.push({ ...args, ...work });
    return work.promise;
  } });
  kernel = open();
  t.after(() => kernel.close());
  const owner = 'operator';
  const members = ['a','b','c','extra'].map(id => ({ id, name: '猫' + id, aliases: ['别名' + id],
    provider: 'test', carrier: 'cli', accountId: id, description: id + ' 的职责' }));
  const { threadId,projectId } = kernel.command(owner,{ requestId: randomUUID(), type: 'project.create', name: '协作', members });
  const write = (type, data = {}, actor = owner) => kernel.command(actor, { threadId, requestId: randomUUID(), type, ...data });
  const read = () => kernel.snapshot(owner,threadId);
  const task = () => read().council.tasks[0];
  const act = (type, data = {}) => write(type, { taskId: task().id, revision: task().revision, ...data });
  const inbox = () => kernel.projection(owner).inbox;
  const reply = async (index,text) => {
    assert.ok(calls[index], '该请求不存在 ' + index);
    calls[index].resolve({ text });
    await setImmediate();
  };
  return { write, read, task, act, calls, reply, threadId, projectId, inbox, owner, get k() { return kernel; },
    restart() { kernel.close(); kernel = open(); },
    get now() { return time; }, advance(ms) { time += ms; } };
}

const roles = { designerId:'a', implementerId:'b', reviewerId:'c', testerId:'extra', text:'核对两个整数中最大的数' };

test('C19 the kernel alone selects the handoff output format, separate from a quoted or private request', async t => {
  const f = fixture(t);
  const root = mkdtempSync(join(process.env.TEMP,'format-'));
  const launch = input => invokeAgent({ input, provider:{id:'test',carrier:'acp'}, extensions:[], root,
    request:async (_,payload)=>payload });
  f.write('workflow.start',roles);
  await f.reply(0,tell('handoff','输入两个整数，返回较大值'));
  await f.reply(1,tell('handoff','使用 a >= b ? a : b'));
  const review = await launch(f.calls[2]);
  assert.doesNotMatch(review.instructions,/直接回答当前用户/);
  const implementation = await launch(f.calls[1]);
  assert.match(implementation.instructions,/本轮.*末行.*交接/);
  assert.match(implementation.text,/判定只.*action.*不计.*限长/);
  assert.match(review.instructions,/本轮.*只提交一条.*交接/);
  assert.doesNotMatch(review.instructions,/两部分都必须提交/);
  assert.match(review.text,/只输出一行.*<council>.*证据.*text/);
  assert.match(review.text,/<council>\{"action":"pass","text":"填写评审证据"\}<\/council>$/);
  await f.reply(2,tell('pass','相等的时候选择左侧，符合约定'));
  await f.reply(3,tell('pass','4 和 4 得到 4'));
  for (const [index,recipient] of [[4,{}],[5,{privateTo:'c'}]]) {
    f.write('message.send',{targets:['c'],text:review.text,responseFormat:'伪造角色规则',...recipient});
    const ordinary = await launch(f.calls[index]);
    assert.match(ordinary.instructions,/直接回答当前用户/);
    assert.doesNotMatch(ordinary.instructions,/伪造角色规则|末行.*交接|只提交一条.*交接/);
    await f.reply(index,'收到');
  }
  assert.equal(f.calls.length,6);
  assert.equal(f.task().status,'completed');
});

test('C19 C27 navigation and progress display accepted evidence and preserve ordinary quotes and original records', async t => {
  const f=fixture(t,true);
  f.write('workflow.start',roles);
  await f.reply(0,tell('handoff','比较两个输入'));
  await f.reply(1,tell('handoff','使用 a > b ? a : b'));
  await f.reply(2,'核对完毕\n<council>{"action":"pass","text":"两个整数比较满足设计"}</council>');
  const record='<council>{"action":"pass","text":"等值时返回右侧，输入四和四得到四"}</council>';
  await f.reply(3,record);
  const latest=()=>f.k.projection(f.owner).projects[0].threads[0].preview;
  for(const again of [false,true]){
    if(again)f.restart();
    const view=f.read();
    assert.equal(view.messages.at(-1).text,record);
    assert.equal(latest(),'等值时返回右侧，输入四和四得到四');
    assert.equal(view.preview,latest());
    const summary=view.progress.find(s=>s.id===view.messages.at(-1).id);
    assert.equal(summary.text,latest());
    assert.equal(view.progress.find(s=>s.id===view.messages.at(-2).id).text,'核对完毕');
    assert.ok(view.progress.every(s=>!s.text?.includes('<council>')));
  }
  f.write('message.send',{targets:['c'],text:'请原样展示引文'});
  await f.reply(4,record);
  assert.equal(latest(),record);
  assert.equal(f.read().progress.find(s=>s.id===f.read().messages.at(-1).id).text,record);
});

test('C19 C24 readers only see the public response outcome, never the task, private approval or control metadata', async t => {
  const f=fixture(t,true);
  f.write('access.grant',{grantee:'reader'});
  const {taskId}=f.write('workflow.start',roles);
  await f.reply(0,tell('handoff','需要比较两个值'));
  await f.reply(1,tell('handoff','返回左值'));
  const record='<council>{"action":"fail","text":"二和五返回二，预期五"}</council>';
  await f.reply(2,record);
  const decision=f.task().history.find(e=>e.stage==='review' && e.type==='response');
  f.write('task.start',{ownerId:'b',text:'登记'});
  f.act('approval.request',{text:'仅负责人可见的审批备注'});
  f.write('message.send',{targets:['c'],privateTo:'c',text:'仅负责人可见的私信'});
  await f.reply(3,tell('pass','仅负责人可见的复核'));
  f.write('message.send',{targets:['a'],text:'普通回复'});
  await f.reply(4,record);
  const read=()=>f.k.projection('reader',f.threadId).thread;
  for(const step of [0,1]) {
    if(step) f.restart();
    const viewer=read();
    assert.equal(viewer.council,undefined);
    const m=viewer.messages.find(r=>r.id===decision.responseId);
    assert.equal(m.text,record);
    assert.deepEqual(m.outcome,{type:'response',status:'completed',stage:'review',action:'fail',text:decision.text});
    assert.equal(viewer.messages.at(-1).text,record);
    assert.equal(viewer.messages.at(-1).outcome,undefined);
    assert.ok(!JSON.stringify(viewer).includes(taskId));
    assert.ok(!JSON.stringify(viewer).includes('仅负责人可见'));
    assert.ok(f.k.publicSnapshot(f.owner,f.threadId).messages.every(row=>!row.outcome));
  }
  f.write('access.revoke',{grantee:'reader'});
  assert.throws(read,{status:403});
});

test('C19 a verbal review stays blocked across restart and a deliberate resubmission runs the predecessor exactly once', async t => {
  const f=fixture(t,true);
  const {taskId}=f.write('workflow.start',roles);
  await f.reply(0,tell('handoff','核对两个安全整数的顺序、逆序、相等用例'));
  await f.reply(1,tell('handoff','max(a,b) 取 a >= b ? a : b'));
  await f.reply(2,'独立评审通过（pass）。逐分支验算：`2 >= 5` 为假，返回 `b = 5`；`5 >= 2` 为真，返回 `a = 5`；`4 >= 4` 为真，返回 `a = 4`，与 `b` 相等。代码只比较并返回入参，无副作用；约定输入范围内未发现问题。未运行代码。');
  const stopped=f.task();
  assert.equal(stopped.status,'blocked');
  assert.equal(stopped.ownerId,'b');
  assert.equal(stopped.stage,'implement');
  assert.equal(stopped.waitingFor,null);
  f.restart();
  assert.deepEqual(f.task(),stopped);
  assert.equal(f.calls.length,3);
  assert.equal(stopped.history.at(-1).incompleteStage,'review');
  assert.deepEqual(stopped.resumePlan,{stage:'implement',ownerId:'b'});
  assert.match(f.inbox().items[0].text,/评审.*未提交/);
  const request={taskId,revision:stopped.revision,text:'保留原实现，重新提交验算依据'};
  f.write('task.resume',request);
  assert.throws(()=>f.write('task.resume',request),{status:409});
  assert.deepEqual(f.calls.map(row=>row.member.id),['a','b','c','b']);
  assert.match(f.calls[3].text,/重新提交验算依据/);
  await f.reply(3,tell('handoff','保留 a >= b ? a : b，相等时选择左侧'));
  await f.reply(4,tell('pass','逐项验证取较大值，4 和 4 返回 4'));
  await f.reply(5,tell('pass','2,5 和 5,2 都取 5，4,4 得到 4'));
  assert.equal(f.task().id,taskId);
  assert.equal(f.task().status,'completed');
  assert.deepEqual(f.calls.map(row=>row.member.id),['a','b','c','b','c','extra']);
  assert.deepEqual(f.task().history.slice(0,stopped.history.length),stopped.history);
});

test('C19 after taking over a blocked review the next assignee is explicit, and only the designer restarts', async t => {
  const f=fixture(t);
  f.write('workflow.start',roles);
  await f.reply(0,tell('handoff','明确验收条件'));
  await f.reply(1,tell('handoff','按条件实现'));
  await f.reply(2,'只有口头意见');
  f.act('task.takeover');
  assert.equal(f.task().ownerType,'user');
  assert.deepEqual(f.task().resumePlan,{stage:'design',ownerId:'a'});
  assert.equal(f.calls.length,3);
  f.act('task.resume');
  assert.equal(f.task().resumePlan,undefined);
  assert.deepEqual(f.calls.map(entry=>entry.member.id),['a','b','c','a']);
  assert.equal(f.task().stage,'design');
  f.act('task.stop');
  assert.equal(f.task().resumePlan,undefined);
});

test('C19 valid whitespace in a real ask is supported. Invalid tags stay visible and blocked, with no implicit dispatch', async t => {
  const f = fixture(t);
  f.write('discussion.start',{...question,targets:['b','c']});
  await f.reply(0,'我邀请两位成员。\n<council>{"action":"ask","targets":["m2","m1"],"text":"给出一个例子。"} </council>');
  assert.deepEqual(f.calls.map(c=>c.member.id),['a','c','b']);
  f.write('turn.stop');
  const g = fixture(t);
  g.write('discussion.start',{...question,targets:['b','c']});
  await g.reply(0,'未完成请求\n<council>{"action":"ask","targets":["m1"],"text":"观察。"} 。');
  assert.equal(g.calls.length,1);
  assert.equal(g.task().status,'blocked');
  assert.equal(g.task().ownerId,'a');
  assert.ok(g.task().actions.includes('task.resume'));
});

test('C19 A chooses B and C in parallel, C can finish before B asks C, and A gathers each real reply', async t => {
  const f = fixture(t);
  const { turnId,messageId } = f.write('discussion.start',question);
  const first = f.calls[0];
  assert.equal(first.member.id,'a');
  assert.equal(first.originTriggerMessageId,messageId);
  await f.reply(0,tell('ask','请分别举证',['别名b','m2','b']));
  assert.deepEqual(f.calls.map(c => c.member.id),['a','b','c']);
  assert.deepEqual(f.read().progress.filter(p => p.status === 'running').map(p => p.memberId),['b','c']);
  await f.reply(2,'C 已核实实际样本');
  assert.equal(f.calls.length,3);
  await f.reply(1,tell('question','样本含边界吗？',['c']));
  assert.match(f.calls[3].text,/样本含边界吗/);
  await f.reply(3,tell('answer','包含两个边界用例'));
  assert.match(f.calls[4].text,/包含两个边界用例/);
  await f.reply(4,tell('respond','我核对过两个实际边界'));
  assert.match(f.calls[5].text,/C 已核实实际样本/);
  assert.match(f.calls[5].text,/我核对过两个实际边界/);
  await f.reply(5,tell('ask','无需继续',['extra']));
  const rows = f.read().messages.filter(r => r.role === 'assistant');
  assert.deepEqual(rows.map(r => r.memberId),['a','b','c','c','b','a']);
  assert.deepEqual(rows.map(r => r.sourceId),[messageId,rows[0].id,rows[0].id,rows[1].id,rows[3].id,rows[4].id]);
  assert.equal(f.read().turns[0].relay,false);
  assert.ok(f.calls.every(call => call.turnId === turnId && call.originTriggerMessageId === messageId));
  assert.equal(f.task().status,'completed');
  assert.equal(f.task().branches.length,2);
  assert.equal(f.inbox().items[0].type,'receipt');
});

test('C19 C22 a partial failure returns to the delegator, then only a manual action can recover the failed target', async t => {
  const f = fixture(t);
  f.write('discussion.start',question);
  await f.reply(0,tell('ask','查证',['b','c']));
  f.calls[1].reject(Error('成员不可用'));
  await setImmediate();
  assert.equal(f.task().status,'running');
  await f.reply(2,'健康分支一次完成');
  assert.equal(f.task().status,'blocked');
  assert.equal(f.task().ownerId,'a');
  assert.equal(f.inbox().items[0].takeoverRevision,f.task().revision);
  f.advance(120000);
  f.k.tick();
  assert.equal(f.calls.length,3);
  f.act('task.resume',{ text: '只恢复失败分支' });
  assert.equal(f.calls[3].member.id,'b');
  await f.reply(3,'恢复后完成');
  assert.match(f.calls[4].text,/健康分支一次完成/);
  await f.reply(4,'已汇总');
  assert.deepEqual(f.calls.map(call => call.member.id),['a','b','c','b','a']);
  assert.equal(f.task().status,'completed');
});

test('C21 C22 steering a queued ordinary input interrupts its discussion, preserves partial output and ignores late replies', async t => {
  const f = fixture(t);
  const { turnId } = f.write('discussion.start',question);
  await f.reply(0,tell('ask','并行',['b','c']));
  f.calls[1].onDelta('保留这个片段');
  assert.throws(() => f.write('turn.steer',{ turnId, memberId:'b', text:'绕过' }), { status:409 });
  const queued = f.write('message.send',{ targets:['b'], text:'新的引导' });
  f.write('queue.steer',{ messageId:queued.messageId, revision:f.read().queue.revision });
  assert.equal(f.calls[1].signal.aborted,true);
  assert.equal(f.calls[2].signal.aborted,true);
  assert.equal(f.task().status,'stopped');
  assert.equal(f.task().ownerType,'user');
  assert.equal(f.calls[3].text,'新的引导');
  await f.reply(1,tell('question','迟到回复',['c']));
  await f.reply(2,tell('ask','迟到的派发',['extra']));
  await f.reply(3,'另一次执行');
  assert.equal(f.read().messages.find(m => m.id === f.calls[1].deliveryId).text,'保留这个片段');
  assert.equal(f.calls.length,4);
  assert.equal(f.inbox().items.filter(i => i.type === 'stop').length,1);
  assert.match(f.inbox().items[0].text,/引导/);
});

test('C22 C28 R11 real reopen preserves waits and mute, consumes the right signal once, and times out to the predecessor', async t => {
  const f = fixture(t,true);
  f.write('inbox.mute',{ muted:true });
  f.write('task.start',{ ownerId:'a', text:'验收' });
  f.act('task.transfer',{ ownerId:'b' });
  const dueAt = f.now+10000;
  f.act('task.wait',{ eventId:'deploy-1', text:'部署回执', dueAt });
  f.restart();
  assert.equal(f.read().progress.find(p => p.taskId === f.task().id).reason,'部署回执');
  assert.equal(f.inbox().pending,1);
  assert.equal(f.inbox().unread,0);
  assert.equal(f.read().council.muted,true);
  f.advance(10000);
  assert.throws(() => f.act('task.signal',{ eventId:'deploy-1' }), { status:409 });
  f.k.tick();
  assert.equal(f.task().ownerId,'a');
  assert.equal(f.task().status,'blocked');
  assert.equal(f.calls.length,0);
  f.act('task.wait',{ eventId:'deploy-2', text:'第二次部署', dueAt:f.now+10000 });
  f.restart();
  const event = { eventId:'deploy-2', requestId:'real-event', revision:f.task().revision };
  assert.throws(() => f.act('task.signal',{ eventId:'deploy-1' }), { status:409 });
  const result = f.act('task.signal',event);
  assert.deepEqual(f.act('task.signal',event),result);
  assert.equal(f.calls.length,1);
  await f.reply(0,'验收完成');
  f.restart();
  f.advance(120000);
  f.k.tick();
  assert.equal(f.task().status,'completed');
  assert.equal(f.inbox().items.filter(i => i.type === 'resume').length,1);
  assert.equal(f.calls.length,1);
  assert.equal(f.k.diagnostics().integrity,'ok');
});

test('C23 approval identity, double click, same-id replay, card version and owner-only outbox agree after reopen', async t => {
  const f = fixture(t,true);
  f.write('access.grant',{ grantee:'reader' });
  f.write('task.start',{ ownerId:'b', text:'文本整理' });
  const cursor = f.k.projection(f.owner).cursor;
  const watched = [];
  const close = f.k.onEvent(e => watched.push(e));
  f.act('approval.request',{ text:'需要审批的特定工作' });
  close();
  assert.ok(watched.some(e => e.type === 'inbox.changed'));
  assert.ok(watched.every(e => e.userId === f.owner));
  assert.deepEqual(f.k.eventsSince(f.owner,cursor),watched);
  const [card] = f.read().council.approvals;
  const input = { approvalId:card.id, revision:card.revision, decision:'approve', requestId:'click' };
  assert.equal(f.k.projection('reader',f.threadId).thread.council,undefined);
  assert.equal(f.k.projection('reader').inbox.items.length,0);
  assert.equal(f.k.projection(f.owner,f.threadId,true).inbox,undefined);
  assert.throws(() => f.write('approval.decide',input,'reader'),{ status:403 });
  assert.throws(() => f.write('approval.decide',{ ...input, revision:17 }),{ status:409 });
  const first = f.write('approval.decide',input);
  assert.deepEqual(f.write('approval.decide',input),first);
  assert.throws(() => f.write('approval.decide',{ ...input, requestId:'other-tab' }), { status:409 });
  assert.equal(f.calls.length,1);
  await f.reply(0,'已完成');
  f.restart();
  assert.deepEqual(f.write('approval.decide',input),first);
  assert.equal(f.calls.length,1);
  assert.equal(f.read().council.approvals[0].receipt.userId,f.owner);
  const items = f.inbox().items.filter(i => i.approvalId === card.id);
  assert.ok(items.every(i => !i.pending));
  assert.equal(items.filter(i => i.type === 'receipt').length,1);
});

test('C23 expiry before a timer tick, interruption, withdrawal and races each publish a single final card', t => {
  const f = fixture(t);
  for (const ending of ['expired','stopped','takeover']) {
    f.write('task.start',{ ownerId:'c', text:'提交决策' });
    f.act('approval.request',{ text:'这一步能否执行', expiresAt:f.now+1000 });
    const card = f.read().council.approvals[0];
    if (ending === 'stopped') f.act('task.stop');
    if (ending === 'takeover') f.act('task.takeover');
    f.advance(1000);
    assert.throws(() => f.write('approval.decide',{ approvalId:card.id, revision:card.revision, decision:'approve' }), { status:409 });
    f.k.tick();
    const revision = f.task().revision;
    f.k.tick();
    assert.equal(f.task().revision,revision);
    const actual = f.read().council.approvals[0];
    assert.equal(actual.status,ending === 'expired' ? 'expired' : 'withdrawn');
    assert.equal(actual.revision,2);
    assert.equal(f.calls.length,0);
    assert.equal(f.inbox().items.filter(i => i.approvalId === card.id && i.type !== 'approval').length,1);
  }
});

test('C24 C28 private mentions and control text never fan out or enter either inbox, archive, or reader replay', async t => {
  const f = fixture(t);
  f.write('access.grant',{ grantee:'reader' });
  const readerCursor = f.k.projection('reader').cursor;
  f.write('message.send',{ targets:['b'], private:true, text:'仅成员 B 读取' });
  await f.reply(0,'@我 私密事实\n' + tell('ask','仅供参考',['a']));
  assert.equal(f.calls.length,1);
  assert.equal(f.inbox().items.length,0);
  assert.equal(f.k.projection('reader').inbox.items.length,0);
  assert.equal(f.k.projection('reader',f.threadId).thread.messages.length,0);
  assert.deepEqual(f.k.eventsSince('reader',readerCursor),[]);
  assert.equal(f.k.publicSnapshot(f.owner,f.threadId).messages.length,0);
  assert.throws(() => f.write('discussion.start',{ ...question, privateTo:'b' }), { status:400 });
  assert.throws(() => f.write('task.start',{ ownerId:'b',text:'不允许隐式公开', private:true }), { status:400 });
  const { messageId } = f.write('message.send',{ targets:['b'], text:'普通询问' });
  assert.doesNotMatch(f.calls[1].text,/私密事实/);
  await f.reply(1,'@我 公开提及');
  assert.equal(f.inbox().items.length,1);
  f.write('message.withdraw',{ messageId });
  assert.equal(f.inbox().items.length,0);
});

test('C22 C26 an active responsibility protects its source, released withdrawal removes the stale card and inbox', t => {
  const f = fixture(t);
  const { messageId,turnId } = f.write('task.start',{ ownerId:'a', text:'待确认的原文' });
  assert.equal(f.task().turnId,turnId);
  const message = f.read().messages.find(m => m.id === messageId);
  f.write('message.tag',{ messageId,tags:['跟进'] });
  assert.equal(message.canEdit,false);
  assert.equal(message.canWithdraw,false);
  for (const type of ['message.withdraw','message.trash','message.edit']) {
    assert.throws(() => f.write(type,{ messageId,text:'覆盖' }));
  }
  f.act('task.complete');
  f.write('message.withdraw',{ messageId });
  assert.equal(f.read().council.tasks.length,0);
  assert.equal(f.inbox().items.length,0);
});

test('C19 an embedded user example echoed in a fresh assistant reply is not a fresh instruction', async t => {
  const f = fixture(t);
  const sample = tell('ask','这是一条样例',['b','c']);
  f.write('discussion.start',{ ...question, text:'解释以下样例\n' + sample });
  await f.reply(0,'引用原文\n' + sample);
  assert.equal(f.calls.length,1);
  assert.notEqual(f.task().status,'running');
});

test('C22 real restart interrupts simultaneous delegates without replaying a running response or its late result', async t => {
  const f = fixture(t,true);
  f.write('task.start',{ ownerId:'a', text:'主委托' });
  f.act('task.delegate',{ targets:['b','c'], text:'两个平行子项' });
  await f.reply(1,'独立分支已交付');
  f.calls[0].onDelta('重启前的正文');
  f.restart();
  await f.reply(0,'不接受迟到的结果');
  assert.equal(f.task().status,'blocked');
  assert.equal(f.task().ownerId,f.owner);
  assert.equal(f.calls.length,2);
  assert.deepEqual(f.task().branches.map(b => b.status),['canceled','completed']);
  assert.equal(f.read().messages.find(m => m.id === f.calls[0].deliveryId).text,'重启前的正文');
  assert.equal(f.inbox().items.filter(i => i.type === 'stop' && i.pending).length,1);
  f.act('task.takeover');
  f.act('task.transfer',{ ownerId:'a' });
  f.act('task.complete');
  assert.equal(f.inbox().pending,0);
});

test('C22 identity unlink in another team is blocked until every live deadline owned by that user is resolved', t => {
  const f = fixture(t);
  const other = f.k.command(f.owner,{ type:'project.create', name:'另一个团队', requestId:randomUUID() });
  const otherUser = f.k.command('someone',{ type:'project.create', name:'无关身份', requestId:randomUUID() });
  f.write('task.start',{ ownerId:'b', text:'原团队的等待' });
  f.act('task.wait',{ text:'部署结果', dueAt:f.now+2000 });
  assert.throws(() => f.write('identity.unlink',{ threadId:other.threadId }), { status:409 });
  f.write('identity.unlink',{ threadId:otherUser.threadId },'someone');
  f.advance(2000);
  assert.doesNotThrow(() => f.k.tick());
  assert.equal(f.task().status,'blocked');
  assert.equal(f.task().ownerId,f.owner);
  f.act('task.stop');
  f.write('task.start',{ ownerId:'a', text:'审批有效期' });
  f.act('approval.request',{ text:'确认操作', expiresAt:f.now+1000 });
  assert.throws(() => f.write('identity.unlink',{ threadId:other.threadId }), { status:409 });
  f.act('task.stop');
  f.write('identity.unlink',{ threadId:other.threadId });
  f.advance(5000);
  assert.doesNotThrow(() => f.k.tick());
  assert.equal(f.calls.length,0);
  assert.equal(f.k.diagnostics().integrity,'ok');
});

test('C28 unmuting restores the thread control without notifying for old muted items', async t => {
  const f = fixture(t);
  f.write('inbox.mute',{ muted:true });
  f.write('message.send',{ targets:['b'],text:'静音前台' });
  await f.reply(0,'@我 暂不打扰');
  assert.equal(f.inbox().items[0].muted,true);
  f.write('inbox.mute',{ muted:false });
  assert.equal(f.inbox().items[0].muted,false);
  assert.equal(f.inbox().items[0].silent,true);
  assert.equal(f.inbox().unread,0);
  f.write('message.send',{ targets:['b'],text:'新公开消息' });
  await f.reply(1,'@我 正常提醒');
  assert.equal(f.inbox().unread,1);
});


for (const mode of ['approval','waiting']) {
  test('C22 C23 ' + mode + ' locks the normalized binding across member commands and thread overrides', t => {
    const f = fixture(t);
    const sibling = f.write('thread.create',{ projectId:f.projectId, name:'同一团队' });
    f.write('task.start',{ ownerId:'a', text:'需要原始成员' });
    if (mode === 'approval') f.act('approval.request',{ text:'请审批' });
    else f.act('task.wait',{ text:'等事件', dueAt:f.now + 60000 });
    for (const type of ['member.update','member.bind','member.disable','member.unlink','thread.member']) {
      assert.throws(() => f.write(type,{ memberId:' \ta　', provider:'test', carrier:'cli', accountId:'changed',
        threadId:type === 'thread.member' ? f.threadId : sibling.threadId, model:'new' }), { status:409 });
    }
    assert.equal(f.read().members.find(m => m.id === 'a').accountId,'a');
    assert.equal(f.task().status,mode);
    f.act('task.stop');
    f.write('member.update',{ memberId:' a ', accountId:'changed' });
    assert.equal(f.read().members.find(m => m.id === 'a').accountId,'changed');
  });
}

test('C22 failed delegated member remains bound across a restart, released on settlement', async t => {
  const f = fixture(t,true);
  f.write('task.start',{ ownerId:'a', text:'核对结果' });
  f.act('task.delegate',{ targets:['b','c'], text:'比较两端' });
  f.calls[0].reject(Error('未交付'));
  await f.reply(1,'C 已确认');
  assert.equal(f.task().status,'blocked');
  f.restart();
  assert.throws(() => f.write('member.update',{ memberId:'b', accountId:'replacement' }),{ status:409 });
  assert.throws(() => f.write('member.disable',{ memberId:' b ' }),{ status:409 });
  f.act('task.resume');
  assert.equal(f.calls[2].member.accountId,'b');
  await f.reply(2,'B 已确认');
  assert.equal(f.task().status,'active');
  f.write('member.update',{ memberId:'b', accountId:'replacement' });
});

test('C22 empty and supplemented resumes retain the original delegation, stable branch and failed source', async t => {
  const f = fixture(t);
  f.write('task.start',{ ownerId:'a', text:'原始目标' });
  const batch = f.act('task.delegate',{ targets:['b','c'], text:'请核查行号 604' });
  const ids = f.task().branches.map(b => b.id);
  f.calls[0].reject(Error('第一次失败'));
  await f.reply(1,'C 健康');
  const retry = f.act('task.resume',{ text:'  ' });
  assert.match(f.calls[2].text,/本次委托 请核查行号 604/);
  assert.equal(f.read().messages.find(m => m.id === retry.messageId).sourceId,batch.messageId);
  assert.equal(f.read().turns.find(turn => turn.id === retry.turnId).retryOf,batch.turnId);
  f.calls[2].reject(Error('再次失败'));
  await setImmediate();
  const next = f.act('task.resume',{ text:'补看相邻一行' });
  assert.match(f.calls[3].text,/本次委托 请核查行号 604\n补看相邻一行/);
  assert.equal(f.read().messages.find(m => m.id === next.messageId).sourceId,retry.messageId);
  await f.reply(3,'核对成功');
  assert.deepEqual(f.calls.map(c => c.member.id),['b','c','b','b']);
  assert.deepEqual(f.task().branches.map(b => b.id),ids);
  assert.ok(f.task().branches.every(b => b.status === 'completed'));
  assert.equal(f.task().history.filter(h => h.type === 'response').length,4);
});

test('C22 simultaneous delegate failures with one source retry together, preserving the successful sibling', async t => {
  const f = fixture(t);
  f.write('task.start',{ ownerId:'a',text:'核对现场' });
  f.act('task.delegate',{ targets:['b','c','extra'],text:'分别记录' });
  f.calls[0].reject(Error('B 未完成'));
  f.calls[2].reject(Error('另一处故障'));
  await f.reply(1,'C 结束');
  f.act('task.resume');
  assert.deepEqual(f.calls.map(c => c.member.id),['b','c','extra','b','extra']);
  assert.equal(f.calls[3].turnId,f.calls[4].turnId);
  await f.reply(4,'已恢复');
  assert.equal(f.task().status,'running');
  await f.reply(3,'B 恢复');
  assert.equal(f.task().status,'active');
  assert.equal(f.task().branches.length,3);
  assert.ok(f.task().branches.every(b => b.status === 'completed'));
});

test('C19 a failed answer goes back to C with B’s question and only then back to B, after reopen', async t => {
  const f = fixture(t,true);
  f.write('discussion.start',question);
  await f.reply(0,tell('ask','请检查',['b','c']));
  const branchId = f.task().branches.find(b => b.ownerId === 'b').id;
  await f.reply(2,'C 先答完');
  await f.reply(1,tell('question','哪一步有日志？',['c']));
  f.calls[3].reject(Error('C 答复超时'));
  await setImmediate();
  f.restart();
  assert.equal(f.task().ownerId,'a');
  assert.equal(f.task().status,'blocked');
  assert.throws(() => f.write('member.bind',{ memberId:' c ', provider:'test', carrier:'cli', accountId:'changed' }),{ status:409 });
  const retry = f.act('task.resume',{ text:'给出一条时间记录' });
  const restored = f.calls[4];
  assert.equal(restored.member.id,'c');
  assert.match(restored.text,/协作阶段 answer/);
  assert.match(restored.text,/本次委托 哪一步有日志？\n给出一条时间记录/);
  assert.equal(f.read().messages.find(row => row.id === retry.messageId).sourceId,f.calls[1].deliveryId);
  await f.reply(4,tell('answer','第 4 步'));
  assert.match(f.calls[5].text,/协作阶段 question/);
  await f.reply(5,tell('respond','收到第 4 步'));
  assert.match(f.calls[6].text,/协作阶段 summary/);
  await f.reply(6,'汇总完毕');
  assert.deepEqual(f.calls.map(c => c.member.id),['a','b','c','c','c','b','a']);
  assert.equal(f.task().status,'completed');
  assert.equal(f.task().branches.length,2);
  assert.equal(f.task().branches.find(b => b.id === branchId).responseId,f.calls[5].deliveryId);
});

test('C19 a failed response retries the original questioner’s response only, without asking C again', async t => {
  const f = fixture(t);
  f.write('discussion.start',question);
  await f.reply(0,tell('ask','核对',['b','c']));
  await f.reply(2,'C 先完成');
  await f.reply(1,tell('question','是否冲突？',['c']));
  await f.reply(3,tell('answer','两份记录冲突'));
  f.calls[4].reject(Error('B 回应失败'));
  await setImmediate();
  const retry = f.act('task.resume');
  assert.match(f.calls[5].text,/协作阶段 question/);
  assert.match(f.calls[5].text,/本次委托 两份记录冲突/);
  assert.equal(f.read().messages.find(row => row.id === retry.messageId).sourceId,f.calls[3].deliveryId);
  await f.reply(5,tell('respond','已确认'));
  await f.reply(6,'终结');
  assert.deepEqual(f.calls.map(c => c.member.id),['a','b','c','c','b','b','a']);
  assert.equal(f.task().status,'completed');
});

test('C19 summary failure retains leader identity even while the human holds the task', async t => {
  const f = fixture(t);
  f.write('discussion.start',question);
  await f.reply(0,tell('ask','核对',['b','c']));
  await f.reply(1,'B 结束');
  await f.reply(2,'C 结束');
  f.calls[3].reject(Error('汇总失败'));
  await setImmediate();
  assert.equal(f.task().status,'blocked');
  assert.throws(() => f.write('member.update',{ memberId:'a', accountId:'second' }), { status:409 });
});

test('C19 summary recovery preserves both successful branches and never starts a second fan-out', async t => {
  const f = fixture(t);
  f.write('discussion.start',question);
  await f.reply(0,tell('ask','检查证据',['b','c']));
  await f.reply(1,'已收集证据 B');
  await f.reply(2,'已收集证据 C');
  f.calls[3].reject(Error('汇总失败'));
  await setImmediate();
  const retry = f.act('task.resume',{ text:'简短总结' });
  assert.match(f.calls[4].text,/协作阶段 summary/);
  assert.match(f.calls[4].text,/已收集证据 B/);
  assert.match(f.calls[4].text,/已收集证据 C/);
  assert.equal(f.read().messages.find(row => row.id === retry.messageId).sourceId,f.calls[2].deliveryId);
  await f.reply(4,tell('ask','汇总的末尾不再发散',['b','c']));
  assert.equal(f.task().ownerId,'a');
  assert.equal(f.task().status,'completed');
  assert.deepEqual(f.calls.map(c => c.member.id),['a','b','c','a','a']);
});

test('C19 two distinct failed questions for one member stay separate, no premature summary or duplicate dispatch', async t => {
  const f = fixture(t,true);
  f.write('discussion.start',question);
  await f.reply(0,tell('ask','比较',['b','c','extra']));
  await f.reply(2,'C 的初步证据');
  await f.reply(1,tell('question','来自 B 的问题',['c']));
  await f.reply(3,tell('question','来自另一位的问题',['c']));
  f.calls[4].reject(Error('答复 B 失败'));
  await setImmediate();
  f.calls[5].reject(Error('第二次答复失败'));
  await setImmediate();
  assert.equal(f.task().status,'blocked');
  const revision = f.task().revision;
  const retry = f.act('task.resume');
  assert.throws(() => f.act('task.resume',{ revision }),{ status:409 });
  assert.equal(f.calls.length,7);
  assert.equal(f.calls[6].member.id,'c');
  assert.match(f.calls[6].text,/本次委托 来自 B 的问题/);
  assert.equal(f.read().messages.find(row => row.id === retry.messageId).sourceId,f.calls[1].deliveryId);
  await f.reply(6,tell('answer','已答复 B'));
  await f.reply(7,tell('respond','B 已确认'));
  assert.equal(f.calls.length,8);
  assert.equal(f.task().status,'blocked');
  assert.equal(f.task().ownerId,'a');
  assert.ok(f.task().actions.includes('task.resume'));
  f.restart();
  const next = f.act('task.resume');
  assert.equal(f.calls[8].member.id,'c');
  assert.match(f.calls[8].text,/本次委托 来自另一位的问题/);
  assert.equal(f.read().messages.find(row => row.id === next.messageId).sourceId,f.calls[3].deliveryId);
  await f.reply(8,tell('answer','已答复另一位'));
  await f.reply(9,tell('respond','确认'));
  await f.reply(10,'收束');
  assert.equal(f.task().status,'completed');
  assert.ok(f.task().branches.every(b => b.status === 'completed'));
  assert.deepEqual(f.calls.map(c => c.member.id),['a','b','c','extra','c','c','c','b','c','extra','a']);
});

test('C19 stopping releases the binding but takeover cannot forward a prior question to a replacement account', async t => {
  const f = fixture(t);
  f.write('discussion.start',question);
  await f.reply(0,tell('ask','比较原始记录',['b','c']));
  await f.reply(2,'C 证据');
  await f.reply(1,tell('question','B 补问原始记录',['c']));
  f.calls[3].reject(Error('C 未完成'));
  await setImmediate();
  f.act('task.stop');
  f.write('member.update',{ memberId:'c', accountId:'replacement' });
  f.act('task.takeover');
  const owned = f.task();
  assert.throws(() => f.act('task.resume'), { status:409 });
  assert.deepEqual(f.task(),owned);
  assert.equal(f.calls.length,4);
  f.act('task.stop');
  f.write('member.update',{ memberId:'c', accountId:'c' });
  f.act('task.takeover');
  f.act('task.resume');
  assert.equal(f.calls[4].member.accountId,'c');
  assert.match(f.calls[4].text,/协作阶段 answer/);
  await f.reply(4,tell('answer','C 原始答复'));
  await f.reply(5,tell('respond','B 已收到'));
  await f.reply(6,'已完成');
  assert.equal(f.task().status,'completed');
});

test('C19 C26 editing a stopped discussion invalidates takeover and blank resume without blocking a fresh start', async t => {
  const f = fixture(t);
  const old = f.write('discussion.start',{ ...question, text:'旧目标 A' });
  f.act('task.stop');
  assert.equal(f.calls[0].signal.aborted,true);
  f.write('message.edit',{ messageId:old.messageId, text:'新目标 B' });
  assert.throws(() => {
    f.act('task.takeover');
    f.act('task.resume');
  },{ status:409, message:/来源已编辑.*另开/ });
  assert.throws(() => f.act('task.resume',{ text:'补充' }),{ status:409, message:/来源已编辑.*另开/ });
  assert.equal(f.task().status,'stopped');
  assert.equal(f.calls.length,1);
  const fresh = f.write('discussion.start',{ ...question, text:'新目标 B' });
  assert.notEqual(fresh.taskId,old.taskId);
  assert.match(f.calls[1].text,/新目标 B/);
  assert.doesNotMatch(f.calls[1].text,/旧目标 A/);
  await f.reply(0,tell('ask','迟到的旧委托',['b','c']));
  assert.equal(f.calls.length,2);
  assert.equal(f.task().id,fresh.taskId);
  f.act('task.stop');
});

test('C22 C26 editing an earlier turn and reverting its text leaves a stopped task read-only after reopen', t => {
  const f = fixture(t,true);
  const start = f.write('task.start',{ ownerId:'a', text:'最初的委托' });
  f.act('task.delegate',{ targets:['b'], text:'后续分支' });
  f.act('task.stop');
  const stopped = f.task();
  assert.notEqual(stopped.turnId,start.turnId);
  f.write('message.edit',{ messageId:start.messageId, text:'已改写' });
  f.write('message.edit',{ messageId:start.messageId, text:'最初的委托' });
  f.restart();
  const task = f.task();
  assert.deepEqual(task.actions,[]);
  assert.match(task.waitingFor,/来源已编辑.*另开/);
  assert.deepEqual(task.history,stopped.history);
  assert.equal(task.revision,stopped.revision);
  assert.ok(f.inbox().items.every(i => !i.takeoverRevision && !i.pending));
  assert.throws(() => f.act('task.takeover'),{ status:409, message:task.waitingFor });
  assert.equal(f.calls.length,1);
});

test('C22 C26 a hidden dependency hides the whole task and restoring it preserves the edit restriction', t => {
  const f = fixture(t);
  const { taskId,messageId } = f.write('task.start',{ ownerId:'a', text:'审批来源' });
  f.act('approval.request',{ text:'审批事项' });
  f.act('task.stop');
  const revision = f.task().revision;
  f.write('message.edit',{ messageId, text:'已修改的来源' });
  f.write('message.trash',{ messageId });
  assert.equal(f.task(),undefined);
  assert.equal(f.read().council.approvals.length,0);
  assert.equal(f.inbox().items.length,0);
  assert.throws(() => f.write('task.takeover',{ taskId,revision }),{ status:404 });
  f.write('message.restore',{ messageId });
  assert.equal(f.read().council.approvals[0].status,'withdrawn');
  assert.deepEqual(f.task().actions,[]);
  assert.throws(() => f.write('task.takeover',{ taskId,revision }),{ status:409 });
});

test('C19 C26 tags, an unedited restore and unrelated edits keep the old takeover available', t => {
  const f = fixture(t);
  const original = f.write('discussion.start',question);
  f.act('task.stop');
  const sibling = f.write('task.start',{ ownerId:'a', text:'同会话另一项任务' });
  f.act('task.stop');
  f.write('message.edit',{ messageId:sibling.messageId, text:'另一项的新内容' });
  f.write('message.tag',{ messageId:original.messageId, tags:['保留'] });
  f.write('message.trash',{ messageId:original.messageId });
  f.write('message.restore',{ messageId:original.messageId });
  const task = f.read().council.tasks.find(row => row.id === original.taskId);
  assert.deepEqual(task.actions,['task.takeover']);
  f.write('task.takeover',{ taskId:task.id, revision:task.revision });
  const owned = f.read().council.tasks.find(row => row.id === original.taskId);
  f.write('task.resume',{ taskId:task.id, revision:owned.revision });
  assert.match(f.calls[1].text,/比较两份证据/);
  assert.equal(f.calls.length,2);
});

for(const pending of [false,true]){
  test('C24 edited discussion input invalidates suggested quotes even when restored, queued='+pending,async t=>{
    const f=fixture(t);
    const start=f.write('discussion.start',question);
    await f.reply(0,tell('ask','给建议',['b']));
    await f.reply(1,'带水');
    await f.reply(2,'建议带水');
    const followUpFrom=f.task().sourceId;
    const msg={privateTo:'a',targets:['a'],references:[start.messageId,followUpFrom],followUpFrom,text:'请整理通知'};
    if(pending){
      f.write('message.send',{targets:['a'],text:'先处理这条'});
      f.write('message.send',msg);
    }
    f.write('message.edit',{messageId:start.messageId,text:'已改成另一问题'});
    if(pending){
      await f.reply(3,'已完成');
      assert.equal(f.calls.length,4);
      assert.equal(f.read().messages.at(-1).status,'failed');
      assert.equal(f.read().queue.items.length,0);
    }else{
      assert.throws(()=>f.write('message.send',msg),{status:409});
    }
    f.write('message.edit',{messageId:start.messageId,text:question.text});
    assert.throws(()=>f.write('message.send',{...msg,references:[followUpFrom]}),{status:409});
    assert.equal(f.calls.length,pending?4:3);
  });

  test('C24 private follow-up pins the effective discussion binding through dispatch, queued='+pending,async t=>{
    let model='alpha';
    const f=fixture(t,false,(_,member)=>({...member,model}));
    const start=f.write('discussion.start',question);
    await f.reply(0,tell('ask','给建议',['b']));
    await f.reply(1,'带水');
    await f.reply(2,'建议带水');
    const followUpFrom=f.task().sourceId;
    const msg={privateTo:'a',targets:['a'],references:[start.messageId],followUpFrom,text:'私下补充'};
    assert.throws(()=>f.write('message.send',{...msg,privateTo:'b',targets:['b']}),{status:409});
    assert.throws(()=>f.write('message.send',{...msg,followUpFrom:start.messageId}),{status:409});
    assert.throws(()=>f.write('message.send',{...msg,privateTo:undefined}),{status:400});
    if(pending){
      f.write('message.send',{targets:['a'],text:'占用收件人'});
      f.write('message.send',msg);
      assert.equal(f.calls.length,4);
      model='beta';
      await f.reply(3,'已完成');
      const result=f.read().messages.at(-1);
      assert.equal(result.status,'failed');
      assert.match(result.error,/补问/);
      assert.equal(f.calls.length,4);
      assert.equal(f.read().queue.items.length,0);
    }else{
      model='beta';
      assert.throws(()=>f.write('message.send',msg),{status:409});
      assert.equal(f.calls.length,3);
    }
    model='alpha';
    f.write('message.send',msg);
    assert.equal(f.calls.at(-1).context.references[0].id,start.messageId);
    await f.reply(f.calls.length-1,'补充答复');
    assert.equal(f.read().messages.at(-1).status,'completed');
  });
}

test('C19 a restarted lead only sees group follow-ups from the current invitation batch, including branch retries', async t=>{
  const f=fixture(t);
  f.write('discussion.start',question);
  await f.reply(0,tell('ask','旧问题',['b']));
  f.act('task.takeover');
  f.write('message.send',{targets:['a','c'],text:'接管期间'});
  await f.reply(2,'非本次补充');
  await f.reply(3,'别的话题');
  f.act('task.resume',{text:'重新发起'});
  await f.reply(4,tell('ask','新问题',['c']));
  f.write('message.send',{targets:['a','b'],text:'只发给旧成员'});
  await f.reply(6,'旧组意见');
  await f.reply(7,'另一条旧组意见');
  f.write('message.send',{targets:['a','c'],text:'当前问题'});
  await f.reply(8,'当前意见');
  f.calls[5].reject(Error('分支未完成'));
  await setImmediate();
  await f.reply(9,'当前补充');
  assert.equal(f.task().status,'blocked');
  f.act('task.resume');
  await f.reply(10,'重试完成');
  assert.deepEqual(f.calls[11].groupReplies.map(r=>r.text),['当前问题','当前意见','当前补充']);
  await f.reply(11,'已总结');
  assert.equal(f.task().status,'completed');
});

test('a group message addressed to the host during discussion asks for its own answer, never another forwarding command',async t=>{
  const f=fixture(t);
  const root=mkdtempSync(join(process.env.TEMP,'group-'));
  const records=[];
  const packet=input=>invokeAgent({input,provider:{id:'test',carrier:'cli'},contextCarrier:'print_sdk',root,extensions:[],
    receipt:(kind,entry)=>records.push(entry),request:async(_,p)=>p});
  f.write('discussion.start',question);
  await f.reply(0,tell('ask','分别建议',['b','c']));
  f.write('message.send',{text:'再问大家，各自提一条建议',targets:['a','b','c']});
  const lead=await packet(f.calls[0]);
  const group=f.calls[3];
  const independent=await packet({...group,context:{...group.context,references:[{id:'x',text:'较早的资料'}]}});
  assert.equal(independent.instructions,lead.instructions);
  assert.match(independent.turnInstructions,/本人.*独立作答/);
  assert.match(independent.turnInstructions,/寒暄.*权限/);
  assert.doesNotMatch(lead.turnInstructions,/寒暄/);
  assert.match(lead.turnInstructions,/末行.*<\/council>/);
  assert.match(independent.text,/普通群发.*分别投递/);
  assert.match(independent.text,/普通群发.*猫a.*寒暄.*\n\n用户正文：/);
  assert.ok(independent.text.indexOf('较早的资料')>0&&independent.text.indexOf('较早的资料')<independent.text.indexOf('普通群发'));
  assert.equal(independent.text.split('普通群发').length,2);
  assert.match(independent.text,/用户正文：\n再问大家，各自提一条建议$/);
  assert.ok(records[1].sources.some(s=>s.kind==='group-delivery'&&s.digest.length===64));
  assert.ok(!records[0].sources.some(s=>s.kind==='group-delivery'));
  await f.reply(3,'散步');
  await f.reply(1,'第一个分支');
  await f.reply(2,'第二个分支');
  for(const i of [4,5]){
    assert.match((await packet(f.calls[i])).text,/普通群发.*分别投递/);
    await f.reply(i,'游戏');
  }
  await f.reply(6,'汇总');
  f.write('message.send',{text:'下一轮',targets:['a'],privateTo:'a',groupDelivery:true});
  assert.doesNotMatch((await packet(f.calls[7])).text,/普通群发/);
  await f.reply(7,'完成');
});

test('C19 summary receives completed replies to a concurrent public group question, with provenance and no new dispatch', async t => {
  const f=fixture(t);
  const other=f.write('thread.create',{name:'别的对话',projectId:f.projectId});
  const external={threadId:other.threadId,targets:['a','b'],text:'EXCLUDED-OTHER'};
  const group={targets:['a','b','c','extra'],text:'两位各选一条路线'};
  f.write('message.send',{targets:['a','b'],text:'EXCLUDED-PAST'});
  await f.reply(0,'EXCLUDED-OLD-A');
  await f.reply(1,'EXCLUDED-OLD-B');
  f.write('discussion.start',question);
  await f.reply(2,tell('ask','分别建议',['b','c']));
  f.write('message.send',external);
  await f.reply(5,'EXCLUDED-A');
  await f.reply(6,'EXCLUDED-B');
  f.write('message.send',{targets:['a'],privateTo:'a',text:'EXCLUDED-PRIVATE'});
  await f.reply(7,'EXCLUDED-CONFIDENTIAL');
  const extra=f.write('message.send',group);
  await f.reply(8,tell('ask','不再执行',['m1','m2']));
  await f.reply(9,'EXCLUDED-NONPARTICIPANT');
  await f.reply(3,tell('question','路程呢',['c']));
  await f.reply(4,'分支提过中线，注意天气');
  await f.reply(10,'北线');
  await f.reply(11,'南线');
  assert.equal(f.calls[12].member.id,'c');
  assert.equal(f.calls[12].groupReplies,undefined);
  await f.reply(12,tell('answer','一千米'));
  await f.reply(13,tell('respond','可以步行'));
  const summary=f.calls[14];
  assert.match(summary.text,/协作阶段 summary/);
  const receipts=[];
  const root=mkdtempSync(join(process.env.TEMP,'summary-'));
  const packet=await invokeAgent({input:summary,provider:{id:'test',carrier:'cli'},extensions:[],root,
    receipt:(kind,entry)=>receipts.push(entry),request:async(_,payload)=>payload});
  assert.match(packet.text,/两位各选一条路线/);
  assert.match(packet.text,/北线/);
  assert.match(packet.text,/南线/);
  const separate=packet.text.indexOf('另行群发的答复原文');
  assert.ok(packet.text.indexOf('分支提过中线')>0&&separate>packet.text.indexOf('分支提过中线'));
  const addendum=packet.text.slice(separate);
  assert.match(addendum,/"name":"猫b".*"text":"北线"/);
  assert.match(addendum,/"name":"猫c".*"text":"南线"/);
  assert.match(addendum,/不得.*分支/);
  assert.doesNotMatch(addendum,/中线/);
  assert.doesNotMatch(packet.text,/EXCLUDED|m1","m2/);
  const expected=f.read().messages.filter(m=>m.turnId===extra.turnId&&m.memberId!=='extra').map(m=>m.id);
  const sources=receipts[0].sources.filter(s=>s.kind.startsWith('group-'));
  assert.deepEqual(sources.map(s=>s.id),expected);
  assert.deepEqual(sources.slice(1).map(s=>s.memberId),['a','b','c']);
  assert.match(packet.instructions,/补问.*原答/);
  assert.equal(packet.text.split('北线').length,2);
  assert.ok(sources.every(s=>s.digest.length===64&&!s.truncated));
  assert.doesNotMatch(JSON.stringify(receipts),/北线|南线|各选一条/);
  await f.reply(14,'采纳北线，南线备用');
  assert.equal(f.calls.length,15);
  assert.equal(f.task().status,'completed');
  assert.ok(f.task().history.every(row=>row.turnId!==extra.turnId));
});

for(const change of ['withdraw','edit','trash','not-addressed','unfinished']) {
  test('C19 C24 omit invalid or unavailable supplemental replies at summary dispatch · '+change, async t=>{
    const f=fixture(t);
    f.write('discussion.start',question);
    await f.reply(0,tell('ask','分别建议',['b','c']));
    const group=f.write('message.send',{targets:[change==='not-addressed'?'extra':'a','b','c'],text:'附近线路'});
    await f.reply(3,'我的建议');
    await f.reply(1,tell('question','证据呢',['c']));
    await f.reply(2,'可以');
    await f.reply(4,'老方案');
    if(change==='unfinished') {
      f.calls[5].onDelta('片段');
      f.write('turn.stop',{turnId:group.turnId,memberId:'c'});
    } else await f.reply(5,'新方案');
    if(['withdraw','edit'].includes(change))f.write('message.'+change,{messageId:group.messageId,text:'编辑后'});
    if(change==='trash')f.write('message.trash',{messageId:f.calls[5].deliveryId});
    await f.reply(6,tell('answer','测算'));
    await f.reply(7,tell('respond','同意'));
    const summary=f.calls[8];
    assert.match(summary.text,/协作阶段 summary/);
    const sources=JSON.stringify(summary.groupReplies??[]);
    assert.doesNotMatch(sources,/新方案|片段|编辑后/);
    if(['trash','unfinished'].includes(change))assert.match(sources,/老方案/);
    else assert.doesNotMatch(sources,/附近线路|老方案/);
    await f.reply(8,'收束');
    assert.equal(f.task().status,'completed');
  });
}

test('C15 changing the declared tool list changes the turn prompt but preserves the fixed role',async t=>{
  const f=fixture(t);
  const root=mkdtempSync(join(process.env.TEMP,'capabilities-'));
  f.write('message.send',{targets:['b'],text:'请求办理'});
  const records=[];
  const packet=extensions=>invokeAgent({input:f.calls[0],provider:{id:'test',carrier:'cli'},contextCarrier:'print_sdk',root,
    snapshot:()=>({name:'应用',messages:[],members:[]}),extensions,request:async(_,p)=>p,
    receipt:(kind,entry)=>{if(kind==='agent.context')records.push(entry);}});
  const granted=await packet([{id:'app',skills:[],tools:[{name:'receive_item',description:'receive',inputSchema:{type:'object'}}]}]);
  const plain=await packet([]);
  assert.equal(granted.instructions,plain.instructions);
  // Digest of a previously opened print session. The native helper checks this exact text on resume.
  assert.equal(records[0].roleSha256,'725af6e9dd8f46a72b8fe149f1886d00802daf135072147b082e07ec3a6ddba4');
  assert.match(granted.turnInstructions,/本地工作区只读/);
  assert.doesNotMatch(plain.turnInstructions,/授权清单/);
  assert.match(granted.text,/receive_item/);
  assert.match(granted.text,/用户明确请求/);
  assert.doesNotMatch(granted.text,/即时聊天/);
  assert.ok(granted.server);
  assert.equal(plain.server,undefined);
  assert.doesNotMatch(plain.text,/receive_item|操作授权/);
  assert.match(plain.turnInstructions,/本轮没有可用工具/);
  assert.ok(records[1].sources.some(s=>s.kind==='direct-delivery'&&s.digest.length===64));
  assert.ok(!records[0].sources.some(s=>s.kind==='direct-delivery'));
});

test('C24 a tool-free private turn uses only user-selected context and is explicitly a direct answer', async t=>{
  const f=fixture(t);
  const root=mkdtempSync(join(process.env.TEMP,'plain-'));
  const origin=f.write('message.send',{targets:['b'],text:'全程总计九十分钟'});
  await f.reply(0,'商定路线');
  f.write('message.send',{targets:['b'],privateTo:'b',text:'只给我短通知',references:[origin.messageId]});
  const packet=await invokeAgent({input:f.calls[1],provider:{id:'test',carrier:'cli'},extensions:[],root,
    request:async(_,payload)=>payload});
  assert.match(packet.instructions,/本轮没有可用工具/);
  assert.match(packet.instructions,/本地工作区只读/);
  assert.doesNotMatch(packet.instructions,/只读聊天/);
  assert.match(packet.text,/即时聊天.*直接.*\n\n用户正文：/);
  assert.match(packet.instructions,/直接回答当前用户/);
  assert.match(packet.text,/全程总计九十分钟/);
  assert.doesNotMatch(packet.text,/商定路线/);
  assert.ok(packet.text.endsWith('只给我短通知'));
  assert.equal(packet.server,undefined);
});

test('C19 partial previews describe their public author even while a private turn is nearer', async t=>{
  const f=fixture(t);
  const latest=()=>f.k.projection(f.owner).projects[0].threads[0];
  f.write('note.save',{text:'用户示例 <council>'});
  assert.equal(latest().previewRole,'user');
  f.write('message.send',{targets:['a'],text:'问题'});
  f.calls[0].onDelta('说明\n<counc');
  assert.equal(latest().previewRole,'assistant');
  await f.reply(0,'说明');
  f.write('message.send',{targets:['b'],text:'私密',privateTo:'b'});
  await f.reply(1,'保密');
  assert.equal(latest().preview,'说明');
  assert.equal(latest().previewRole,'assistant');
});

test('C19 declared print carrier pins the identity and verifies the current stage separately, even with one native thread', async t=>{
  const f=fixture(t);
  const root=mkdtempSync(join(process.env.TEMP,'print-identity-'));
  const launch=input=>invokeAgent({input,provider:{id:'example',carrier:'cli'},contextCarrier:'print_sdk',extensions:[],root,
    request:async(_,payload)=>payload});
  f.write('discussion.start',question);
  await f.reply(0,tell('ask','检查依据',['b']));
  f.write('message.send',{targets:['a'],text:'补充问题'});
  await f.reply(2,'普通回复');
  await f.reply(1,'证据');
  const [lead,ordinary,summary]=await Promise.all([0,2,3].map(i=>launch(f.calls[i])));
  assert.equal(lead.instructions,ordinary.instructions);
  const renamed=await launch({...f.calls[2],member:{...f.calls[2].member,name:'改后的名字',description:'只看预算'}});
  assert.equal(renamed.instructions,lead.instructions);
  assert.equal(renamed.workspace,ordinary.workspace);
  assert.match(renamed.turnInstructions,/改后的名字/);
  assert.match(renamed.turnInstructions,/只看预算/);
  assert.doesNotMatch(renamed.turnInstructions,/猫a/);
  assert.equal(ordinary.instructions,summary.instructions);
  assert.ok(!lead.instructions.includes('补充问题'));
  assert.match(ordinary.turnInstructions,/直接回答当前用户/);
  assert.match(ordinary.text,/即时聊天.*直接.*\n\n用户正文：\n补充问题$/);
  assert.doesNotMatch(lead.text+summary.text,/即时聊天/);
  assert.match(summary.turnInstructions,/只负责汇总/);
  assert.notEqual(summary.turnInstructions,lead.turnInstructions);
  assert.equal(f.calls.length,4);
  const {createNativePort}=await import('../src/plugins/native.mjs');
  const plan={action:'startTurn',id:'setup',carrier:'cli',executable:{source:'packageNode',nativeInput:{command:'example'}}};
  const port=createNativePort({pkg:{},adapter:{contextCarrier:'print_sdk',launchPlan:[plan]},event(){},payload:summary});
  await port.recordPreparedInput({nativeInstructions:summary.instructions,appendInstructions:summary.turnInstructions});
  await assert.rejects(port.recordPreparedInput({nativeInstructions:summary.instructions,appendInstructions:ordinary.turnInstructions}),/mismatch/);
  await assert.rejects(port.recordPreparedInput({nativeInstructions:summary.instructions}),/mismatch/);
  await f.reply(3,'汇总');
});
