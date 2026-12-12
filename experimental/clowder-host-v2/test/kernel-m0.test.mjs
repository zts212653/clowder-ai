import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createKernel } from '../src/kernel/index.mjs';

const dbFile = () => join(mkdtempSync(join(process.env.TEMP, 'kernel-m0-')), 'ledger.sqlite');
const team = { name: '协作', members: [{ id: 'a', name: '甲', provider: 'fixture', sessionId: 'injected' }] };

test('native WAL, exclusive writer, independent reader sees each emitted change after commit', t => {
  const dbPath = dbFile();
  const kernel = createKernel({ dbPath });
  t.after(() => kernel.close());
  assert.deepEqual(kernel.diagnostics(), { journalMode: 'wal', integrity: 'ok', sqliteVersion: process.versions.sqlite });
  assert.throws(() => createKernel({ dbPath }), /locked/);
  const reader = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => reader.close());
  const events = [];
  const unsubscribe = kernel.onEvent(event => {
    const row = reader.prepare('SELECT m.teamId,s.sessionId FROM members m JOIN events e ON m.teamId=e.teamId LEFT JOIN native_sessions s ON s.threadId=e.threadId AND s.memberId=m.id WHERE e.id=?').get(event.id);
    assert.equal(row.teamId, event.teamId);
    assert.equal(row.sessionId, null);
    events.push(event);
  });
  const first = kernel.createTeam('one', team);
  const second = kernel.createTeam('two', team);
  const third = kernel.createTeam('one', team);
  assert.equal(events.length, 3);
  assert.deepEqual(kernel.eventsSince('one', events[0].id), [events[2]]);
  assert.deepEqual(kernel.eventsSince('two'), [events[1]]);
  assert.deepEqual(kernel.eventsSince('one', events[2].id), []);
  assert.throws(() => kernel.snapshot('two', first.id), { status: 403 });
  assert.deepEqual(kernel.listTeams('two'), [{ id: second.id, name: team.name }]);
  assert.deepEqual(kernel.listTeams('one').map(item => item.id), [third.id, first.id]);
  unsubscribe();
  kernel.createTeam('two', team);
  assert.equal(events.length, 3);
});

test('storage failure rolls back a whole team with all members and no phantom event', t => {
  const dbPath = dbFile();
  createKernel({ dbPath }).close();
  const fixture = new DatabaseSync(dbPath);
  fixture.exec(`CREATE TRIGGER reject_target BEFORE INSERT ON members WHEN NEW.id='x'
    BEGIN SELECT RAISE(ABORT,'fixture failure'); END`);
  fixture.close();
  const kernel = createKernel({ dbPath });
  t.after(() => kernel.close());
  const events = [];
  kernel.onEvent(event => events.push(event));
  assert.throws(() => kernel.createTeam('one', {
    ...team, members: [...team.members, { id: 'x', name: '乙', provider: 'fixture' }],
  }), /fixture failure/);
  assert.deepEqual(kernel.listTeams('one'), []);
  assert.deepEqual(kernel.eventsSince('one'), []);
  assert.deepEqual(events, []);
  const reader = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(reader.prepare('SELECT count(*) AS n FROM members').get().n, 0);
  reader.close();
  kernel.createTeam('one', team);
  assert.equal(events.length, 1);
});

test('SIGKILL exact writer PID: committed WAL, team, membership and replay cursor survive', async t => {
  const dbPath = dbFile();
  const url = new URL('../src/kernel/index.mjs', import.meta.url);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createKernel } from '${url}';
    import { DatabaseSync } from 'node:sqlite';
    const k = createKernel({dbPath:process.argv[1]});
    const team = k.createTeam('owner', JSON.parse(process.argv[2]));
    const pending = new DatabaseSync(process.argv[1]);
    pending.exec("BEGIN IMMEDIATE; UPDATE teams SET name='uncommitted';");
    process.send({team, events:k.eventsSince('owner')});
    setInterval(() => {}, 10000);
  `, dbPath, JSON.stringify(team)], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
  t.diagnostic('child writer PID ' + child.pid + ' database ' + dbPath);
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const [before] = await Promise.race([once(child, 'message'), exited]);
  assert.ok(before?.team, 'writer exited before commit');
  assert.throws(() => createKernel({ dbPath }), /locked/);
  const observer = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(observer.prepare('SELECT name FROM teams').get().name, team.name);
  observer.close();
  assert.ok(statSync(dbPath + '-wal').size > 0);
  assert.equal(child.kill('SIGKILL'), true);
  const [, signal] = await exited;
  assert.equal(signal, 'SIGKILL');
  const restored = createKernel({ dbPath });
  t.after(() => restored.close());
  assert.equal(restored.diagnostics().integrity, 'ok');
  assert.deepEqual(restored.snapshot('owner', before.team.id), before.team);
  assert.deepEqual(restored.eventsSince('owner'), before.events);
  restored.createTeam('owner', team);
  assert.equal(restored.eventsSince('owner', before.events[0].id).length, 1);
});
