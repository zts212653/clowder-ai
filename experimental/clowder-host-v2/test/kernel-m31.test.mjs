import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createKernel } from '../src/kernel/index.mjs';

const fresh = () => join(mkdtempSync(join(process.env.TEMP, 'kernel-m31-')), 'ledger.sqlite');
const member = { id: 'cat', name: '猫', provider: 'fixture', carrier: 'cli', accountId: 'same' };
const write = (k, type, args, owner = 'alice') => k.command(owner, { type, requestId: randomUUID(), ...args });
const denied = fn => assert.throws(fn, { status: 403 });

test('C01 F04: explicit thread grant, restricted projection, live revocation and filtered replay', async t => {
  const k = createKernel({ dbPath: fresh(), invoke: async () => ({
    text: 'reply', sessionId: 'not-public', artifacts: [{ title: 'one', html: '<b>private</b>' }],
  }) });
  t.after(() => k.close());
  const { threadId, teamId, projectId } = write(k, 'project.create', { name: '同名', members: [member] });
  const second = write(k, 'thread.create', { projectId, name: '隔离' });
  const foreign = write(k, 'project.create', { name: '同名', members: [member] }, 'bob');
  const send = write(k, 'message.send', { threadId, text: 'secret' });
  await t.waitFor(() => assert.equal(k.snapshot('alice', threadId).artifacts.length, 1));
  const guest = () => k.projection('bob', threadId);
  denied(guest);
  denied(() => k.search('bob', threadId, 'secret'));
  denied(() => write(k, 'thread.create', { projectId, name: 'x' }, 'bob'));
  denied(() => write(k, 'project.create', { teamId, name: 'x' }, 'bob'));
  denied(() => write(k, 'message.send', { threadId: foreign.threadId, sourceId: send.messageId, text: 'x' }, 'bob'));
  denied(() => write(k, 'message.send', { threadId, projectId: foreign.projectId, text: 'x' }));
  assert.deepEqual(k.projection('bob').projects.map(row => row.id), [foreign.projectId]);
  assert.equal(k.eventsSince('bob').every(row => row.threadId === foreign.threadId), true);

  const observed = [];
  k.onEvent(event => { if (event.userId === 'bob') observed.push(event); });
  write(k, 'access.grant', { threadId, grantee: 'bob' });
  assert.equal(guest().thread.role, 'reader');
  assert.equal(guest().thread.artifacts[0].title, 'one');
  assert.equal(k.search('bob', threadId, 'secret')[0].id, send.messageId);
  assert.equal(JSON.stringify(guest()).includes('not-public'), false);
  assert.equal('accountId' in guest().thread.members[0], false);
  denied(() => k.snapshot('bob', second.threadId));
  denied(() => k.snapshot('bob', threadId, 'write'));
  denied(() => write(k, 'access.grant', { threadId, grantee: 'eve' }, 'bob'));
  denied(() => write(k, 'message.send', { threadId, text: 'overwrite' }, 'bob'));
  write(k, 'message.send', { threadId, text: 'shared', targets: [] });
  assert.deepEqual(observed.map(row => row.type), ['access.grant', 'message.saved']);
  const before = guest().cursor;
  write(k, 'access.revoke', { threadId, grantee: 'bob' });
  const reset = { id: k.projection('bob').cursor, userId: 'bob', type: 'projection.reset' };
  assert.deepEqual(observed.at(-1), reset);
  assert.deepEqual(k.eventsSince('bob', before), [reset]);
  assert.equal(k.eventsSince('bob').some(row => row.threadId === threadId), false);
  denied(guest);
  denied(() => k.search('bob', threadId, 'secret'));
  write(k, 'message.send', { threadId, text: 'hidden again', targets: [] });
  assert.equal(observed.length, 3);
  assert.deepEqual(k.eventsSince('bob', reset.id), []);
});

test('C02 R03: expired cursor, no duplicate sequence, no notification or receipt on rollback', t => {
  const dbPath = fresh();
  const setup = createKernel({ dbPath });
  const { threadId } = write(setup, 'project.create', { name: '断线' });
  setup.close();
  const fixture = new DatabaseSync(dbPath);
  fixture.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON command_receipts WHEN NEW.requestId='abort'
    BEGIN SELECT RAISE(ABORT,'storage full'); END`);
  fixture.close();
  const k = createKernel({ dbPath, replayLimit: 2 });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => { db.close(); k.close(); });
  const changes = [];
  k.onEvent(event => {
    assert.equal(db.prepare('SELECT count(*) n FROM events WHERE id=?').get(event.id).n, 1);
    changes.push(event);
  });
  const start = k.projection('alice', threadId);
  assert.throws(() => write(k, 'message.send', { threadId, requestId: 'abort', text: 'lost' }), /storage full/);
  assert.deepEqual(k.projection('alice', threadId), start);
  assert.equal(db.prepare('SELECT count(*) n FROM command_receipts').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM turns').get().n, 0);
  assert.equal(changes.length, 0);
  for (const text of ['1', '2', '3']) write(k, 'message.send', { threadId, text });
  const head = k.projection('alice', threadId);
  assert.deepEqual(head.thread.messages.map(row => row.text), ['1', '2', '3']);
  assert.deepEqual(k.eventsSince('alice', changes[0].id), changes.slice(1));
  assert.deepEqual(k.eventsSince('alice', head.cursor), []);
  const full = [{ id: head.cursor, userId: 'alice', type: 'projection.reset' }];
  assert.deepEqual(k.eventsSince('alice', start.cursor), full);
  assert.deepEqual(k.eventsSince('alice', head.cursor + 10), full);
  assert.throws(() => k.eventsSince('alice', -1), { status: 400 });
  assert.equal(db.prepare('SELECT count(*) n FROM queue').get().n, 0);
});

test('C04: an identical ID admits one business write across serializers and restart', t => {
  const dbPath = fresh();
  const setup = createKernel({ dbPath });
  const create = { type: 'project.create', requestId: 'p', name: 'note' };
  const { threadId } = setup.command('alice', create);
  const actor = { id: 'local', name: '工具', provider: 'local-tool', carrier: 'mcp' };
  write(setup, 'member.add', { threadId, ...actor });
  const note = { requestId: 'once', type: 'message.send', threadId, text: '/note', expectedCursor: setup.projection('alice').cursor };
  const admitted = setup.command('alice', note);
  const before = setup.projection('alice', threadId);
  assert.deepEqual(setup.command('alice', Object.fromEntries(Object.entries(note).reverse())), admitted);
  assert.equal(before.thread.messages[0].userId, 'alice');
  assert.equal(before.thread.messages[0].id, admitted.messageId);
  assert.equal(before.thread.turns[0].status, 'completed');
  assert.throws(() => setup.command('alice', { ...note, text: 'other' }), { status: 409 });
  assert.throws(() => setup.command('alice', { ...note, requestId: 'new' }), { status: 409 });
  assert.throws(() => write(setup, 'message.send', { threadId, targets: ['local'], text: 'x' }), { status: 400 });
  denied(() => setup.command('bob', { ...note, userId: 'alice' }));
  denied(() => setup.command('alice', { ...note, sessionId: 'fake' }));
  denied(() => write(setup, 'project.create', { name: 'bad', members: [{ ...member, nativeSessionId: 'fake' }] }));
  assert.notEqual(setup.command('bob', create).threadId, threadId);
  setup.close();
  const k = createKernel({ dbPath });
  t.after(() => k.close());
  assert.deepEqual(k.command('alice', note), admitted);
  assert.deepEqual(k.projection('alice', threadId), before);
  t.diagnostic('request=once, message=' + admitted.messageId + ', cursor=' + before.cursor);
});

test('C03: same member across two same-name projects and three concurrent threads, SIGKILL, rebind and resume', { timeout: 15_000 }, async t => {
  const dbPath = fresh();
  const url = new URL('../src/kernel/index.mjs', import.meta.url);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createKernel } from '${url}';
    import { setImmediate } from 'node:timers/promises';
    const barrier = Promise.withResolvers();
    let count = 0;
    const k = createKernel({ dbPath: process.argv[1], invoke: async args => {
      count++;
      await barrier.promise;
      return { text: args.text, sessionId: 'fixture-' + args.threadId };
    }});
    const one = k.command('alice', { type: 'project.create', requestId: '1', name: '同名', members: [JSON.parse(process.argv[2])] });
    const two = k.command('alice', { type: 'project.create', requestId: '2', name: '同名', teamId: one.teamId });
    const three = k.command('alice', { type: 'thread.create', requestId: '3', projectId: two.projectId, name: 'thread-3' });
    const scopes = [one, two, three];
    scopes.forEach(({threadId}) => k.command('alice', {type:'message.send', requestId:threadId, threadId, text:threadId}));
    const active = scopes.map(s => k.snapshot('alice', s.threadId).turns[0].status);
    barrier.resolve();
    await setImmediate();
    process.send({scopes,active,count,cursor:k.projection('alice').cursor});
    setInterval(() => {}, 10000);
  `, dbPath, JSON.stringify(member)], { windowsHide: true, stdio: ['ignore','ignore','inherit','ipc'] });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  t.diagnostic('fixture PID ' + child.pid + ' database ' + dbPath);
  const [before] = await Promise.race([once(child, 'message'), exited]);
  assert.ok(before?.scopes, 'child stopped before publishing');
  assert.deepEqual(before.active, ['running', 'running', 'running']);
  assert.equal(before.count, 3);
  const { scopes, cursor } = before;
  const [a, b, c] = scopes;
  assert.equal(new Set(scopes.map(s => s.teamId)).size, 1);
  assert.notEqual(a.projectId, b.projectId);
  assert.equal(b.projectId, c.projectId);
  assert.equal(new Set(scopes.map(s => s.threadId)).size, 3);
  assert.throws(() => createKernel({ dbPath }), /locked/);
  assert.equal(child.kill('SIGKILL'), true);
  assert.equal((await exited)[1], 'SIGKILL');

  const calls = [];
  const k = createKernel({ dbPath, invoke: async args => {
    calls.push({ threadId: args.threadId, sessionId: args.sessionId });
    return { text: 'resume', sessionId: args.sessionId ?? args.member.carrier + '/' + args.member.accountId };
  } });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => { db.close(); k.close(); });
  assert.equal(k.projection('alice').cursor, cursor);
  assert.deepEqual(k.projection('alice').projects.map(p => p.name), ['同名', '同名']);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  const native = db.prepare('SELECT * FROM native_sessions').all().map(row => ({ ...row }));
  assert.equal(native.length, 3);
  t.diagnostic('Controlled adapter scope receipts ' + JSON.stringify(native));
  for (const scope of scopes) {
    const { threadId } = scope;
    assert.deepEqual(native.find(s => s.threadId === threadId), {
      userId: 'alice', ...scope, memberId: member.id, provider: member.provider,
      accountId: member.accountId, carrier: member.carrier, sessionId: 'fixture-' + threadId,
    });
    assert.deepEqual(k.snapshot('alice', threadId).messages.map(m => m.text), [threadId, threadId]);
    write(k, 'message.send', { threadId, text: 'new' });
  }
  assert.deepEqual(calls, scopes.map(({ threadId }) => ({ threadId, sessionId: 'fixture-' + threadId })));
  await t.waitFor(() => assert.ok(scopes.every(s => k.snapshot('alice', s.threadId).turns.at(-1).status === 'completed')));
  for (const [carrier, accountId, expected] of [
    ['cli', 'other', undefined], ['acp', 'same', undefined], ['cli', 'same', 'fixture-' + a.threadId],
  ]) {
    write(k, 'member.bind', { threadId: a.threadId, memberId: 'cat', provider: 'fixture', carrier, accountId });
    write(k, 'message.send', { threadId: a.threadId, text: 'next' });
    assert.equal(calls.at(-1).sessionId, expected);
    await t.waitFor(() => assert.equal(k.snapshot('alice', a.threadId).turns.at(-1).status, 'completed'));
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM native_sessions').get().n, 5);
});

for (const resource of ['member', 'thread', 'project', 'team', 'identity']) {
  test('C03: ' + resource + ' unlink preserves history and removes its authority', t => {
    const k = createKernel({ dbPath: fresh() });
    t.after(() => k.close());
    const { threadId } = write(k, 'project.create', { name: 'remain', members: [member] });
    const admitted = write(k, 'message.send', { threadId, text: 'keep', targets: [] });
    write(k, 'access.grant', { threadId, grantee: 'bob' });
    write(k, resource + '.unlink', { threadId, memberId: member.id });
    const history = k.snapshot('alice', threadId);
    assert.equal(history.messages[0].id, admitted.messageId);
    assert.equal(history.messages[0].text, 'keep');
    if (resource === 'member') {
      assert.deepEqual(history.members, []);
      assert.throws(() => write(k, 'message.send', { threadId, targets: ['cat'], text: 'reject' }), { status: 400 });
    } else {
      assert.equal(history.role, 'archived');
      denied(() => k.snapshot('alice', threadId, 'write'));
      denied(() => write(k, 'message.send', { threadId, text: 'reject' }));
      denied(() => k.snapshot('bob', threadId));
    }
  });
}

test('C03: upgrading an M2 Spike ledger preserves the original session, history and event cursor', async t => {
  const dbPath = fresh();
  const db = new DatabaseSync(dbPath);
  // Minimal pre-M3.1 Spike relations. No live data or other services are needed.
  db.exec(`
    CREATE TABLE teams(id TEXT PRIMARY KEY,userId TEXT,name TEXT);
    CREATE TABLE members(teamId TEXT,id TEXT,name TEXT,provider TEXT,sessionId TEXT,PRIMARY KEY(teamId,id));
    CREATE TABLE turns(id TEXT PRIMARY KEY,teamId TEXT,targets TEXT,relay INTEGER,retryOf TEXT);
    CREATE TABLE messages(id TEXT PRIMARY KEY,teamId TEXT,turnId TEXT,timestamp INTEGER,
      role TEXT,memberId TEXT,sourceId TEXT,text TEXT,status TEXT,error TEXT);
    CREATE UNIQUE INDEX one_running_per_member ON messages(teamId,memberId) WHERE status='running';
    CREATE TABLE events(id INTEGER PRIMARY KEY,teamId TEXT,type TEXT);
    INSERT INTO teams VALUES ('t','alice','old');
    INSERT INTO members VALUES ('t','cat','猫','fixture','old-native');
    INSERT INTO turns VALUES ('turn','t','["cat"]',0,NULL);
    INSERT INTO messages VALUES ('m','t','turn',1,'user',NULL,NULL,'before','delivered',NULL);
    INSERT INTO messages VALUES ('r','t','turn',2,'assistant','cat','m','answer','completed',NULL);
    INSERT INTO events VALUES (88,'t','response.completed');
  `);
  db.close();
  const first = createKernel({ dbPath });
  const before = first.projection('alice', 't');
  assert.equal(before.cursor, 88);
  assert.equal(before.thread.messages[1].text, 'answer');
  first.close();
  const resumed = createKernel({ dbPath, invoke: async args => ({ text: 'resumed-' + args.sessionId }) });
  t.after(() => resumed.close());
  assert.deepEqual(resumed.projection('alice', 't'), before);
  resumed.send('alice', 't', { text: 'continue' });
  await t.waitFor(() => assert.equal(resumed.snapshot('alice', 't').messages.at(-1).text, 'resumed-old-native'));
  assert.deepEqual(resumed.eventsSince('alice', 88).map(e => e.type), ['turn.queued','turn.dispatched','response.completed']);
});
