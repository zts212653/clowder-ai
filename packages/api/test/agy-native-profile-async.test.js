import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { acquireAgyNativeProfileTurn } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-profile-turn.js';
import { acquireAgyNativeProfileTurnAsync } from '../dist/domains/cats/services/agents/providers/agy-native/profile-turn/async.js';
import { retiredProcessIdentity } from './helpers/retired-process-identity.js';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'native-async-lease-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, '.cat-cafe-native-turn.sqlite');
  return { home, path };
}

for (const redirected of [false, true]) {
  test(`async orphan retirement retains credential scope and ancestor checks (redirected=${redirected})`, async (t) => {
    const retired = await retiredProcessIdentity(t);
    const { home, path } = fixture(t);
    const a = join(home, '.cat-cafe-native-runs/run-aaaa');
    const b = join(home, '.cat-cafe-native-runs/run-bbbb');
    const credential = (run) =>
      join(run, '.gemini/config/cat-cafe-credentials/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json');
    for (const run of [a, b]) {
      mkdirSync(join(run, '.gemini/config/cat-cafe-credentials'), { recursive: true });
      writeFileSync(credential(run), '{}');
    }
    const release = acquireAgyNativeProfileTurn(home, 'old', { conversationId: 'A', runHome: a });
    try {
      const db = new Database(path);
      const owner = JSON.parse(db.prepare('SELECT owner FROM native_conversation_turn').get().owner);
      owner.identity = retired;
      owner.dataRoot = join(home, 'isolated-data');
      db.prepare('UPDATE native_conversation_turn SET owner = ?').run(JSON.stringify(owner));
      db.close();
      if (redirected) {
        rmSync(a, { recursive: true });
        symlinkSync(b, a, 'dir');
        await assert.rejects(
          acquireAgyNativeProfileTurnAsync(home, 'next', { conversationId: 'A' }),
          /ancestor is unsafe/,
        );
      } else {
        const finish = await acquireAgyNativeProfileTurnAsync(home, 'next', { conversationId: 'A' });
        assert.equal(existsSync(credential(a)), false);
        await assert.rejects(
          acquireAgyNativeProfileTurnAsync(home, 'duplicate', { conversationId: 'A' }),
          /Another native turn/,
        );
        await finish();
      }
      assert.equal(existsSync(credential(b)), true);
    } finally {
      release();
    }
  });
}

test('a concurrent owner replacement fences async process evidence before takeover', async (t) => {
  const deadIdentity = await retiredProcessIdentity(t);
  const { home, path } = fixture(t);
  const release = acquireAgyNativeProfileTurn(home, 'old');
  const db = new Database(path);
  const live = db.prepare('SELECT owner FROM native_profile_turn').get().owner;
  const retired = JSON.parse(live);
  retired.identity = deadIdentity;
  retired.dataRoot = join(home, 'isolated-data');
  db.prepare('UPDATE native_profile_turn SET owner = ?').run(JSON.stringify(retired));
  const original = childProcess.execFile;
  let replaced = false;
  childProcess.execFile = function (command, args, options, callback) {
    if (command === '/bin/ps' && args.includes(String(deadIdentity.pid))) {
      return original.call(this, command, args, options, (...result) => {
        db.prepare('UPDATE native_profile_turn SET token = ?, owner = ?').run('replacement-token', live);
        replaced = true;
        callback(...result);
      });
    }
    return original.call(this, command, args, options, callback);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(acquireAgyNativeProfileTurnAsync(home, 'takeover'), /ownership changed/);
    assert.equal(replaced, true);
    assert.deepEqual(db.prepare('SELECT token, owner FROM native_profile_turn').get(), {
      token: 'replacement-token',
      owner: live,
    });
  } finally {
    childProcess.execFile = original;
    syncBuiltinESMExports();
    db.close();
    release();
  }
});

test('async lease release waits for its exact deletion without blocking other API work', async (t) => {
  const { home, path } = fixture(t);
  const release = await acquireAgyNativeProfileTurnAsync(home, 'owner');
  const child = childProcess.fork(new URL('./helpers/managed-job-lock-holder.mjs', import.meta.url), [path], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  await once(child, 'message');
  const start = performance.now();
  const pending = release();
  const synchronousMs = performance.now() - start;
  let settled = false;
  pending.then(() => {
    settled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'release cannot claim success while its row is locked');
  assert.ok(synchronousMs < 200, `release must yield instead of busy-waiting: ${synchronousMs}ms`);
  await pending;
  assert.equal(release(), pending, 'repeated cleanup joins the same exact release');
  const db = new Database(path);
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM native_profile_turn').get().n, 0);
  } finally {
    db.close();
  }
  if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
});

test('async bindRun retries transient SQLite write locks asynchronously and enforces lease token match', async (t) => {
  const { home, path } = fixture(t);
  const runHome = join(home, '.cat-cafe-native-runs/run-bind01');
  mkdirSync(runHome, { recursive: true });
  const release = await acquireAgyNativeProfileTurnAsync(home, 'turn-bind', { conversationId: 'conv-bind' });
  t.after(() => release());

  const locker = childProcess.spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import Database from 'better-sqlite3';
      const db = new Database(${JSON.stringify(path)}, { timeout: 5000 });
      db.exec('BEGIN IMMEDIATE');
      process.stdout.write('LOCKED\\n');
      setTimeout(() => {
        db.exec('COMMIT');
        db.close();
      }, 160);
    `,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  t.after(() => {
    if (locker.exitCode === null) locker.kill();
  });
  await once(locker.stdout, 'data');

  const start = performance.now();
  const bindPromise = Promise.resolve(release.bindRun(runHome, 'run-id-01'));
  const syncElapsed = performance.now() - start;
  assert.ok(syncElapsed < 100, `bindRun must yield asynchronously under SQLite lock (${syncElapsed}ms)`);
  await bindPromise;

  const db = new Database(path);
  try {
    const row = db
      .prepare('SELECT token, owner FROM native_conversation_turn WHERE conversation_id = ?')
      .get('conv-bind');
    const parsed = JSON.parse(row.owner);
    assert.equal(parsed.runHome, runHome);
    assert.equal(parsed.runId, 'run-id-01');
    assert.equal(parsed.preBind, undefined);

    // Replace token behind the lease's back: subsequent bindRun must reject on token mismatch
    db.prepare('UPDATE native_conversation_turn SET token = ? WHERE conversation_id = ?').run(
      'stolen-token',
      'conv-bind',
    );
  } finally {
    db.close();
  }

  await assert.rejects(
    Promise.resolve().then(() => release.bindRun(runHome, 'run-id-02')),
    /token|ownership|no longer active/i,
  );
});

test('crashed pre-bind conversation placeholder does not wait on sibling live HOME process while bound lease cleans only its own runId', async (t) => {
  const retired = await retiredProcessIdentity(t);
  const { home, path } = fixture(t);
  const runA = join(home, '.cat-cafe-native-runs/run-aaaa01');
  const runB = join(home, '.cat-cafe-native-runs/run-bbbb02');
  const rootCredDir = join(home, '.gemini/config/cat-cafe-credentials');
  const credA = join(runA, '.gemini/config/cat-cafe-credentials/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json');
  const credB = join(runB, '.gemini/config/cat-cafe-credentials/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.json');
  const rootCred = join(rootCredDir, 'cccccccc-cccc-cccc-cccc-cccccccccccc.json');
  mkdirSync(join(runA, '.gemini/config/cat-cafe-credentials'), { recursive: true });
  mkdirSync(join(runB, '.gemini/config/cat-cafe-credentials'), { recursive: true });
  mkdirSync(rootCredDir, { recursive: true });
  writeFileSync(join(runA, '.cat-cafe-run-id'), 'run-id-a');
  writeFileSync(join(runB, '.cat-cafe-run-id'), 'run-id-b');
  writeFileSync(credA, '{}');
  writeFileSync(credB, '{}');
  writeFileSync(rootCred, '{}');

  // Spawn a live sibling child process under HOME=home for conversation B and wait until ready
  const sibling = childProcess.spawn(
    process.execPath,
    [
      '-e',
      'process.stdout.write("READY\\n"); setInterval(() => {}, 1000)',
      '--',
      `--gemini_dir=${join(runB, '.gemini')}`,
    ],
    { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  t.after(() => {
    if (sibling.exitCode === null) sibling.kill('SIGTERM');
  });
  await Promise.race([
    once(sibling.stdout, 'data'),
    once(sibling, 'exit').then(([code]) => {
      throw new Error(`sibling exited prematurely with code ${code}`);
    }),
  ]);

  // 1) Pre-bind crash on conv-unbound: acquired without runHome/runId, then API died before bindRun
  const crashedUnbound = await acquireAgyNativeProfileTurnAsync(home, 'dead-prebind', {
    conversationId: 'conv-unbound',
  });
  const db = new Database(path);
  try {
    const row = db.prepare('SELECT owner FROM native_conversation_turn WHERE conversation_id = ?').get('conv-unbound');
    const owner = JSON.parse(row.owner);
    owner.identity = retired;
    owner.dataRoot = join(home, 'isolated-data');
    db.prepare('UPDATE native_conversation_turn SET owner = ? WHERE conversation_id = ?').run(
      JSON.stringify(owner),
      'conv-unbound',
    );
  } finally {
    db.close();
  }

  // Must reclaim immediately without AgyNativeProfileBusyError despite live sibling under HOME=home
  const reclaimedUnbound = await acquireAgyNativeProfileTurnAsync(home, 'reclaim-prebind', {
    conversationId: 'conv-unbound',
  });
  assert.equal(existsSync(rootCred), true, 'unbound placeholder takeover must not touch profile-root credentials');
  assert.equal(existsSync(credB), true, 'sibling run credential must remain intact');
  await reclaimedUnbound();
  await crashedUnbound();

  // 2) Bound crash on conv-bound: called bindRun(runA, 'run-id-a'), then API died (runA child already exited, sibling B still alive)
  const crashedBound = await acquireAgyNativeProfileTurnAsync(home, 'dead-bound', {
    conversationId: 'conv-bound',
  });
  await crashedBound.bindRun(runA, 'run-id-a');
  const db2 = new Database(path);
  try {
    const row = db2.prepare('SELECT owner FROM native_conversation_turn WHERE conversation_id = ?').get('conv-bound');
    const owner = JSON.parse(row.owner);
    owner.identity = retired;
    owner.dataRoot = join(home, 'isolated-data');
    db2
      .prepare('UPDATE native_conversation_turn SET owner = ? WHERE conversation_id = ?')
      .run(JSON.stringify(owner), 'conv-bound');
  } finally {
    db2.close();
  }

  const reclaimedBound = await acquireAgyNativeProfileTurnAsync(home, 'reclaim-bound', {
    conversationId: 'conv-bound',
  });
  assert.equal(existsSync(credA), false, 'bound lease takeover must retire its own orphan credential by runId');
  assert.equal(existsSync(credB), true, 'sibling live run credential must remain intact');
  assert.equal(existsSync(rootCred), true);
  await reclaimedBound();
  await crashedBound();
});
