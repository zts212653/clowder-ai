import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createKernel } from '../src/kernel/index.mjs';

const cat = { id: 'cat', name: '灰', provider: 'example', carrier: 'cli', accountId: 'main' };
const lion = { ...cat, id: 'lion', name: '橘' };
const memberId = cat.id;
const denied = action => assert.throws(action, error => [400, 403, 404, 409].includes(error.status));
const select = messageId => ({ kind: 'message', messageId });

function fixture(t, invoke) {
  const calls = [];
  const k = createKernel({ dbPath: ':memory:', async invoke(args) {
    calls.push(args);
    if (invoke) return invoke(args);
    const token = args.text;
    args.onEvent({ type: 'tool.result', name: 'cli', result: 'CLI ' + token });
    return { text: 'answer ' + (token === 'hidden notice' ? '@我 ' : '') + token + '\n```js\nlet x = 1;\n```\n```md\nSECOND\n```',
      artifacts: [{ title: 'artifact ' + token, html: '<p>' + token + '</p>' }],
      sessionId: args.sessionId || 'NATIVE-BOUND-' + calls.length };
  } });
  t.after(() => k.close());
  const command = (type, data, actor = 'owner') => k.command(actor, { type, requestId: randomUUID(), ...data });
  const { teamId, threadId, projectId } = command('project.create', { name: 'A', members: [cat, lion] });
  const write = (type, data, actor) => command(type, { threadId, ...data }, actor);
  const read = (type, data, actor = 'owner') => k.archive(actor, threadId, { type, ...data });
  const view = (actor = 'owner', id = threadId) => k.snapshot(actor, id);
  const send = async (text, data) => {
    const receipt = write('message.send', { targets: [memberId], text, ...data });
    await setImmediate();
    return receipt;
  };
  return { k, calls, teamId, projectId, threadId, write, command, read, view, send };
}

test('C24 explicit private delivery never falls back, even on mention overrides and disabled targets', async t => {
  const f = fixture(t);
  f.write('member.disable', { memberId: 'lion' });
  for (const data of [
    { targets: ['lion'], privateTo: 'lion' }, { targets: ['cat'], privateTo: 'lion' },
    { privateTo: 'missing' }, { targets: ['cat'], privateTo: 'cat', text: '@all override' },
  ]) denied(() => f.write('message.send', { text: 'sensitive', ...data }));
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.view().messages, []);
});

test('C24 private text, metadata, tool events and artifacts stay out of reader and public context paths', async t => {
  const f = fixture(t);
  f.write('access.grant', { grantee: 'reader' });
  await f.send('public');
  const cursor = f.k.projection('reader').cursor;
  const { messageId, turnId } = await f.send('PVT-MARK', { privateTo: memberId });
  const answer = f.view().messages.at(-1);
  assert.equal(answer.privateTo, memberId);
  assert.equal(f.calls.at(-1).sessionId, undefined);
  assert.deepEqual(f.k.eventsSince('reader', cursor), []);
  assert.equal(f.k.projection('reader').cursor, cursor);
  assert.equal(f.view('reader').turns.some(turn => turn.id === turnId), false);
  const reader = [f.k.projection('reader', f.threadId), f.k.search('reader', f.threadId, 'PVT-MARK'),
    ...['search','export','replay'].map(type => f.read(type, { query: 'PVT-MARK' }, 'reader'))];
  for (const key of ['PVT-MARK', messageId, answer.id, turnId]) assert.ok(!JSON.stringify(reader).includes(key));
  for (const id of [messageId, answer.id]) {
    denied(() => f.read('locate', { messageId: id }, 'reader'));
    denied(() => f.read('selection', { items: [select(id)] }, 'reader'));
    denied(() => f.read('export', { items: [select(id)] }, 'reader'));
    denied(() => f.write('thread.branch', { name: 'leak', authorize: true, messageId: id }));
    denied(() => f.write('message.send', { text: 'x', references: [id], targets: [memberId] }));
    denied(() => f.write('message.send', { text: 'x', replyTo: id, privateTo: 'lion', targets: ['lion'] }));
  }
  assert.match(f.read('selection', { items: [select(messageId)] }).text, /PVT-MARK/);
  await f.send('private follow-up', { references: [messageId], privateTo: memberId });
  assert.equal(f.calls.at(-1).context.references[0].text, 'PVT-MARK');
  await f.send('public-again');
  assert.equal(f.calls.at(-1).sessionId, 'NATIVE-BOUND-1');
  f.write('member.update', { memberId, accountId: 'changed' });
  denied(() => f.write('message.send', { text: 'x', privateTo: memberId, targets: [memberId], references: [messageId] }));
  f.write('access.revoke', { grantee: 'reader' });
  for (const type of ['replay','export','search']) denied(() => f.read(type, { query: 'public' }, 'reader'));
});

test('C25 session IDs resolve only through an actual current binding and its exact identity', async t => {
  const f = fixture(t);
  denied(() => f.write('session.import', { memberId }));
  await f.send('history');
  const { chainId } = f.write('session.import', { memberId });
  assert.ok(chainId && !chainId.includes('NATIVE'));
  assert.equal(f.view().sessions.find(entry => entry.chainId === chainId).imported, true);
  assert.doesNotMatch(JSON.stringify(f.view()), /NATIVE-BOUND/);
  f.write('access.grant', { grantee: 'reader' });
  assert.equal(f.view('reader').sessions, undefined);
  const recover = (extra, actor) => f.write('session.recover', { memberId, chainId, ...extra }, actor);
  denied(() => recover({}, 'reader'));
  denied(() => recover({ memberId: 'lion' }));
  denied(() => recover({ chainId: 'NATIVE-BOUND-1' }));
  denied(() => recover({ sessionId: 'forged' }));
  const foreign = f.command('project.create', { name: 'A', members: [cat] }, 'other');
  const sibling = f.command('thread.create', { name: 'B', projectId: f.projectId });
  const outside = f.command('project.create', { name: 'C', teamId: f.teamId });
  for (const scope of [foreign, sibling, outside]) denied(() => recover({ threadId: scope.threadId }));
  denied(() => recover({ threadId: foreign.threadId }, 'other'));
  for (const settings of [{ accountId: 'changed' }, { carrier: 'acp' }, { provider: 'other' }]) {
    f.write('member.update', { memberId, ...settings });
    assert.deepEqual(f.view().sessions, []);
    denied(() => recover());
    f.write('member.update', { memberId, ...cat });
  }
  f.write('member.disable', { memberId });
  denied(() => recover());
  f.write('member.restore', { memberId });
  f.write('session.compress', { memberId });
  await f.send('after compression');
  assert.equal(f.calls.at(-1).sessionId, undefined);
  assert.match(JSON.stringify(f.calls.at(-1).context), /history/);
  assert.equal(f.view().sessions.length, 2);
  recover();
  await f.send('recover');
  assert.equal(f.calls.at(-1).sessionId, 'NATIVE-BOUND-1');
  f.write('project.unlink', {});
  denied(() => recover());
  denied(() => f.read('export'));
});

test('C25 handoff requires a live approval, excludes private history and rechecks both bindings', async t => {
  const f = fixture(t);
  await f.send('public source');
  await f.send('PVT-MARK', { privateTo: memberId });
  const propose = () => f.write('handoff.propose', { memberId, targetMemberId: 'lion' });
  const stale = propose();
  f.write('member.update', { memberId, accountId: 'new' });
  denied(() => f.write('handoff.approve', { handoffId: stale.handoffId }));
  f.write('member.update', { memberId, accountId: cat.accountId });
  f.write('handoff.reject', { handoffId: stale.handoffId });
  denied(() => f.write('handoff.approve', { handoffId: stale.handoffId }));
  const { handoffId } = propose();
  await f.send('before', { targets: ['lion'] });
  assert.doesNotMatch(JSON.stringify(f.calls.at(-1).context), /public source/);
  f.write('handoff.approve', { handoffId });
  denied(() => f.write('handoff.approve', { handoffId }));
  await f.send('after', { targets: ['lion'] });
  assert.equal(f.calls.at(-1).sessionId, undefined);
  assert.match(JSON.stringify(f.calls.at(-1).context), /public source/);
  assert.doesNotMatch(JSON.stringify([f.calls.at(-1).context, f.view().summaries]), /PVT-MARK|NATIVE-BOUND/);
});

test('C26 one server-side package for message, CLI excerpt and rich block rejects forged or mixed origins', async t => {
  const f = fixture(t);
  const { messageId } = await f.send('first');
  const response = f.view().messages.at(-1);
  const code = response.blocks.find(row => row.text.includes('let x'));
  const artifact = response.blocks.find(row => row.text.includes('<p>'));
  const cli = { kind: 'cli', seq: response.events.find(row => row.type === 'tool.result').seq, messageId: response.id };
  const block = { kind: 'block', blockId: code.id, messageId: response.id };
  const items = [select(messageId), cli, block, { ...block, blockId: artifact.id }];
  const selected = f.read('selection', { items });
  assert.deepEqual(f.read('export', { items }), selected);
  assert.deepEqual(selected.items.map(row => row.text.trim()), ['first', 'CLI first', 'let x = 1;', '<p>first</p>']);
  assert.ok(selected.items.every(item => item.threadId === f.threadId && item.messageId));
  assert.doesNotMatch(selected.text, /SECOND|NATIVE-BOUND/);
  f.write('access.grant', { grantee: 'reader' });
  denied(() => f.read('selection', { items }, 'reader'));
  const target = f.command('thread.create', { name: 'target', projectId: f.projectId });
  const cross = f.command('project.create', { name: 'different project', teamId: f.teamId });
  const forward = extra => f.write('message.forward', {
    items, targetThreadId: target.threadId, authorize: true, previewDigest: selected.digest, ...extra,
  });
  assert.throws(() => forward({ authorize: false }), { status: 403 });
  assert.throws(() => forward({ targetThreadId: cross.threadId }), { status: 403 });
  for (const fake of [{ ...cli, seq: -1 }, { ...block, blockId: 'fake' }, { ...block, messageId },
    { ...select(messageId), text: 'forged' }, select('unknown')]) {
    const mixed = [items[0], fake];
    denied(() => f.read('selection', { items: mixed }));
    denied(() => forward({ items: mixed }));
  }
  assert.equal(f.view('owner', target.threadId).messages.length, 0);
  const receipt = forward();
  const copy = f.view('owner', target.threadId).messages[0];
  assert.equal(copy.id, receipt.messageId);
  assert.equal(copy.text, selected.text);
  assert.equal(copy.origin[0].threadId, f.threadId);
  assert.equal(f.calls.length, 1);
  const secret = await f.send('private', { privateTo: memberId });
  assert.throws(() => forward({ items: [select(secret.messageId)] }), { status: 403 });
  const stop = f.write('note.save', { text: 'last included' });
  f.write('note.save', { text: 'TOO-LATE' });
  const branch = { messageId: stop.messageId, name: 'fork' };
  denied(() => f.write('thread.branch', branch));
  const { branchThreadId } = f.write('thread.branch', { ...branch, authorize: true });
  const fork = f.view('owner', branchThreadId);
  assert.match(JSON.stringify(fork.messages), /first/);
  assert.match(JSON.stringify(fork.messages), /last included/);
  assert.doesNotMatch(JSON.stringify(fork.messages), /TOO-LATE|private/);
  assert.deepEqual(fork.sessions, []);
  f.write('message.withdraw', { messageId });
  assert.deepEqual(f.view('owner', target.threadId).messages, []);
  assert.doesNotMatch(JSON.stringify(f.view('owner', branchThreadId).messages), /first/);
});

test('C26 forwarding is bound to the original preview even after a second tab changes the message', t => {
  const f = fixture(t);
  const { threadId: targetThreadId } = f.command('thread.create', { name: 'target', projectId: f.projectId });
  const { messageId } = f.write('note.save', { text: 'previewed' });
  const items = [select(messageId)];
  const preview = f.read('selection', { items });
  const send = previewDigest => f.write('message.forward', { items, targetThreadId, authorize: true, previewDigest });
  f.write('message.edit', { messageId, text: 'changed elsewhere' });
  assert.throws(() => send(preview.digest), { status: 409 });
  assert.throws(() => send(), { status: 403 });
  assert.deepEqual(f.view('owner', targetThreadId).messages, []);
  const current = f.read('selection', { items });
  assert.notEqual(current.digest, preview.digest);
  send(current.digest);
  assert.equal(f.view('owner', targetThreadId).messages[0].text, current.text);
});

for (const relay of [false, true]) test('C26 queued and running ' + (relay ? 'relay' : 'direct') +
  ' retries hold the original source until completion', async t => {
  const occupied = Promise.withResolvers();
  const retry = Promise.withResolvers();
  let failed = false;
  const f = fixture(t, ({ member, text }) => {
    if (member.id === 'cat') return { text: 'relay answer' };
    if (text === 'occupied') return occupied.promise;
    if (failed) return retry.promise;
    failed = true;
    throw Error('first delivery failed');
  });
  const { turnId, messageId } = await f.send('original', { targets: relay ? ['cat', 'lion'] : ['lion'], relay });
  assert.equal(f.view().messages.at(-1).status, 'failed');
  const sourceId = relay ? f.view().messages.find(row => row.memberId === 'cat').id : messageId;
  await f.send('occupied', { targets: ['lion'] });
  const pending = f.write('turn.retry', { turnId, memberId: 'lion' });
  const message = id => f.view().messages.find(row => row.id === id);
  assert.deepEqual(f.view().queue.items.map(row => row.id), [pending.messageId]);
  const locked = () => {
    assert.throws(() => f.write('message.trash', { messageId: sourceId }), { status: 409 });
    assert.throws(() => f.write('message.edit', { messageId, text: 'replacement' }), { status: 409 });
    assert.throws(() => f.write('message.withdraw', { messageId }), { status: 409 });
    assert.equal(message(sourceId).canTrash, false);
    assert.equal(message(messageId).canEdit, false);
    assert.equal(message(messageId).canWithdraw, false);
  };
  locked();
  occupied.resolve({ text: 'finished' });
  await setImmediate();
  assert.equal(f.view().messages.at(-1).status, 'running');
  assert.match(f.calls.at(-1).text, relay ? /relay answer/ : /original/);
  locked();
  retry.resolve({ text: 'delivered' });
  await setImmediate();
  assert.equal(f.view().messages.at(-1).status, 'completed');
  assert.equal(message(messageId).canEdit, true);
  assert.equal(message(messageId).canWithdraw, true);
  assert.equal(message(sourceId).canTrash, true);
  f.write('message.trash', { messageId: sourceId });
});

test('C26 edits, tags, replay, withdrawal and trash obey visibility and cannot revive a withdrawn message', t => {
  const f = fixture(t);
  const { messageId } = f.write('note.save', { text: 'old 章' });
  const item = { messageId };
  f.write('message.tag', { ...item, tags: ['重点','重点'] });
  f.write('message.edit', { ...item, text: '修改后 café' });
  assert.equal(f.read('search', { query: 'old' }).messages.length, 0);
  assert.deepEqual(f.read('search', { tag: '重点' }).messages.map(m => m.id), [messageId]);
  assert.equal(f.read('search', { query: '修改后' }).messages[0].id, messageId);
  assert.equal(f.read('locate', item).message.text, '修改后 café');
  assert.equal(f.read('replay').messages[0].id, messageId);
  f.write('message.trash', item);
  assert.deepEqual(f.read('replay').messages, []);
  assert.equal(f.view().trash[0].id, messageId);
  denied(() => f.read('locate', item));
  denied(() => f.write('note.save', { text: 'x', references: [messageId] }));
  f.write('message.restore', item);
  assert.equal(f.read('replay').messages[0].text, '修改后 café');
  f.write('message.withdraw', item);
  denied(() => f.write('message.restore', item));
  denied(() => f.read('selection', { items: [select(messageId)] }));
  assert.deepEqual(f.read('search', { query: '修改后' }).messages, []);
  assert.deepEqual(f.k.search('owner', f.threadId, '修改后'), []);
  assert.doesNotMatch(JSON.stringify([f.view(), f.read('export'), f.read('replay')]), /修改后/);
});

test('C24 stale grants, delegated snapshots and a queued reference never reacquire private or withdrawn text', async t => {
  const f = fixture(t);
  f.write('access.grant', { grantee: 'reader' });
  const privateInput = { text: 'legacy sensitive', targets: [memberId], privateTo: memberId };
  f.k.send('owner', f.threadId, privateInput);
  await setImmediate();
  assert.equal(f.view().messages[0].privateTo, memberId);
  assert.doesNotMatch(JSON.stringify([f.k.publicSnapshot('owner', f.threadId),
    f.k.projection('owner', f.threadId, true), f.view('reader')]), /legacy sensitive/);
  const { messageId } = f.write('note.save', { text: 'withdrawn source' });
  assert.match(f.read('export', { items: [select(messageId)] }, 'reader').text, /withdrawn source/);
  f.write('access.revoke', { grantee: 'reader' });
  denied(() => f.read('export', { items: [select(messageId)] }, 'reader'));
  f.write('message.send', { text: 'first', targets: [memberId] });
  f.write('message.send', { text: 'queued', targets: [memberId], references: [messageId] });
  f.write('message.withdraw', { messageId });
  await setImmediate();
  assert.deepEqual(f.calls.map(row => row.text), ['legacy sensitive','first']);
  assert.equal(f.view().messages.at(-1).status, 'failed');
});

test('C25 branch starts a fresh member-scoped session through the selected public message only', async t => {
  const f = fixture(t);
  await f.send('cat branch input');
  await f.send('lion branch input', { targets: ['lion'] });
  await f.send('private branch input', { privateTo: memberId });
  const end = f.write('note.save', { text: 'boundary' });
  await f.send('outside boundary');
  const { branchThreadId } = f.write('thread.branch', { authorize: true, name: 'branch', messageId: end.messageId });
  await f.send('new conversation', { threadId: branchThreadId });
  const first = f.calls.at(-1);
  assert.equal(first.sessionId, undefined);
  assert.match(first.context.resume, /cat branch input/);
  assert.doesNotMatch(first.context.resume, /lion branch input|private branch input|outside boundary/);
  await f.send('continue', { threadId: branchThreadId });
  assert.ok(f.calls.at(-1).sessionId);
  assert.equal(f.calls.at(-1).context.resume, undefined);
  f.write('member.update', { memberId: 'lion', accountId: 'different' });
  await f.send('fresh', { threadId: branchThreadId, targets: ['lion'] });
  assert.equal(f.calls.at(-1).context.resume, undefined);
});

test('C25 stale target binding and withdrawn sources invalidate a pending or approved handoff', async t => {
  const f = fixture(t);
  const original = await f.send('gone on withdrawal');
  const { handoffId } = f.write('handoff.propose', { memberId, targetMemberId: 'lion' });
  f.write('member.update', { memberId: 'lion', carrier: 'acp' });
  denied(() => f.write('handoff.approve', { handoffId }));
  f.write('member.update', { memberId: 'lion', carrier: 'cli' });
  f.write('handoff.approve', { handoffId });
  f.write('message.withdraw', { messageId: original.messageId });
  assert.deepEqual(f.view().summaries, []);
  await f.send('resume', { targets: ['lion'] });
  assert.equal(f.calls.at(-1).context.resume, undefined);
});

test('C26 select a precise CLI answer range without tool output or client-provided replacement text', async t => {
  const f = fixture(t);
  const first = await f.send('before 🔎visible after');
  const response = f.view().messages.at(-1);
  const start = response.text.indexOf('🔎');
  const end = start + '🔎visible'.length;
  const cli = { messageId: response.id, kind: 'cli', start, end };
  const result = f.read('selection', { items: [cli] });
  assert.deepEqual(f.read('export', { items: [cli] }), result);
  assert.equal(result.items[0].text, '🔎visible');
  assert.doesNotMatch(result.text, /before|after/);
  for (const extra of [{ start: -1 }, { start: start + 1 }, { end: start }, { end: response.text.length + 1 },
    { seq: 1 }, { text: 'forged' }, { messageId: first.messageId }]) {
    denied(() => f.read('selection', { items: [{ ...cli, ...extra }] }));
  }
  f.write('access.grant', { grantee: 'reader' });
  denied(() => f.read('selection', { items: [cli] }, 'reader'));
  const target = f.command('thread.create', { name: 'other', projectId: f.projectId });
  f.write('message.forward', { targetThreadId: target.threadId, authorize: true, items: [cli], previewDigest: result.digest });
  const copy = f.view('owner', target.threadId).messages[0];
  assert.equal(copy.text, result.text);
  assert.deepEqual(copy.origin[0], { ...cli, threadId: f.threadId });
});

test('C24 identity unlink and team disable remove reader and session authority without discarding history', async t => {
  const f = fixture(t);
  const { messageId } = await f.send('visible to viewer');
  const personal = f.command('project.create', { name: 'viewer project' }, 'viewer');
  f.write('access.grant', { grantee: 'viewer' });
  const items = [select(messageId)];
  assert.equal(f.read('export', { items }, 'viewer').items.length, 1);
  f.command('identity.unlink', { threadId: personal.threadId }, 'viewer');
  denied(() => f.read('export', { items }, 'viewer'));
  denied(() => f.write('access.grant', { grantee: 'viewer' }));
  f.write('access.grant', { grantee: 'reader' });
  const { chainId } = f.write('session.import', { memberId });
  f.write('team.disable');
  assert.deepEqual(f.view().sessions, []);
  for (const actor of ['reader','owner']) denied(() => f.read('export', { items }, actor));
  denied(() => f.write('session.recover', { memberId, chainId }));
  f.write('team.restore');
  assert.equal(f.view().sessions[0].chainId, chainId);
  denied(() => f.read('selection', { items }, 'reader'));
  assert.equal(f.read('locate', { messageId }).message.text, 'visible to viewer');
});

test('C24 a private mention stays out of inbox, public summaries and reader event replay', async t => {
  const f = fixture(t);
  f.write('access.grant', { grantee: 'reader' });
  const cursor = f.k.projection('reader').cursor;
  await f.send('hidden notice', { privateTo: memberId, targets: [memberId] });
  const projection = f.k.projection('owner', f.threadId);
  assert.doesNotMatch(JSON.stringify([projection.inbox, projection.projects, projection.thread.summaries]), /hidden notice/);
  assert.deepEqual(f.k.eventsSince('reader', cursor), []);
  assert.deepEqual(f.view().sessions, []);
  denied(() => f.write('session.import', { memberId }));
  denied(() => f.write('session.compress', { memberId }));
  denied(() => f.write('handoff.propose', { memberId, targetMemberId: 'lion' }));
});

test('C26 unlinking a source invalidates a recipient-only projection without disclosing the source thread', t => {
  const f = fixture(t);
  const { messageId } = f.write('note.save', { text: 'remove me' });
  const target = f.command('thread.create', { projectId: f.projectId, name: 'target' });
  const items = [select(messageId)];
  const previewDigest = f.read('selection', { items }).digest;
  f.write('message.forward', { authorize: true, targetThreadId: target.threadId, items, previewDigest });
  f.write('access.grant', { threadId: target.threadId, grantee: 'viewer' });
  const cursor = f.k.projection('viewer').cursor;
  assert.match(JSON.stringify(f.view('viewer', target.threadId)), /remove me/);
  f.write('thread.unlink', {});
  const replay = f.k.eventsSince('viewer', cursor);
  assert.ok(replay.some(event => event.threadId === target.threadId));
  assert.doesNotMatch(JSON.stringify(replay), new RegExp(f.threadId + '|remove me'));
  assert.deepEqual(f.view('viewer', target.threadId).messages, []);
});
