import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createArchive, initArchive } from '../src/kernel/archive.mjs';
import { createBindings } from '../src/kernel/bindings.mjs';
import { createProjections } from '../src/kernel/projections.mjs';
import { initCouncil } from '../src/kernel/council-ledger.mjs';
import { initialize } from '../src/kernel/schema.mjs';

const a = { id: 'cat', name: '灰', provider: 'example', carrier: 'cli', accountId: 'main' };
const b = { ...a, id: 'lion', name: '橘' };

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  initialize(db);
  const sql = {
    get: (query, ...args) => db.prepare(query).get(...args),
    all: (query, ...args) => db.prepare(query).all(...args),
    run: (query, ...args) => db.prepare(query).run(...args),
  };
  const events = [];
  const notify = (scope, type, target) => events.push({ threadId: scope.threadId, type, target });
  const { createSpace, change } = createBindings(sql, notify);
  const { members, threadFor } = createProjections(sql, 32);
  const project = createSpace('owner', { type: 'project.create', name: 'test', members: [a,b] });
  const scope = threadFor('owner', project.threadId, 'write');
  const key = ['owner', project.teamId, project.projectId, project.threadId, 'cat', 'example', 'cli', 'main'];
  sql.run('INSERT INTO native_sessions VALUES (?,?,?,?,?,?,?,?,?)', ...key, 'existing-native-id');
  initArchive(db);
  initArchive(db);
  initCouncil(db);
  function enqueue(scope, text, targets) {
    const turnId = randomUUID();
    const messageId = randomUUID();
    sql.run('INSERT INTO turns VALUES (?,?,?,?,0,NULL)', turnId, scope.teamId, scope.threadId, JSON.stringify(targets));
    sql.run("INSERT INTO messages VALUES (?,?,?,?,?,'user',NULL,NULL,?,'delivered',NULL)",
      messageId, scope.teamId, scope.threadId, turnId, Date.now(), text);
    return { turnId, messageId };
  }
  const archive = createArchive({ ...sql, threadFor, members, notify, createSpace, enqueue });
  const execute = (scope, type, args) => {
    db.exec('BEGIN');
    try {
      const result = archive.command(scope, { type, ...args });
      db.exec('COMMIT');
      return result;
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
    }
  };
  const sibling = () => threadFor('owner', createSpace('owner', {
    type: 'thread.create', projectId: scope.projectId, name: 'sibling',
  }).threadId, 'write');
  const packet = (scope, userId = 'owner') => archive.read(userId, scope.threadId, { type: 'export' });
  return { archive, scope, sql, key, events, execute, enqueue, change, sibling, packet };
}

test('C25 existing local session migration is repeatable and cannot acquire a second identity', t => {
  const { scope, archive, key, execute, sql, change } = setup(t);
  const before = archive.snapshot(scope);
  assert.equal(before.sessions.length, 1);
  const [initial] = before.sessions;
  assert.ok(initial.current);
  assert.equal(initial.imported, false);
  assert.equal(execute(scope, 'session.import', { memberId: 'cat' }).chainId, initial.chainId);
  sql.run('UPDATE native_sessions SET sessionId=? WHERE threadId=?', 'bound-now', scope.threadId);
  const turn = randomUUID();
  sql.run('INSERT INTO turns VALUES (?,?,?,?,0,NULL)', turn, scope.teamId, scope.threadId, '["cat"]');
  sql.run("INSERT INTO messages VALUES ('answer',?,?,?,1,'assistant','cat',NULL,'ok','completed',NULL)",
    scope.teamId, scope.threadId, turn);
  archive.recordSession('answer', key, 'bound-now');
  execute(scope, 'session.import', { memberId: 'cat' });
  const [first, second] = archive.snapshot(scope).sessions;
  assert.equal(first.current, false);
  assert.equal(second.current, true);
  assert.deepEqual(second.messageIds, ['answer']);
  assert.equal(second.previousId, initial.chainId);
  assert.doesNotMatch(JSON.stringify([first, second]), /existing-native-id|bound-now/);
  const recover = { memberId: 'cat', chainId: first.chainId };
  change(scope, { type: 'member.update', memberId: 'cat', carrier: 'acp' });
  assert.throws(() => execute(scope, 'session.recover', recover), { status: 403 });
  change(scope, { type: 'member.update', memberId: 'cat', carrier: 'cli' });
  execute(scope, 'session.recover', recover);
  assert.equal(sql.get('SELECT sessionId FROM native_sessions').sessionId, 'existing-native-id');
  assert.deepEqual(sql.all('PRAGMA foreign_key_check'), []);
});

test('C24 wrong target, inactive binding and changed carrier cannot use a private reference', t => {
  const { scope, archive, enqueue, execute, change, packet, events } = setup(t);
  const { turnId, messageId } = enqueue(scope, 'do not share', ['cat']);
  assert.throws(() => archive.markPrivate(scope, turnId, 'lion'), { status: 403 });
  archive.markPrivate(scope, turnId, 'cat');
  assert.equal(archive.isPrivate(turnId), true);
  change(scope, { type: 'access.grant', grantee: 'viewer' });
  assert.deepEqual(packet(scope, 'viewer').items, []);
  archive.validateSource(scope, messageId, 'cat');
  for (const privateTo of [undefined, 'lion']) {
    assert.throws(() => archive.validateSource(scope, messageId, privateTo), { status: 403 });
  }
  change(scope, { type: 'member.update', memberId: 'cat', carrier: 'acp' });
  assert.throws(() => archive.validateSource(scope, messageId, 'cat'), { status: 403 });
  change(scope, { type: 'member.disable', memberId: 'cat' });
  assert.throws(() => archive.validateSource(scope, messageId, 'cat'), { status: 403 });
  execute(scope, 'message.tag', { messageId, tags: ['sensitive'] });
  assert.equal(events.at(-1).target, 'owner');
  change(scope, { type: 'access.revoke', grantee: 'viewer' });
  assert.throws(() => packet(scope, 'viewer'), { status: 403 });
});

test('C26 linked copies are invalidated transitively, including trash and new grants', t => {
  const { scope, archive, enqueue, execute, sibling, packet, events, change, sql } = setup(t);
  const other = sibling();
  const third = sibling();
  const copy = (source, target, messageId) => {
    const items = [{ kind: 'message', messageId }];
    const previewDigest = archive.read('owner', source.threadId, { type: 'selection', items }).digest;
    return execute(source, 'message.forward', { authorize: true, items, targetThreadId: target.threadId, previewDigest });
  };
  const origin = enqueue(scope, 'must disappear', []);
  const next = copy(scope, other, origin.messageId);
  const last = copy(other, third, next.messageId);
  assert.match(packet(third).text, /must disappear/);
  execute(scope, 'message.trash', origin);
  assert.deepEqual(packet(third).items, []);
  assert.deepEqual(events.slice(-2).map(e => e.threadId).sort(), [other.threadId, third.threadId].sort());
  execute(scope, 'message.restore', origin);
  assert.match(packet(third).text, /must disappear/);
  execute(third, 'message.trash', last);
  execute(scope, 'message.edit', { messageId: origin.messageId, text: 'now visible' });
  assert.deepEqual(archive.snapshot(third).trash, []);
  assert.throws(() => execute(third, 'message.restore', last), { status: 409 });
  assert.deepEqual(packet(other).items, []);
  change(other, { type: 'access.grant', grantee: 'viewer' });
  assert.deepEqual(packet(other, 'viewer').items, []);
  copy(scope, other, origin.messageId);
  assert.match(packet(other, 'viewer').text, /now visible/);
  assert.doesNotMatch(JSON.stringify(packet(other, 'viewer')), new RegExp(scope.threadId));
  change(scope, { type: 'thread.unlink' });
  assert.deepEqual(packet(other, 'viewer').items, []);
  assert.deepEqual(sql.all('PRAGMA foreign_key_check'), []);
});

test('C25 unknown native IDs are never admitted by a session report alone', t => {
  const { archive, scope, sql, key, enqueue } = setup(t);
  const turn = enqueue(scope, 'origin', ['cat']);
  sql.run("INSERT INTO messages VALUES ('answer',?,?,?,1,'assistant','cat',?,'ok','completed',NULL)",
    scope.teamId, scope.threadId, turn.turnId, turn.messageId);
  archive.recordSession('answer', key, 'never-observed');
  assert.equal(archive.snapshot(scope).sessions.length, 1);
  assert.equal(sql.get("SELECT count(*) AS n FROM archive_responses WHERE messageId='answer'").n, 0);
});

test('C26 active responsibility keeps its source stable until the task ends', t => {
  const { archive, scope, sql, execute, enqueue } = setup(t);
  const source = enqueue(scope, 'source', []);
  sql.run("INSERT INTO council_tasks VALUES ('task',?,NULL,?)", scope.threadId, JSON.stringify({ status: 'waiting' }));
  sql.run("INSERT INTO council_turns VALUES (?,'task')", source.turnId);
  const [row] = archive.read('owner', scope.threadId, { type: 'replay' }).messages;
  assert.equal(row.canEdit, false);
  assert.equal(row.canWithdraw, false);
  assert.equal(row.canTrash, false);
  execute(scope, 'message.tag', { ...source, tags: ['later'] });
  for (const type of ['message.edit','message.withdraw','message.trash']) {
    assert.throws(() => execute(scope, type, { ...source, text: 'replacement' }));
  }
  sql.run("UPDATE council_tasks SET body=? WHERE id='task'", JSON.stringify({ status: 'completed' }));
  execute(scope, 'message.withdraw', source);
  assert.deepEqual(archive.read('owner', scope.threadId, { type: 'replay' }).messages, []);
});
