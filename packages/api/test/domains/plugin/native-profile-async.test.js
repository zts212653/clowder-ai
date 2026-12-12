import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { acquireProfileTurn } from '../../helpers/native-profile-lease-fixture.js';
import { retiredProfileOwnerEvidence } from '../../helpers/retired-process-identity.js';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'native-async-lease-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, '.cat-cafe-native-turn.sqlite');
  return { home, path };
}

for (const redirected of [false, true]) {
  test(`async orphan retirement retains credential scope and ancestor checks (redirected=${redirected})`, async (t) => {
    const { home, path } = fixture(t);
    const dataRoot = join(home, 'isolated-data');
    const retired = await retiredProfileOwnerEvidence(t, dataRoot);
    const a = join(home, '.cat-cafe-native-runs/run-aaaa');
    const b = join(home, '.cat-cafe-native-runs/run-bbbb');
    const credential = (run) =>
      join(run, '.gemini/config/cat-cafe-credentials/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json');
    for (const run of [a, b]) {
      mkdirSync(join(run, '.gemini/config/cat-cafe-credentials'), { recursive: true });
      writeFileSync(credential(run), '{}');
    }
    const release = await acquireProfileTurn(home, 'old', { conversationId: 'A', runHome: a });
    try {
      const db = new Database(path);
      const owner = JSON.parse(db.prepare('SELECT owner FROM native_conversation_turn').get().owner);
      Object.assign(owner, retired, { dataRoot });
      db.prepare('UPDATE native_conversation_turn SET owner = ?').run(JSON.stringify(owner));
      db.close();
      if (redirected) {
        rmSync(a, { recursive: true });
        symlinkSync(b, a, process.platform === 'win32' ? 'junction' : 'dir');
        await assert.rejects(acquireProfileTurn(home, 'next', { conversationId: 'A' }), /ancestor is unsafe/);
      } else {
        const finish = await acquireProfileTurn(home, 'next', { conversationId: 'A' });
        assert.equal(existsSync(credential(a)), false);
        await assert.rejects(acquireProfileTurn(home, 'duplicate', { conversationId: 'A' }), /Another native turn/);
        await finish();
      }
      assert.equal(existsSync(credential(b)), true);
    } finally {
      await release();
    }
  });
}

test('a concurrent owner replacement fences async process evidence before takeover', async (t) => {
  const { home, path } = fixture(t);
  const dataRoot = join(home, 'isolated-data');
  const evidence = await retiredProfileOwnerEvidence(t, dataRoot);
  const release = await acquireProfileTurn(home, 'old');
  const db = new Database(path);
  const live = db.prepare('SELECT owner FROM native_profile_turn').get().owner;
  const retired = { ...JSON.parse(live), ...evidence, dataRoot };
  db.prepare('UPDATE native_profile_turn SET owner = ?').run(JSON.stringify(retired));
  const original = childProcess.execFile;
  let replaced = false;
  childProcess.execFile = function (command, args, options, callback) {
    const observesRetiredOwner = evidence.windowsCarrierJobs
      ? Buffer.from(args.at(-1), 'base64').toString('utf16le').includes(evidence.windowsCarrierJobs[0].jobName)
      : command === '/bin/ps' && args.includes(String(evidence.identity.pid));
    if (observesRetiredOwner) {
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
    await assert.rejects(acquireProfileTurn(home, 'takeover'), /ownership changed/);
    assert.equal(replaced, true);
    assert.deepEqual(db.prepare('SELECT token, owner FROM native_profile_turn').get(), {
      token: 'replacement-token',
      owner: live,
    });
  } finally {
    childProcess.execFile = original;
    syncBuiltinESMExports();
    db.close();
    await release();
  }
});

test('async lease release waits for its exact deletion without blocking other API work', async (t) => {
  const { home, path } = fixture(t);
  const release = await acquireProfileTurn(home, 'owner');
  const child = childProcess.fork(new URL('../../helpers/managed-job-lock-holder.mjs', import.meta.url), [path], {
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
