import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { initArchive } from '../src/kernel/archive.mjs';
import { createBindings } from '../src/kernel/bindings.mjs';
import { createProjections } from '../src/kernel/projections.mjs';
import { initialize } from '../src/kernel/schema.mjs';
import { createCouncil, initCouncil } from '../src/kernel/council.mjs';
import { councilPrompt } from '../src/kernel/council-protocol.mjs';

const say = (action, text, targets) => text + '\n<council>' + JSON.stringify({ action, targets, text }) + '</council>';
const workflow = { designerId: 'a', implementerId: 'b', reviewerId: 'c', testerId: 'd', text: '复核需求并交付' };
const discussion = { leaderId: 'a', targets: ['a','b','c','d'], text: '谁来验证？' };

test('C19 lead preserves the user task and budgets the visible article independently of the question', () => {
  const task = { targets: [], branches: [], text: '先写八百字综述，再请两位同事检验。' };
  const lead = councilPrompt(task, { stage: 'lead', text: task.text }, [], []);
  assert.ok(lead.text.includes('用户目标 ' + task.text));
  assert.match(lead.text, /按总字数分配/);
  assert.match(lead.text, /委托只发简短问题/);
  assert.match(lead.responseFormat, /进度消息交付正文第一段/);
  assert.doesNotMatch(councilPrompt(task, { stage: 'discuss' }, [], []).responseFormat, /进度消息/);
  assert.doesNotMatch(councilPrompt(task, { stage: 'summary' }, [], []).text, /按总字数分配/);
});

test('C23 independent handoff checks the requested kind of evidence without claiming to run code', () => {
  const task = { targets: [], branches: [], roles: {}, text: '请手算对话内展示的表达式。' };
  const proof = { text: 'const f = n => n + 1' };
  for (const stage of ['review', 'test']) {
    const { text } = councilPrompt(task, { stage }, [], [proof]);
    assert.ok(text.includes(JSON.stringify([proof])));
    assert.match(text, /逐项验算所贴实现/);
    assert.match(text, /不得声称运行过测试/);
    assert.match(text, /证据不足仍应判定失败/);
    assert.match(text, /用 fail/);
  }
  assert.doesNotMatch(councilPrompt(task, { stage: 'implement' }, [], []).text, /逐项验算所贴实现/);
});

// A synchronous fake dispatcher lets tests choose the exact order of branch completions.
// All domain state, messages, queue and bindings use the same SQLite connection.
function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  initialize(db);
  initArchive(db);
  const sql = {
    run: (query, ...args) => db.prepare(query).run(...args),
    get: (query, ...args) => db.prepare(query).get(...args),
    all: (query, ...args) => db.prepare(query).all(...args),
  };
  const { run, get, all } = sql;
  const notices = [];
  const notify = (scope, type, target) => notices.push({ scope, type, target });
  const { createSpace } = createBindings(sql, notify);
  const { members, threadFor } = createProjections(sql, 256);
  const cats = ['a','b','c','d','extra','tool'].map(id => ({
    id, name: '角色' + id, aliases: ['别名' + id], provider: 'client', accountId: id, carrier: id === 'tool' ? 'mcp' : 'cli',
  }));
  const userId = 'owner';
  const scope = { userId, ...createSpace(userId, { type: 'project.create', name: '议事', members: cats }) };
  const other = { userId, ...createSpace(userId, { type: 'thread.create', name: '另一个', projectId: scope.projectId }) };
  const queueNext = (_, sourceId, targets) => run('INSERT INTO queue VALUES (?,?)', sourceId, JSON.stringify(targets));
  function enqueue(scope, text, targets, relay = false) {
    assert.equal(relay, false);
    const turnId = randomUUID();
    const messageId = randomUUID();
    run('INSERT INTO turns VALUES (?,?,?,?,0,NULL)', turnId, scope.teamId, scope.threadId, JSON.stringify(targets));
    run("INSERT INTO messages VALUES (?,?,?,?,?,'user',NULL,NULL,?,'delivered',NULL)",
      messageId, scope.teamId, scope.threadId, turnId, Date.now(), text);
    if (targets.length) queueNext(scope, messageId, targets);
    return { turnId, messageId };
  }
  function cancelTurn(scope, turnId, reason) {
    run('DELETE FROM queue WHERE sourceId IN (SELECT id FROM messages WHERE threadId=? AND turnId=?)', scope.threadId, turnId);
    run("UPDATE messages SET status='canceled',error=? WHERE turnId=? AND status='running'", reason, turnId);
  }
  let council;
  function restart() {
    initCouncil(db);
    council = createCouncil({ ...sql, notify, members, threadFor, enqueue, queueNext, cancelTurn });
  }
  restart();
  const command = (type, data = {}, inScope = scope) => council.command(inScope, { type, ...data, threadId: inScope.threadId });
  const view = () => council.snapshot(scope);
  const task = () => view().tasks[0];
  const act = (type, data = {}) => command(type, { taskId: task().id, revision: task().revision, ...data });
  const pending = () => all('SELECT q.*,m.turnId,m.role,m.text AS previous,u.text FROM queue q JOIN messages m ON m.id=q.sourceId ' +
    "JOIN messages u ON u.turnId=m.turnId AND u.role='user' ORDER BY q.rowid")
    .flatMap(row => JSON.parse(row.targets).map(ownerId => ({ ...row, ownerId })));
  function reply(memberId, text, status = 'completed', turn) {
    const row = pending().find(item => item.ownerId === memberId && (!turn || turn === item.turnId));
    assert.ok(row, '没有待处理请求 ' + memberId);
    const id = randomUUID();
    const member = cats.find(cat => cat.id === memberId);
    const remaining = JSON.parse(row.targets).filter(target => target !== memberId);
    if (remaining.length) run('UPDATE queue SET targets=? WHERE sourceId=?', JSON.stringify(remaining), row.sourceId);
    else run('DELETE FROM queue WHERE sourceId=?', row.sourceId);
    const { text: prompt } = council.prompt({ scope, row, member, text: row.text });
    const error = status === 'completed' ? null : '执行失败';
    run("INSERT INTO messages VALUES (?,?,?,?,?,'assistant',?,?,?,?,?)",
      id, scope.teamId, scope.threadId, row.turnId, Date.now(), memberId, row.sourceId, text, status, error);
    const envelope = { scope, row, id, member, status, text, error };
    if (status !== 'interrupted') council.settle(envelope);
    return { ...envelope, prompt };
  }
  return { get c() { return council; }, scope, other, command, view, task, act, pending, reply, restart, notices, enqueue, run, get };
}

test('C19 model chooses a real subset, parallel branches cross-question and return all facts once to the initiator', t => {
  const f = setup(t);
  const start = f.command('discussion.start', discussion);
  assert.deepEqual(f.pending().map(p => p.ownerId), ['a']);
  const first = f.reply('a', say('ask', '请分别核实', ['别名b','c','b']));
  assert.match(first.prompt, /别名b/);
  assert.equal(first.row.sourceId, start.messageId);
  assert.deepEqual(f.pending().map(p => [p.ownerId, p.sourceId]), [['b', first.id],['c', first.id]]);
  const b = f.reply('b', say('question', '证据来自哪里？', ['c']));
  const c = f.reply('c', '原始检查结论');
  assert.deepEqual(f.pending().map(p => p.sourceId), [b.id]);
  const answer = f.reply('c', say('answer', '证据在第七行'));
  assert.match(answer.prompt, /证据来自哪里/);
  assert.equal(f.pending()[0].sourceId, answer.id);
  const response = f.reply('b', say('respond', '复核第七行后无异议'));
  assert.match(response.prompt, /证据在第七行/);
  assert.deepEqual(f.pending().map(p => [p.ownerId, p.sourceId]), [['a', response.id]]);
  f.c.settle(response);
  const summary = f.reply('a', say('ask', '最后一次总结', ['b']));
  for (const fact of [b,c,answer,response]) assert.ok(summary.prompt.includes(fact.id));
  assert.equal(f.task().status, 'completed');
  assert.equal(f.task().ownerId, 'a');
  assert.equal(f.task().sourceId, summary.id);
  assert.equal(f.pending().length, 0);
  assert.ok(f.task().branches.every(branch => branch.status === 'completed'));
});

test('C19 quotations, plain @, stale or invalid instructions, self, tools and outsiders never start a relay', t => {
  const f = setup(t);
  for (const text of ['@角色b 帮我查', '> ' + say('ask','资料',['b']).split('\n').at(-1), '<council>{bad}</council>',
    say('ask','未授权',['extra']), say('ask','工具',['tool']), say('ask','自己',['a']), say('ask','错误',['b','unknown'])]) {
    f.command('discussion.start', discussion);
    f.reply('a', text);
    assert.equal(f.pending().length, 0);
    assert.notEqual(f.task().status, 'running');
  }
  assert.throws(() => f.command('discussion.start', { ...discussion, targets: ['tool'] }), { status: 400 });
});

test('C19 workflow requires independent implementation, review and test and a real predecessor at each handoff', t => {
  const f = setup(t);
  for (const patch of [{ reviewerId: 'b' }, { testerId: 'b' }, { testerId: 'c' }]) {
    assert.throws(() => f.command('workflow.start', { ...workflow, ...patch }), { status: 400 });
  }
  f.command('workflow.start', workflow);
  const design = f.reply('a', say('handoff','设计完成'));
  const implement = f.reply('b', say('handoff','具体改动'));
  const review = f.reply('c', say('pass','核对改动'));
  const verify = f.reply('d', say('pass','测试通过'));
  assert.equal(implement.row.sourceId, design.id);
  assert.equal(review.row.sourceId, implement.id);
  assert.equal(verify.row.sourceId, review.id);
  assert.match(review.prompt, /具体改动/);
  assert.equal(f.task().status, 'completed');
  assert.equal(f.pending().length, 0);
});

test('C19 missing review evidence never passes, rejection or timeout returns to implementation', t => {
  const f = setup(t);
  for (const [text, status] of [['看起来不错','completed'],[say('fail','缺证据'),'completed'],['','timed_out']]) {
    f.command('workflow.start', workflow);
    f.reply('a', say('handoff','设计'));
    f.reply('b', say('handoff','实现'));
    f.reply('c', text, status);
    assert.equal(f.task().status, 'blocked');
    assert.equal(f.task().ownerId, 'b');
    assert.equal(f.pending().length, 0);
  }
});

test('C22 one holder, return stack and per-branch settlement survive partial failure and duplicate replies', t => {
  const f = setup(t);
  f.command('task.start', { ownerId: 'a', text: '追踪' });
  const old = f.task();
  f.act('task.transfer', { ownerId: 'b' });
  f.act('task.transfer', { ownerId: 'c' });
  assert.equal(f.task().previousId, 'b');
  assert.throws(() => f.act('task.return', { revision: old.revision }), { status: 409 });
  f.act('task.return');
  assert.equal(f.task().ownerId, 'b');
  assert.equal(f.task().previousId, 'a');
  f.act('task.delegate', { targets: ['a','c'], text: '核对两处' });
  const failure = f.reply('c', '', 'failed');
  assert.equal(f.task().status, 'running');
  assert.equal(f.task().ownerId, 'b');
  assert.throws(() => f.act('task.complete'), { status: 409 });
  f.c.settle(failure);
  f.reply('a', '无误');
  assert.equal(f.task().status, 'blocked');
  assert.equal(f.task().ownerId, 'b');
  assert.deepEqual(f.task().branches.map(item => item.status).sort(), ['completed','failed']);
  f.act('task.takeover');
  assert.equal(f.task().ownerType, 'user');
  assert.equal(f.task().ownerId, 'owner');
  f.act('task.transfer', { ownerId: 'd' });
  f.act('task.complete');
  assert.equal(f.task().status, 'completed');
  assert.throws(() => f.act('task.run'), { status: 409 });
});

test('C22 an explicit event wakes once, expiry returns without dispatch after a restart, rebind is denied until resolved', t => {
  const f = setup(t);
  const dueAt = Date.now() + 60000;
  f.command('task.start', { ownerId: 'a', text: '等外部确认' });
  f.act('task.transfer', { ownerId: 'b' });
  f.act('task.wait', { text: '收到回执', dueAt });
  assert.throws(() => f.c.beforeChange(f.other, { type: 'member.disable', memberId: 'a' }), { status: 409 });
  assert.throws(() => f.c.beforeChange(f.scope, { type: 'thread.unlink' }), { status: 409 });
  f.restart();
  assert.deepEqual(f.c.tick(dueAt - 1), []);
  assert.deepEqual(f.c.tick(dueAt), []);
  assert.equal(f.task().ownerId, 'a');
  assert.equal(f.task().status, 'blocked');
  const revision = f.task().revision;
  assert.deepEqual(f.c.tick(dueAt + 1), []);
  assert.equal(f.task().revision, revision);
  assert.equal(f.pending().length, 0);
  f.act('task.wait', { text: '等待本次发布', dueAt, eventId: 'deploy-19' });
  const signal = { eventId: 'deploy-19', revision: f.task().revision, text: '发布完成' };
  f.restart();
  assert.throws(() => f.act('task.signal', { ...signal, eventId: 'deploy-18' }), { status: 409 });
  f.act('task.signal',signal);
  assert.throws(() => f.act('task.signal',signal), { status: 409 });
  assert.equal(f.pending().length, 1);
  assert.match(f.reply('a', '事件已完成').prompt, /发布完成/);
  f.command('task.start', { ownerId: 'a', text: '再等' });
  f.act('task.wait', { text: '订单到达', dueAt });
  f.act('task.resume', { text: '收到了订单 #7' });
  assert.match(f.reply('a','已核查').prompt, /订单 #7/);
  assert.deepEqual(f.c.tick(dueAt), []);
});

test('C22 stop by turn is isolated, startup interruption retains a human and cannot complete stale work', t => {
  const f = setup(t);
  const normal = f.enqueue(f.scope, '普通消息', ['a']);
  const first = f.command('discussion.start', discussion);
  const second = f.command('discussion.start', discussion);
  f.c.stop(f.scope, '停止一个', first.turnId);
  assert.deepEqual(f.pending().map(p => p.turnId), [normal.turnId, second.turnId]);
  assert.equal(f.view().tasks[1].ownerType, 'user');
  assert.equal(f.view().tasks[1].status, 'stopped');
  f.reply('a', say('ask', '核对', ['b','c']), 'completed', second.turnId);
  const interrupted = f.reply('b', '', 'interrupted');
  f.restart();
  f.c.recover(f.scope);
  assert.deepEqual(f.pending().map(p => p.turnId), [normal.turnId]);
  assert.equal(f.task().ownerType, 'user');
  assert.equal(f.task().status, 'blocked');
  assert.equal(f.task().ownerId, 'owner');
  const revision = f.task().revision;
  f.c.settle({ ...interrupted, status: 'completed', text: say('ask','伪造',['d']) });
  f.c.recover(f.scope);
  assert.equal(f.task().revision, revision);
  assert.equal(f.c.owns(first.turnId), true);
  assert.equal(f.c.owns(normal.turnId), false);
});

test('C23 scoped revision and expiry bind each approval to exactly one durable decision and receipt', t => {
  const f = setup(t);
  for (const [decision,status] of [['approve','approved'],['modify','modified'],['reject','rejected'],['withdraw','withdrawn']]) {
    f.command('task.start', { ownerId: 'b', text: '执行前确认' });
    const { approvalId } = f.act('approval.request', { text: '批准修改？' });
    const card = f.view().approvals[0];
    assert.equal(card.id, approvalId);
    assert.equal(card.status, 'pending');
    assert.equal(f.task().ownerType, 'user');
    assert.equal(f.c.inbox('owner').items[0].pending, true);
    f.restart();
    const input = { approvalId, revision: card.revision, decision };
    assert.throws(() => f.command('approval.decide', input, f.other), { status: 404 });
    assert.throws(() => f.command('approval.decide', { ...input, revision: card.revision + 1 }), { status: 409 });
    if (decision === 'modify') assert.throws(() => f.command('approval.decide', input), { status: 400 });
    f.command('approval.decide', { ...input, text: '改为三份' });
    assert.throws(() => f.command('approval.decide', input), { status: 409 });
    const saved = f.view().approvals[0];
    assert.equal(saved.status, status);
    assert.equal(saved.receipt.userId, 'owner');
    assert.equal(saved.receipt.decision, decision);
    if (decision === 'approve' || decision === 'modify') {
      assert.equal(f.pending().length, 1);
      assert.match(f.reply('b','已执行').prompt, /改为三份/);
    } else {
      assert.equal(f.task().ownerId, 'b');
      assert.equal(f.pending().length, 0);
    }
  }
});

test('C23 model can request a decision but never grant it, and expired cards cannot be revived or replayed', t => {
  const f = setup(t);
  f.command('task.start', { ownerId: 'a', text: '提案' });
  f.act('task.run');
  const response = f.reply('a', say('approval','需要人工决定'));
  const card = f.view().approvals[0];
  assert.equal(card.sourceId, response.id);
  assert.equal(f.task().status, 'approval');
  assert.equal(f.pending().length, 0);
  f.restart();
  assert.deepEqual(f.c.tick(card.expiresAt), []);
  assert.equal(f.view().approvals[0].status, 'expired');
  const revision = f.task().revision;
  f.c.tick(card.expiresAt + 1);
  assert.equal(f.task().revision, revision);
  assert.throws(() => f.command('approval.decide', { approvalId: card.id, revision: card.revision, decision: 'approve' }), { status: 409 });
  assert.throws(() => f.act('approval.request', { text: '过期', expiresAt: Date.now() - 1 }), { status: 400 });
});

test('C28 R11 @我, pending, read and mute remain private, navigable and actionable after restart', t => {
  const f = setup(t);
  const normal = f.enqueue(f.scope, '普通公开消息', ['a']);
  const response = f.reply('a', '@我 请确认信息\n' + say('ask','不能派发',['c']));
  assert.equal(f.pending().length, 0);
  const item = f.c.inbox('owner').items[0];
  assert.equal(item.type, 'mention');
  assert.equal(item.sourceId, response.id);
  assert.equal(item.threadId, f.scope.threadId);
  assert.equal(f.c.inbox('reader').items.length, 0);
  assert.throws(() => f.command('inbox.read', { itemId: item.id }, f.other), { status: 404 });
  f.command('inbox.read', { itemId: item.id });
  f.command('inbox.mute', { muted: true });
  f.c.inform(f.scope, 'stop', '手动停止', normal.turnId);
  f.restart();
  assert.equal(f.view().muted, true);
  assert.equal(f.c.inbox('owner').items.at(-1).read, true);
  assert.equal(f.c.inbox('owner').items[0].muted, true);
  f.command('task.start', { ownerId: 'a', text: '接管' });
  const pending = f.c.inbox('owner').items.find(i => i.pending && i.taskId === f.task().id);
  assert.equal(pending.takeoverRevision, f.task().revision);
  f.act('task.takeover');
  assert.equal(f.task().ownerId, 'owner');
  assert.ok(f.notices.every(event => event.target === 'owner' || event.type === 'project.created' || event.type === 'thread.created'));
});


for (const [stage,placeholder] of [['design','填写设计交接内容'],['implement','填写实现交接内容'],
  ['review','填写评审证据'],['test','填写测试证据']]) {
  test('C19 a copied ' + stage + ' placeholder cannot substitute for real evidence', t => {
    const f = setup(t);
    f.command('workflow.start',workflow);
    const instructions = [['design','a','handoff','检查相等值'],['implement','b','handoff','比较 x 和 y'],
      ['review','c','pass','大于或等于分支返回 x'],['test','d','pass','两边等于 1 时返回 1']];
    for (const [step,id,action,text] of instructions) {
      const reply = f.reply(id,say(action,step === stage ? '  ' + placeholder + '  ' : text));
      if (step === stage) {
        assert.ok(reply.prompt.includes(placeholder));
        break;
      }
    }
    assert.equal(f.task().status,'blocked');
    assert.ok(f.task().ownerId);
    assert.equal(f.pending().length,0);
    assert.ok(f.task().actions.includes('task.resume'));
  });
}

test('C19 concrete findings mentioning a template word remain valid handoff evidence', t => {
  const f = setup(t);
  f.command('workflow.start',workflow);
  f.reply('a',say('handoff','比较两数并覆盖相等值'));
  f.reply('b',say('handoff','return x >= y ? x : y'));
  f.reply('c',say('pass','已填写评审证据，x=y 时走左分支'));
  f.reply('d',say('pass','输入 4 和 4 返回 4'));
  assert.equal(f.task().status,'completed');
});

test('C19 all four workflow prompts require a terminal directive with real evidence and explain outcomes', t => {
  const f = setup(t);
  f.command('workflow.start',workflow);
  const stages = [f.reply('a',say('handoff','覆盖验收边界')), f.reply('b',say('handoff','比较两个输入')),
    f.reply('c',say('pass','边界判断正确')), f.reply('d',say('pass','等值样例成功'))];
  for (const { prompt } of stages) {
    assert.match(prompt,/单独.*<council>/);
    assert.match(prompt,/口头结论.*不生效/);
    assert.match(prompt,/不得照抄.*占位/);
  }
  for (const { prompt } of stages.slice(0,2)) assert.match(prompt,/必须.*可读正文.*末行/);
  for (const { prompt } of stages.slice(2)) {
    assert.match(prompt,/按实际结果.*pass.*fail/);
    assert.match(prompt,/只输出一行.*<council>.*证据.*text/);
    assert.doesNotMatch(prompt,/必须先写可读正文/);
  }
  assert.equal(f.task().status,'completed');
});

test('C19 single-record review and test preserve separate members, decisions and evidence', t => {
  const f=setup(t);
  f.command('workflow.start',workflow);
  f.reply('a',say('handoff','输入 4 和 4'));
  f.reply('b',say('handoff','取 a >= b ? a : b'));
  f.reply('c','<council>{"action":"pass","text":"比较为真，返回左值 4"}</council>');
  assert.equal(f.task().stage,'test');
  assert.equal(f.task().status,'running');
  f.reply('d','<council>{"action":"fail","text":"相等值可通过，还缺逆序数据"}</council>');
  assert.equal(f.task().status,'blocked');
  assert.equal(f.task().ownerId,'c');
  assert.deepEqual(f.task().history.filter(e=>e.type==='response').slice(-2)
    .map(e=>[e.ownerId,e.action,e.text]),[['c','pass','比较为真，返回左值 4'],['d','fail','相等值可通过，还缺逆序数据']]);
  assert.equal(f.pending().length,0);
});

for (const stage of ['review','test']) {
  test('C19 a prose-only pass remains blocked in ' + stage, t => {
    const f = setup(t);
    f.command('workflow.start',workflow);
    f.reply('a',say('handoff','覆盖验收边界'));
    f.reply('b',say('handoff','比较两个输入'));
    if (stage === 'test') f.reply('c',say('pass','边界判断正确'));
    f.reply(stage === 'review' ? 'c' : 'd','结论 pass。实际输入 4 和 4，输出 4。全部样例通过。');
    assert.equal(f.task().status,'blocked');
    assert.equal(f.pending().length,0);
  });
}
