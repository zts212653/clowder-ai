import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createKernel } from '../src/kernel/index.mjs';

const team = { name: '协作', members: [
  { id: 'alpha', name: '甲', provider: 'fixture' },
  { id: 'beta', name: '乙', provider: 'fixture' },
] };
const fresh = () => join(mkdtempSync(join(process.env.TEMP, 'kernel-m1-')), 'ledger.sqlite');

function setup(t, invoke, timeoutMs) {
  const dbPath = fresh();
  const kernel = createKernel({ dbPath, invoke, timeoutMs });
  const { id } = kernel.createTeam('owner', team);
  const observer = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => {
    observer.close();
    kernel.close();
  });
  return { kernel, id, observer, current: () => kernel.snapshot('owner', id) };
}

test('F02: one source, independent results, retry creates a new dispatch for the failed member only', async t => {
  const calls = [];
  const { kernel, id, current, observer } = setup(t, async args => {
    calls.push(args.member.id);
    if (args.member.id === 'beta' && calls.length === 2) throw new Error('injected provider refusal');
    return { text: args.text + '/' + args.member.id, sessionId: 'private-' + args.member.id };
  });
  kernel.send('owner', id, { text: 'hello', targets: ['alpha', 'beta'] });
  await t.waitFor(() => assert.equal(current().turns[0].status, 'partial'));
  const { messages, turns } = current();
  assert.deepEqual(calls, ['alpha', 'beta']);
  assert.equal(messages.length, 3);
  assert.equal(messages[0].role, 'user');
  assert.deepEqual(messages.slice(1).map(m => m.sourceId), [messages[0].id, messages[0].id]);
  assert.deepEqual(turns[0].targets.map(r => r.status), ['completed', 'failed']);
  assert.equal(turns[0].targets[1].error, 'injected provider refusal');
  assert.equal(observer.prepare('SELECT count(*) n FROM queue').get().n, 0);
  assert.throws(() => kernel.retry('owner', id, turns[0].id, 'alpha'), { status: 409 });
  kernel.retry('owner', id, turns[0].id, 'beta');
  await t.waitFor(() => assert.equal(current().turns[1].status, 'completed'));
  assert.deepEqual(calls, ['alpha', 'beta', 'beta']);
  assert.deepEqual(current().messages.slice(0, 3), messages);
  assert.notEqual(current().messages.at(-1).sourceId, messages[0].id);
  assert.equal(current().turns[1].retryOf, turns[0].id);
  assert.throws(() => kernel.retry('owner', id, turns[0].id, 'beta'), { status: 409 });
});

for (const terminal of ['timed_out', 'canceled']) {
  test('F03: partial then ' + terminal + ', no late text, session, artifact or relay', async t => {
    const task = Promise.withResolvers();
    const calls = [];
    const { kernel, id, current, observer } = setup(t, args => {
      calls.push(args);
      args.onDelta('partial');
      return task.promise;
    }, terminal === 'timed_out' ? 60 : 10_000);
    kernel.send('owner', id, { text: 'run', relay: true });
    await t.waitFor(() => assert.equal(current().messages.at(-1).text, 'partial'));
    if (terminal === 'canceled') kernel.stop('owner', id);
    await t.waitFor(() => assert.equal(current().messages.at(-1).status, terminal));
    assert.equal(calls[0].signal.aborted, true);
    const before = current();
    const events = kernel.eventsSince('owner');
    calls[0].onDelta('late');
    task.resolve({ text: 'late', sessionId: 'stale', artifacts: [{ title: 'late', html: '<h1>late</h1>' }] });
    await setImmediate();
    assert.deepEqual(current(), before);
    assert.deepEqual(kernel.eventsSince('owner'), events);
    assert.equal(calls.length, 1);
    assert.equal(observer.prepare("SELECT m.id,s.sessionId FROM members m LEFT JOIN native_sessions s ON s.teamId=m.teamId AND s.memberId=m.id WHERE m.id='alpha'").get().sessionId, null);
    assert.equal(observer.prepare('SELECT count(*) n FROM queue').get().n, 0);
    assert.equal(current().messages.at(-1).text, 'partial');
  });
}

test('F04: an unrelated owner cannot read, write, cancel, retry, claim session id or replay events', async t => {
  const calls = [];
  const { kernel, id, current } = setup(t, async args => {
    calls.push(args);
    return { text: args.text, sessionId: 'private' };
  });
  kernel.send('owner', id, { text: 'owner-secret', targets: ['alpha'], sessionId: 'injected' });
  await t.waitFor(() => assert.equal(current().turns[0].status, 'completed'));
  const before = current();
  assert.equal(calls[0].sessionId, undefined);
  assert.equal(JSON.stringify(before).includes('private'), false);
  assert.deepEqual(kernel.listTeams('other'), []);
  assert.deepEqual(kernel.eventsSince('other'), []);
  assert.throws(() => kernel.snapshot('other', id), { status: 403 });
  assert.throws(() => kernel.send('other', id, { text: 'foreign' }), { status: 403 });
  assert.throws(() => kernel.stop('other', id), { status: 403 });
  assert.throws(() => kernel.retry('other', id, before.turns[0].id, 'alpha'), { status: 403 });
  assert.deepEqual(current(), before);
  const another = kernel.createTeam('other', team);
  kernel.send('other', another.id, { text: 'new-owner', targets: ['alpha'], sessionId: 'private' });
  await t.waitFor(() => assert.equal(calls.length, 2));
  assert.equal(calls[1].sessionId, undefined);
  assert.equal(calls[1].userId, 'other');
  assert.equal(calls[1].teamId, another.id);
});

test('invalid path-like identities and mixed invalid targets never enter the ledger', t => {
  const { kernel, id, current } = setup(t, () => assert.fail('unexpected invocation'));
  for (const bad of ['../escape', '..\\x', 'C:drive', 'NUL', 'a.', ' ', 'CON.log']) {
    assert.throws(() => kernel.createTeam('owner', { name: 'x', members: [{ ...team.members[0], id: bad }] }), { status: 400 });
  }
  for (const targets of [['alpha', 'stranger'], ['alpha', 'alpha'], [], 'alpha']) {
    assert.throws(() => kernel.send('owner', id, { text: 'bad', targets }), { status: 400 });
  }
  assert.deepEqual(current().turns, []);
  assert.equal(kernel.eventsSince('owner').length, 1);
});

test('an idle sibling advances past a busy member while FIFO is preserved per member', async t => {
  const hold = Promise.withResolvers();
  const calls = [];
  const { kernel, id, current, observer } = setup(t, async args => {
    calls.push(args.member.id + ':' + args.text);
    if (args.text === 'first') await hold.promise;
    return { text: 'done' };
  });
  kernel.send('owner', id, { text: 'first', targets: ['alpha'] });
  kernel.send('owner', id, { text: 'both' });
  kernel.send('owner', id, { text: 'last' });
  await t.waitFor(() => assert.deepEqual(calls, ['alpha:first', 'beta:both', 'beta:last']));
  assert.deepEqual(observer.prepare('SELECT targets FROM queue ORDER BY rowid').all().map(r => JSON.parse(r.targets)),
    [['alpha'], ['alpha']]);
  hold.resolve();
  await t.waitFor(() => assert.ok(current().turns.every(row => row.status === 'completed')));
  assert.deepEqual(calls.slice(3), ['alpha:both', 'alpha:last']);
  assert.equal(observer.prepare('SELECT count(*) n FROM queue').get().n, 0);
});

test('A2A passes actual predecessor output and the original trigger, then atomically publishes HTML with session', async t => {
  const calls = [];
  const { kernel, id, current, observer } = setup(t, async args => {
    calls.push(args);
    return args.member.id === 'alpha'
      ? { text: 'first actual answer' }
      : { text: '作品\n```html\n<title>示例</title><p>marker</p>\n```', sessionId: 'session-beta' };
  });
  const published = [];
  kernel.onEvent(() => {
    const row = observer.prepare(`SELECT m.status,u.sessionId,a.html FROM artifacts a JOIN messages m ON m.id=a.messageId
      JOIN native_sessions u ON u.threadId=m.threadId AND u.memberId=m.memberId`).get();
    if (row) published.push({ ...row });
  });
  kernel.send('owner', id, { text: '/example relay', relay: true });
  await t.waitFor(() => assert.equal(current().turns[0].status, 'completed'));
  const { messages, artifacts } = current();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].originTriggerMessageId, messages[0].id);
  assert.ok(calls[1].text.includes('/example relay'));
  assert.ok(calls[1].text.includes('first actual answer'));
  assert.equal(messages[2].sourceId, messages[1].id);
  assert.equal(artifacts[0].messageId, messages[2].id);
  assert.equal(artifacts[0].title, '示例');
  assert.deepEqual(published, [{ status: 'completed', sessionId: 'session-beta', html: '<title>示例</title><p>marker</p>' }]);
});

test('crash during an answer: preserve partial output, resume pending only, retain the actual session', async t => {
  const dbPath = fresh();
  const url = new URL('../src/kernel/index.mjs', import.meta.url);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createKernel } from '${url}';
    import { setImmediate } from 'node:timers/promises';
    const kernel = createKernel({
      dbPath: process.argv[1],
      invoke: async args => {
        if (args.text === 'first') return {text:'first answer',sessionId:'original-session'};
        args.onDelta('partial answer');
        return new Promise(() => {});
      },
    });
    const { id } = kernel.createTeam('owner', JSON.parse(process.argv[2]));
    const send = text => kernel.send('owner', id, { text, targets:['alpha'] });
    send('first');
    await setImmediate();
    send('interrupted');
    const before = send('pending');
    process.send({ id, before, cursor: kernel.eventsSince('owner').at(-1).id });
  `, dbPath, JSON.stringify(team)], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
  t.diagnostic('child writer PID ' + child.pid + ' database ' + dbPath);
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const [receipt] = await Promise.race([once(child, 'message'), exited]);
  assert.ok(receipt?.before, 'writer exited before queue admission');
  const { id, before, cursor } = receipt;
  assert.deepEqual(before.turns.map(row => row.status), ['completed', 'running', 'queued']);
  assert.equal(before.messages.length, 4);
  assert.equal(before.messages.at(-1).text, 'partial answer');
  assert.equal(child.kill('SIGKILL'), true);
  assert.equal((await exited)[1], 'SIGKILL');
  const resumed = [];
  const kernel = createKernel({ dbPath, invoke: async args => {
    resumed.push([args.text, args.member.id, args.sessionId]);
    return { text: 'post-restart' };
  } });
  t.after(() => kernel.close());
  const current = () => kernel.snapshot('owner', id);
  assert.equal(current().messages.at(-1).status, 'interrupted');
  await t.waitFor(() => assert.equal(current().turns[2].status, 'completed'));
  assert.deepEqual(resumed, [['pending', 'alpha', 'original-session']]);
  assert.deepEqual(current().turns.map(row => row.status), ['completed', 'interrupted', 'completed']);
  assert.equal(current().messages[3].text, 'partial answer');
  assert.equal(current().messages[3].id, before.messages[3].id);
  assert.deepEqual(kernel.eventsSince('owner', cursor).map(row => row.type),
    ['turn.interrupted', 'turn.dispatched', 'response.completed']);
});

test('relay retries keep model text out of user history and reference the same original trigger', async t => {
  const calls = [];
  const { kernel, id, current } = setup(t, async args => {
    calls.push(args);
    if (args.member.id === 'alpha') return { text: 'assistant-only /invented-command' };
    if (calls.length <= 3) throw new Error('injected second-member failure');
    return { text: 'done' };
  });
  kernel.send('owner', id, { text: 'real user command', relay: true });
  await t.waitFor(() => assert.equal(current().turns.at(-1).status, 'partial'));
  const original = current().messages[0];
  kernel.retry('owner', id, current().turns.at(-1).id, 'beta');
  await t.waitFor(() => assert.equal(current().turns.at(-1).status, 'failed'));
  kernel.retry('owner', id, current().turns.at(-1).id, 'beta');
  await t.waitFor(() => assert.equal(current().turns.at(-1).status, 'completed'));
  assert.equal(calls.length, 4);
  for (const attempt of calls.slice(1)) {
    assert.equal(attempt.member.id, 'beta');
    assert.ok(attempt.text.includes('assistant-only /invented-command'));
    assert.equal(attempt.originTriggerMessageId, original.id);
  }
  const users = current().messages.filter(row => row.role === 'user');
  assert.equal(users.length, 3);
  assert.ok(users.every(row => row.text === original.text));
});

test('D9: stop cancels pending relay and active siblings, preserving only independent queued user input', async t => {
  const task = Promise.withResolvers();
  const calls = [];
  const { kernel, id, current, observer } = setup(t, args => {
    calls.push(args.member.id + ':' + args.text.split('\n')[0]);
    if (args.text === 'active') return task.promise;
    return { text: 'reply to ' + args.text };
  });
  kernel.send('owner', id, { text: 'active', targets: ['alpha'] });
  kernel.send('owner', id, { text: 'relay', targets: ['beta', 'alpha'], relay: true });
  await t.waitFor(() => assert.equal(current().turns[1].targets[0].status, 'completed'));
  kernel.send('owner', id, { text: 'partial', targets: ['alpha', 'beta'] });
  await t.waitFor(() => assert.equal(current().turns[2].targets[1].status, 'completed'));
  kernel.send('owner', id, { text: 'independent', targets: ['alpha'] });
  assert.equal(observer.prepare('SELECT count(*) n FROM queue').get().n, 3);
  kernel.stop('owner', id);
  task.resolve({ text: 'late' });
  await setImmediate();
  assert.deepEqual(calls, ['alpha:active', 'beta:relay', 'beta:partial', 'alpha:independent']);
  assert.deepEqual(current().turns.map(row => row.status), ['canceled', 'partial', 'partial', 'completed']);
  assert.equal(current().turns[1].targets[1].status, 'canceled');
  assert.equal(current().turns[2].targets[0].status, 'canceled');
  assert.equal(observer.prepare('SELECT count(*) n FROM queue').get().n, 0);
});
