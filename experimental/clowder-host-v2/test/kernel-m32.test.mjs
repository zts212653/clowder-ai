import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createKernel } from '../src/kernel/index.mjs';

const cat = { id: 'cat', name: '阿白', aliases: ['白猫'], kind: '白色', group: '研究',
  provider: 'test', carrier: 'cli', accountId: 'first', model: 'm1', effort: 'low', description: 'writer' };
const second = { ...cat, id: 'lion', name: '小狮', aliases: ['狮猫'], accountId: 'second' };

function setup(t, invoke = async args => ({ text: args.member.id + ' replies' }), options = {}) {
  const dbPath = join(mkdtempSync(join(process.env.TEMP, 'kernel-m32-')), 'ledger.sqlite');
  let kernel = createKernel({ dbPath, invoke, ...options });
  t.after(() => kernel.close());
  const write = (type, args, actor = 'owner') => kernel.command(actor, { type, requestId: randomUUID(), ...args });
  const create = (members = [cat]) => write('project.create', { name: '同名', members });
  return {
    create, write, get k() { return kernel; },
    read: (threadId, userId = 'owner') => kernel.snapshot(userId, threadId),
    restart() { kernel.close(); kernel = createKernel({ dbPath, invoke, ...options }); },
  };
}

test('C10: member identity and original authors survive edits, disable, restore, F5 and team revocation', async t => {
  const f = setup(t);
  const { threadId, projectId } = f.create();
  const another = f.write('thread.create', { projectId, name: '另一个' });
  const { memberId } = f.write('member.add', { threadId, ...second, id: undefined });
  assert.equal(f.read(another.threadId).members.at(-1).id, memberId);
  f.write('message.send', { threadId, text: '@狮猫 hi' });
  await setImmediate();
  f.write('member.update', { threadId, memberId, name: '新称呼', kind: '橘色', description: 'read', aliases: ['花花'] });
  f.write('member.disable', { threadId, memberId });
  f.write('member.update', { threadId, memberId, group: '支持' });
  assert.deepEqual(f.read(threadId).members.map(m => m.id), ['cat']);
  assert.equal(f.read(threadId).roster[1].active, false);
  assert.throws(() => f.write('message.send', { threadId, text: '@花花 hi' }), { status: 400 });
  f.write('member.restore', { threadId, memberId });
  f.write('access.grant', { threadId, grantee: 'reader' });
  f.write('team.update', { threadId, name: '新团队' });
  f.write('project.update', { threadId, name: '新项目' });
  const disabled = { threadId, requestId: 'once' };
  const receipt = f.write('team.disable', disabled);
  assert.deepEqual(f.write('team.disable', disabled), receipt);
  assert.equal(f.read(threadId).teamActive, false);
  assert.throws(() => f.write('team.restore', { threadId }, 'reader'), { status: 403 });
  assert.throws(() => f.write('message.send', { threadId: another.threadId, text: 'blocked' }), { status: 403 });
  f.restart();
  f.write('team.restore', { threadId });
  assert.throws(() => f.read(threadId, 'reader'), { status: 403 });
  const view = f.read(threadId);
  assert.equal(view.teamName, '新团队');
  assert.equal(f.k.projection('owner').projects[0].name, '新项目');
  assert.equal(view.messages[1].memberName, '小狮');
  assert.equal(view.messages[1].memberId, memberId);
  assert.equal(view.members[1].name, '新称呼');
  assert.equal(view.members[1].kind, '橘色');
  assert.equal(view.members[1].description, 'read');
  assert.equal(view.members[1].group, '支持');
  assert.deepEqual(view.members[1].aliases, ['花花']);
  assert.deepEqual(f.k.routePreview('owner', { threadId, text: '@花花 hi' }).targets, [memberId]);
  f.write('team.unlink', { threadId });
  assert.throws(() => f.write('team.restore', { threadId }), { status: 403 });
});

test('C11: thread model and effort never alter defaults, retries cannot silently change account or model', async t => {
  const calls = [];
  const f = setup(t, async args => {
    calls.push(args);
    if (calls.length === 1) throw Error('quota exceeded');
    return { text: 'OK', model: 'actual', sessionId: 'native-' + args.threadId };
  });
  const first = f.create();
  const { threadId, projectId } = first;
  const other = f.write('thread.create', { projectId, name: '并行' });
  f.write('thread.member', { threadId, memberId: 'cat', model: 'm2', effort: 'high' });
  f.write('thread.member', { threadId: other.threadId, memberId: 'cat', effort: 'medium' });
  const { turnId } = f.write('message.send', { threadId, text: 'hello' });
  f.write('message.send', { threadId: other.threadId, text: 'hello' });
  assert.throws(() => f.write('member.update', { threadId, memberId: 'cat', accountId: 'new' }), { status: 409 });
  assert.throws(() => f.write('thread.member', { threadId, memberId: 'cat', model: 'new' }), { status: 409 });
  await setImmediate();
  assert.deepEqual(calls.map(call => [call.member.model, call.member.effort]), [['m2','high'], ['m1','medium']]);
  const retry = () => f.write('turn.retry', { threadId, turnId, memberId: 'cat' });
  f.write('member.update', { threadId, memberId: 'cat', accountId: 'new' });
  assert.throws(retry, { status: 409 });
  f.write('member.update', { threadId, memberId: 'cat', accountId: 'first' });
  f.write('thread.member', { threadId, memberId: 'cat', model: 'm3' });
  assert.throws(retry, { status: 409 });
  assert.equal(calls.length, 2);
  f.write('thread.member', { threadId, memberId: 'cat', model: 'm2' });
  retry();
  await setImmediate();
  const response = f.read(threadId).messages.at(-1);
  assert.equal(response.request.model, 'm2');
  assert.equal(response.model, 'actual');
  f.restart();
  f.write('message.send', { threadId, text: 'continue' });
  await setImmediate();
  assert.equal(calls.at(-1).sessionId, 'native-' + threadId);
  assert.equal(calls.at(-1).member.effort, 'high');
  assert.equal(f.read(threadId).roster[0].effort, 'low');
  f.write('thread.member', { threadId, memberId: 'cat', effort: null, model: null });
  assert.deepEqual(f.read(threadId).members[0].override, {});
  assert.equal(f.read(threadId).members[0].effort, 'low');
  assert.equal(f.read(other.threadId).members[0].effort, 'medium');
});

test('C12: navigation, read position and related proposals persist and acceptance is exactly once', async t => {
  const f = setup(t);
  const { threadId } = f.create();
  const changes = { name: 'A', group: '研发', tags: ['red', 'blue'], pinned: true, following: true, archived: true };
  f.write('message.send', { threadId, text: 'hi' });
  await setImmediate();
  f.write('thread.update', { threadId, ...changes });
  const nav = f.k.projection('owner').projects[0].threads[0];
  for (const [key, value] of Object.entries(changes)) assert.deepEqual(nav[key], value);
  assert.equal(nav.unread, 1);
  assert.ok(nav.updatedAt > 0);
  assert.equal(nav.preview, 'cat replies');
  f.write('thread.read', { threadId, position: 417, markRead: false });
  assert.equal(f.read(threadId).position, 417);
  assert.equal(f.read(threadId).unread, 1);
  assert.throws(() => f.write('thread.read', {threadId, position: 40, markRead: 'no'}), {status:400});
  f.write('thread.read', { threadId, position: 932 });
  f.write('thread.update', { threadId, archived: false });
  assert.equal(f.read(threadId).unread, 0);
  assert.equal(f.read(threadId).pinned, true);
  assert.throws(() => f.write('thread.update', { threadId, pinned: 0 }), { status: 400 });
  const propose = name => f.write('thread.propose', { threadId, name }).proposalId;
  const proposalId = propose('子线程');
  f.write('access.grant', { threadId, grantee: 'reader' });
  assert.throws(() => f.write('thread.accept', { threadId, proposalId }, 'reader'), { status: 403 });
  const first = f.write('thread.accept', { threadId, proposalId });
  const reject = propose('reject');
  f.write('thread.reject', { threadId, proposalId: reject });
  f.write('thread.withdraw', { threadId, proposalId: propose('withdraw') });
  assert.throws(() => f.write('thread.accept', { threadId, proposalId: reject }), { status: 409 });
  f.restart();
  assert.deepEqual(f.write('thread.accept', { threadId, proposalId }), first);
  assert.throws(() => f.write('thread.withdraw', { threadId, proposalId }), { status: 409 });
  assert.throws(() => f.write('thread.accept', { threadId: first.linkedThreadId, proposalId }), { status: 404 });
  assert.equal(f.k.projection('owner').projects[0].threads.length, 2);
  const view = f.read(threadId);
  assert.deepEqual(view.proposals.map(p => p.status), ['accepted', 'rejected', 'withdrawn']);
  assert.equal(view.position, 932);
  assert.equal(view.archived, false);
  assert.equal(view.unread, 0);
  assert.deepEqual(view.related, [{ id: first.linkedThreadId, name: '子线程' }]);
  assert.deepEqual(f.read(first.linkedThreadId).related, [{ id: threadId, name: 'A' }]);
  assert.equal(JSON.stringify(f.k.projection('reader', threadId)).includes(first.linkedThreadId), false);
});

test('C13: preview, @all, member tags, groups and explicit targets settle against one active roster', async t => {
  const calls = [];
  const f = setup(t, async args => { calls.push(args.member.id); return { text: 'seen' }; });
  const { threadId } = f.create([cat, second, { id: 'control', name: '工具', provider: 'test', carrier: 'mcp' }]);
  for (const [text, requested, expected] of [
    ['@all hi', ['cat'], ['cat','lion']],
    ['@研究 问题', [], ['cat','lion']],
    ['@狮猫，@cat hi', ['cat'], ['lion','cat']],
    ['@小狮 @lion hi', ['cat'], ['lion']],
    ['mail@example.org', ['cat'], ['cat']],
    ['成员明确选择', ['lion'], ['lion']],
  ]) {
    const input = { threadId, text, targets: requested };
    const route = f.k.routePreview('owner', input);
    assert.deepEqual(route.targets, expected);
    const start = calls.length;
    const receipt = f.write('message.send', input);
    await setImmediate();
    assert.deepEqual(receipt.targets, expected);
    assert.deepEqual(calls.slice(start), expected);
    assert.deepEqual(f.read(threadId).turns.at(-1).targets.map(m => m.memberId), expected);
  }
  const before = calls.length;
  f.write('note.save', { threadId, text: 'quote @all' });
  assert.equal(calls.length, before);
  assert.equal(f.read(threadId).messages.at(-1).mode, 'note');
  f.write('member.update', { threadId, memberId: 'lion', aliases: ['白猫'] });
  for (const text of ['@unknown', '@白猫', '@control']) {
    assert.throws(() => f.k.routePreview('owner', { threadId, text }), { status: 400 });
    assert.throws(() => f.write('message.send', { threadId, text }), { status: 400 });
  }
  assert.throws(() => f.k.routePreview('other', { threadId, text: '@all' }), { status: 403 });
  assert.equal(calls.length, before);
});

test('C13 C16 F04: drafts, attachments and same-thread sources survive restart and stay within their scope', async t => {
  const calls = [];
  const f = setup(t, async args => { calls.push(args); return { text: 'seen' }; });
  const { threadId, projectId, teamId } = f.create([cat, second]);
  const other = f.write('thread.create', { projectId, name: '独立' });
  const third = f.write('project.create', { teamId, name: '其他项目' });
  f.write('project.rules', { threadId, rules: 'rule private' });
  const note = f.write('note.save', { threadId, text: 'source' });
  const reply = f.write('note.save', { threadId, text: 'reply' });
  const attachments = [{ name: '中文.txt', type: 'text/plain', data: 'data:text/plain;base64,SGVsbG8=' }];
  const draft = { text: ' draft ', attachments, replyTo: reply.messageId, references: [note.messageId],
    mode: 'relay', relay: true, targets: ['lion','cat'] };
  f.write('draft.save', { threadId, ...draft });
  f.write('draft.save', { threadId: other.threadId, text: 'other', targets: ['cat'] });
  assert.throws(() => f.write('message.send', { threadId: other.threadId, ...draft }), { status: 403 });
  assert.throws(() => f.write('draft.save', { threadId: other.threadId, ...draft, replyTo: null }), { status: 403 });
  assert.throws(() => f.write('message.send', { threadId, ...draft, references: ['bogus'] }), { status: 403 });
  assert.throws(() => f.write('message.send', { threadId, ...draft, attachments: Array(9).fill(attachments[0]) }), { status: 400 });
  for (const change of [{ name: '../bad' }, { data: 'data:text/plain;base64,invalid' }, { type: 'image/png' }]) {
    assert.throws(() => f.write('message.send', { threadId, ...draft, attachments: [{ ...attachments[0], ...change }] }), { status: 400 });
  }
  const big = { ...attachments[0], data: 'data:text/plain;base64,' + Buffer.alloc(2 * 1024 * 1024).toString('base64') };
  assert.throws(() => f.write('message.send', { threadId, ...draft, attachments: [big, ...attachments] }), { status: 413 });
  assert.equal(calls.length, 0);
  f.write('access.grant', { threadId, grantee: 'reader' });
  f.restart();
  assert.deepEqual(f.read(threadId).draft, draft);
  assert.equal(f.read(other.threadId).draft.text, 'other');
  assert.equal(f.read(other.threadId).rules, 'rule private');
  assert.equal(f.read(third.threadId).rules, '');
  assert.doesNotMatch(JSON.stringify(f.k.projection('reader', threadId)), /draft|rule private|中文\.txt/);
  const sent = f.write('message.send', { threadId, ...draft });
  await setImmediate();
  assert.equal(f.read(threadId).draft, null);
  assert.equal(f.read(other.threadId).draft.text, 'other');
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.originTriggerMessageId, sent.messageId);
    assert.deepEqual(call.attachments, attachments);
    assert.deepEqual(call.context, { rules: 'rule private',
      replyTo: { id: reply.messageId, text: 'reply' }, references: [{ id: note.messageId, text: 'source' }] });
  }
  const message = f.read(threadId).messages.find(row => row.id === sent.messageId);
  assert.equal(message.mode, 'relay');
  assert.deepEqual(message.attachments, attachments);
  assert.deepEqual(message.references, [note.messageId]);
  assert.doesNotMatch(JSON.stringify(f.k.projection('reader', threadId)), /中文\.txt|rule private|first|second/);
});

test('C14: observable trace is contiguous after replay, private content stays hidden and late events stay dead', async t => {
  let active;
  const blocker = Promise.withResolvers();
  const f = setup(t, async args => {
    active = args;
    args.onEvent({ type: 'thinking', result: 'hidden-chain' });
    args.onEvent({ type: 'unrecognized', text: 'raw-payload' });
    args.onDelta('public ');
    args.onEvent({ type: 'tool.start', toolId: 'a', name: 'clock', arguments: 'sensitive' });
    args.onEvent({ type: 'tool.result', name: 'clock', toolId: 'a', result: 'date Bearer avoid-this', elapsedMs: 59 });
    args.onEvent({ type: 'context', result: '{"password":"hidden something sensitive","token":"avoid-this"}', usage: { contextTokens: 37, contextLimit: 1024, secret: 'avoid-this' }, truncated: true });
    args.onEvent({ type: 'delta', text: 'message' });
    if (args.text === 'stop') await blocker.promise;
    return { text: 'public message', model: 'served', sessionId: 'sensitive',
      usage: { inputTokens: 22, outputTokens: 8, totalTokens: 30, cost: 0.01, hidden: 'avoid-this' } };
  });
  const { threadId } = f.create();
  f.write('message.send', { threadId, text: 'start' });
  const cursor = f.k.projection('owner').cursor;
  assert.equal(f.read(threadId).messages[1].text, 'public message');
  await setImmediate();
  const message = f.read(threadId).messages[1];
  assert.deepEqual(message.events.map(e => e.seq), [1,2,3,4,5,6,7,8]);
  assert.equal(message.events[3].elapsedMs, 59);
  assert.equal(message.events[3].result, 'date Bearer [redacted]');
  assert.equal(message.events[4].truncated, true);
  assert.equal(message.usage.contextTokens, 37);
  assert.equal(message.usage.totalTokens, 30);
  assert.equal(message.usage.cost, 0.01);
  assert.equal(message.model, 'served');
  assert.doesNotMatch(JSON.stringify(message), /hidden-chain|avoid-this|raw-payload|sensitive/);
  f.restart();
  assert.deepEqual(f.read(threadId).messages[1], message);
  assert.deepEqual(f.k.eventsSince('owner', cursor).map(row => row.type), ['response.completed']);
  f.write('message.send', { threadId, text: 'stop' });
  f.write('turn.stop', { threadId });
  const canceled = f.read(threadId);
  active.onEvent({ type: 'tool.result', result: 'late' });
  active.onDelta('late');
  blocker.resolve();
  await setImmediate();
  assert.deepEqual(f.read(threadId), canceled);
  assert.equal(canceled.messages.at(-1).status, 'canceled');
});

test('C14 R03: configure shares the active writer, failed commits do not publish or discard a draft', t => {
  let sql;
  const f = setup(t, undefined, { configure(connection) {
    sql = connection;
    sql.db.exec(`CREATE TABLE host_stub (id TEXT PRIMARY KEY) STRICT;
      CREATE TRIGGER reject_attempt BEFORE INSERT ON command_receipts WHEN NEW.requestId='reject'
      BEGIN SELECT RAISE(ABORT,'out of space'); END;`);
    sql.run('INSERT INTO host_stub VALUES (?)', 'initialized');
  } });
  const { threadId } = f.create();
  assert.deepEqual(sql.all('SELECT id FROM host_stub'), [{ id: 'initialized' }]);
  assert.equal(sql.get('SELECT id FROM threads').id, threadId);
  f.write('draft.save', { threadId, text: 'keep' });
  const prior = f.k.projection('owner', threadId);
  assert.throws(() => f.write('message.send', { threadId, text: 'no', requestId: 'reject' }), /out of space/);
  assert.deepEqual(f.k.projection('owner', threadId), prior);
  for (const table of ['turns','messages','message_details','message_events','queue']) {
    assert.equal(sql.get('SELECT count(*) AS n FROM ' + table).n, 0);
  }
  assert.deepEqual(sql.all('PRAGMA foreign_key_check'), []);
});

test('C12 C13: a late sibling stays unread even when the quicker answer and its longer name were read', async t => {
  const wait = Promise.withResolvers();
  const f = setup(t, async ({ member }) => {
    if (member.id === 'cat') await wait.promise;
    return { text: 'from ' + member.name };
  });
  const { threadId } = f.create([{ ...cat, name: 'Open' }, { ...second, name: 'Open Code' }]);
  const preview = text => f.k.routePreview('owner', { threadId, text }).targets;
  assert.deepEqual(preview('@open code，hi'), ['lion']);
  assert.deepEqual(preview('@Open hi'), ['cat']);
  assert.deepEqual(preview('（@open code） @Open!'), ['lion','cat']);
  assert.throws(() => preview('@opener'), { status: 400 });
  f.write('message.send', { threadId, text: '@all hi' });
  await setImmediate();
  assert.equal(f.read(threadId).unread, 1);
  f.write('thread.read', { threadId });
  assert.equal(f.read(threadId).unread, 0);
  wait.resolve();
  await setImmediate();
  assert.equal(f.read(threadId).unread, 1);
  f.restart();
  assert.equal(f.read(threadId).unread, 1);
});

test('C13: retry after a failed relay preserves the user sources without copying assistant identity', async t => {
  const calls = [];
  const f = setup(t, async args => {
    calls.push(args);
    if (calls.length === 2) throw Error('denied');
    return { text: 'OK' };
  });
  const { threadId } = f.create([cat, second]);
  const ref = f.write('note.save', { threadId, text: 'reference' });
  const sent = f.write('message.send', { threadId, text: 'pass', mode: 'relay',
    targets: ['cat','lion'], references: [ref.messageId] });
  await setImmediate();
  const retry = f.write('turn.retry', { threadId, turnId: sent.turnId, memberId: 'lion' });
  await setImmediate();
  const message = f.read(threadId).messages.find(row => row.id === retry.messageId);
  assert.equal(message.role, 'user');
  assert.equal('memberName' in message, false);
  assert.deepEqual(message.references, [ref.messageId]);
  assert.deepEqual(calls[2].context.references, [{ id: ref.messageId, text: 'reference' }]);
  assert.equal(calls[2].originTriggerMessageId, sent.messageId);
});
