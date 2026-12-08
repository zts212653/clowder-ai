import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { queryWindowsJobStopEvidence } from '../../../dist/utils/windows-job-queries.js';
import { prepareWindowsProviderHost } from '../../../dist/utils/windows-provider-host.js';
import { retiredProfileOwnerEvidence } from '../../helpers/retired-process-identity.js';

const moduleUrl = new URL('../../helpers/native-profile-lease-fixture.js', import.meta.url);
const { acquireProfileTurn, waitForProfileTurn } = await import(moduleUrl.href);
const { readUnixProcessSnapshotSync, sameUnixProcess } = await import('../../../dist/utils/cli-process-ownership.js');

test('conversation leases allow other conversations and retain same-conversation cancellation/drain fencing', async () => {
  const home = mkdtempSync(join(tmpdir(), 'f325-conversation-lease-'));
  const releases = [];
  try {
    releases.push(await acquireProfileTurn(home, 'first', { conversationId: 'A' }));
    releases.push(await acquireProfileTurn(home, 'other', { conversationId: 'B' }));
    await assert.rejects(acquireProfileTurn(home, 'duplicate', { conversationId: 'A' }), /Another native turn/);
    const cancel = new AbortController();
    const canceledWait = waitForProfileTurn(home, 'canceled', cancel.signal, { conversationId: 'A' });
    cancel.abort();
    await assert.rejects(canceledWait, { name: 'AbortError' });
    await releases[0]();
    releases.push(await acquireProfileTurn(home, 'next-a', { conversationId: 'A' }));
    await assert.rejects(acquireProfileTurn(home, 'duplicate-b', { conversationId: 'B' }), /Another native turn/);
  } finally {
    for (const release of releases) await release();
    rmSync(home, { recursive: true, force: true });
  }
});

test('Native profile takeover waits for the dead owner process tree, then retires only orphan credentials', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'f325-profile-owner-'));
  const credentials = join(home, '.gemini/config/cat-cafe-credentials');
  mkdirSync(credentials, { recursive: true, mode: 0o700 });
  const credential = join(credentials, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json');
  writeFileSync(credential, '{"invocationId":"orphan","callbackToken":"fixture"}', { mode: 0o600 });
  if (process.platform === 'win32') {
    const dataRoot = join(home, 'isolated-data');
    const retired = await retiredProfileOwnerEvidence(t, dataRoot);
    const host = await prepareWindowsProviderHost({ dataDir: dataRoot });
    const release = await acquireProfileTurn(home, 'orphan', { trackWindowsCarrierJobs: true });
    try {
      await assert.rejects(acquireProfileTurn(home, 'successor'), /Another native turn/);
      release.bindWindowsCarrierJob(host.job);
      const carrier = host.launch({
        command: process.execPath,
        args: ['-e', 'console.log("ready");setInterval(() => {}, 1000)'],
        cwd: home,
      });
      await once(carrier.stdout, 'data');
      const liveJob = await queryWindowsJobStopEvidence(host.job);
      assert.equal(liveJob.verdict, 'present');
      assert.ok(liveJob.activeProcesses >= 2);

      const db = new Database(join(home, '.cat-cafe-native-turn.sqlite'));
      try {
        const record = JSON.parse(db.prepare('SELECT owner FROM native_profile_turn').get().owner);
        record.identity = retired.identity;
        record.dataRoot = dataRoot;
        record.windowsCarrierJobs.unshift(...retired.windowsCarrierJobs);
        db.prepare('UPDATE native_profile_turn SET owner = ?').run(JSON.stringify(record));
      } finally {
        db.close();
      }
      await assert.rejects(acquireProfileTurn(home, 'successor'), /Another native turn/);
      assert.equal(existsSync(credential), true, 'a live carrier can still use the credential');
      assert.equal((await host.close()).verdict, 'absent');
      const successor = await acquireProfileTurn(home, 'successor');
      assert.equal(existsSync(credential), false);
      await successor();
      const next = await acquireProfileTurn(home, 'next');
      await next();
    } finally {
      assert.equal((await host.close()).verdict, 'absent');
      await release();
      rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    }
    return;
  }
  const owner = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { spawn } from 'node:child_process';
    import { acquireProfileTurn } from ${JSON.stringify(moduleUrl.href)};
    await acquireProfileTurn(process.env.HOME, 'orphan');
    const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true, stdio: 'ignore', env: process.env,
    });
    descendant.unref();
    console.log(JSON.stringify({ pid: descendant.pid }));
    setInterval(() => {}, 1000);
  `,
    ],
    { env: { ...process.env, HOME: home, CAT_CAFE_DATA_DIR: join(home, 'data') }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let descendant;
  try {
    const [data] = await once(owner.stdout, 'data');
    const { pid } = JSON.parse(data.toString());
    descendant = readUnixProcessSnapshotSync({ pids: [pid] })?.get(pid);
    assert.ok(descendant);
    await assert.rejects(acquireProfileTurn(home, 'successor'), /Another native turn/);
    owner.kill('SIGTERM');
    await once(owner, 'exit');
    await assert.rejects(acquireProfileTurn(home, 'successor'), /Another native turn/);
    assert.ok(existsSync(credential), 'a live descendant can still use the credential');
    process.kill(pid, 'SIGTERM');
    for (
      let i = 0;
      i < 100 && sameUnixProcess(descendant, readUnixProcessSnapshotSync({ pids: [pid] })?.get(pid));
      i++
    ) {
      await delay(20);
    }
    assert.equal(sameUnixProcess(descendant, readUnixProcessSnapshotSync({ pids: [pid] })?.get(pid)), false);
    const release = await acquireProfileTurn(home, 'successor');
    assert.equal(existsSync(credential), false);
    await release();
    const next = await acquireProfileTurn(home, 'next');
    await next();
  } finally {
    owner.kill('SIGTERM');
    if (
      descendant &&
      sameUnixProcess(descendant, readUnixProcessSnapshotSync({ pids: [descendant.pid] })?.get(descendant.pid))
    ) {
      process.kill(descendant.pid, 'SIGTERM');
    }
    rmSync(home, { recursive: true, force: true });
  }
});

for (const redirected of [false, true]) {
  test(`orphan cleanup is scoped to its own run (redirected=${redirected})`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'f325-orphan-scope-'));
    const dataRoot = join(home, 'isolated-data');
    const retired = await retiredProfileOwnerEvidence(t, dataRoot);
    const a = join(home, '.cat-cafe-native-runs/run-aaaa');
    const b = join(home, '.cat-cafe-native-runs/run-bbbb');
    const path = (run) => join(run, '.gemini/config/cat-cafe-credentials/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json');
    for (const run of [a, b]) {
      mkdirSync(join(run, '.gemini/config/cat-cafe-credentials'), { recursive: true });
      writeFileSync(path(run), '{}');
    }
    const releaseA = await acquireProfileTurn(home, 'dead-a', { conversationId: 'A', runHome: a });
    const releaseB = await acquireProfileTurn(home, 'live-b', { conversationId: 'B', runHome: b });
    try {
      const db = new Database(join(home, '.cat-cafe-native-turn.sqlite'));
      const owner = JSON.parse(
        db.prepare('SELECT owner FROM native_conversation_turn WHERE conversation_id = ?').get('A').owner,
      );
      Object.assign(owner, retired, { dataRoot });
      db.prepare('UPDATE native_conversation_turn SET owner = ? WHERE conversation_id = ?').run(
        JSON.stringify(owner),
        'A',
      );
      db.close();
      if (redirected) {
        rmSync(a, { recursive: true });
        symlinkSync(b, a, process.platform === 'win32' ? 'junction' : 'dir');
        await assert.rejects(acquireProfileTurn(home, 'next-a', { conversationId: 'A' }), /ancestor is unsafe/);
      } else {
        const release = await acquireProfileTurn(home, 'next-a', { conversationId: 'A' });
        assert.equal(existsSync(path(a)), false);
        await release();
      }
      assert.equal(existsSync(path(b)), true, 'unrelated live credential survives');
      await assert.rejects(acquireProfileTurn(home, 'next-b', { conversationId: 'B' }), /Another native turn/);
    } finally {
      await releaseA();
      await releaseB();
      rmSync(home, { recursive: true, force: true });
    }
  });
}
