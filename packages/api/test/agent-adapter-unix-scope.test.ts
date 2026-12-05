import assert from 'node:assert/strict';
import childProcess, { type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createUnixProviderHostScope } from '../src/domains/plugin/declared/agent-adapter-native/agent-adapter-platform-process.js';
import { persistCliExecutionStopEvidence } from '../src/utils/cli-execution-stop-evidence.js';
import { CLI_EXECUTION_OWNER_BINDING_ENV, createCliExecutionOwnerService } from '../src/utils/cli-process-ownership.js';

const execution = {
  executionId: 'audit-parent',
  invocationId: 'audit-turn',
  threadId: 'audit-thread',
  catId: 'audit-cat',
  userId: 'audit-user',
};

test('the scoped Unix supervisor receives the exact owner without replacing the native callback coordinates', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'agent-unix-owner-'));
  const scope = createUnixProviderHostScope({ execution, dataDir });
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const child = Object.assign(new EventEmitter(), { pid: 43921, exitCode: 0, signalCode: null });
  const launch = t.mock.method(childProcess, 'spawn', () => child as unknown as ChildProcess);
  syncBuiltinESMExports();
  t.after(() => {
    launch.mock.restore();
    syncBuiltinESMExports();
  });

  const host = await scope.take();
  host.launch({
    command: 'fixture',
    args: [],
    cwd: dataDir,
    env: { CAT_CAFE_USER_ID: 'existing-callback-user', CAT_CAFE_CALLBACK_TOKEN: 'synthetic-callback' },
  });
  child.emit('exit', 0, null);
  const args: unknown[] = launch.mock.calls[0].arguments;
  const actual = args[2] as { env: NodeJS.ProcessEnv };
  assert.equal(actual.env[CLI_EXECUTION_OWNER_BINDING_ENV], JSON.stringify({ execution, dataDir }));
  assert.equal(actual.env.CAT_CAFE_DATA_DIR, undefined);
  assert.equal(actual.env.CAT_CAFE_USER_ID, 'existing-callback-user');
  assert.equal(actual.env.CAT_CAFE_CALLBACK_TOKEN, 'synthetic-callback');
});

test('Unix scope close never treats a supervisor exit or a sibling receipt as proof of provider cleanup', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'agent-unix-stop-'));
  const scope = createUnixProviderHostScope({ execution, dataDir });
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const child = Object.assign(new EventEmitter(), { pid: 43921, exitCode: null, signalCode: 'SIGKILL' });
  const launch = t.mock.method(childProcess, 'spawn', () => child as unknown as ChildProcess);
  syncBuiltinESMExports();
  t.after(() => {
    launch.mock.restore();
    syncBuiltinESMExports();
  });

  const host = await scope.take();
  host.launch({ command: 'fixture', args: [], cwd: dataDir, env: {} });
  child.emit('exit', null, 'SIGKILL');
  assert.equal(await scope.close(), false, 'supervisor exit is not provider cleanup');

  const recordTreeStopped = (pid: number) => {
    const ownerId = randomUUID();
    persistCliExecutionStopEvidence({
      path: join(dataDir, 'cli-process-owners', `${ownerId}.json`),
      manifest: {
        v: 1,
        ownerId,
        execution,
        createdAt: 1,
        supervisor: { pid, ppid: process.pid, pgid: pid, startedAt: 'Mon Nov 2 00:00:00 2026' },
      },
    });
  };
  recordTreeStopped(child.pid + 1);
  assert.equal(await scope.close(), false, 'a sibling attempt cannot settle this supervisor');
  recordTreeStopped(child.pid);
  assert.equal(await scope.close(), true, 'late exact proof can settle the same scope');
});

test(
  'the supervisor decodes its private owner and does not share it with the native process',
  { timeout: 15_000 },
  async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'agent-unix-native-'));
    const scope = createUnixProviderHostScope({ execution, dataDir });
    t.after(async () => {
      const closed = await scope.close();
      if (closed || process.platform === 'win32') await rm(dataDir, { recursive: true, force: true });
    });
    const host = await scope.take();
    const child = host.launch({
      command: process.execPath,
      args: [
        '-e',
        'process.stdout.write(JSON.stringify([process.env.CAT_CAFE_PROCESS_EXECUTION_OWNER, process.env.CAT_CAFE_DATA_DIR])); process.stdin.resume();',
      ],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH, HOME: dataDir },
    });
    const exited = once(child, 'exit');
    assert.ok(child.stdout);
    assert.ok(child.stdin);
    const output = await Promise.race([
      once(child.stdout, 'data'),
      exited.then(([code]) => assert.fail('supervisor exited before starting its child: ' + code)),
    ]);
    assert.equal(String(output[0]), '[null,null]');
    const owners = createCliExecutionOwnerService({ dataDir });
    if (process.platform !== 'win32') {
      const live = await owners.listLive();
      assert.equal(live.complete, true);
      assert.deepEqual(
        live.owners.map(({ startedAt: _startedAt, ...owner }) => owner),
        [execution],
      );
    }
    child.stdin.end();
    assert.equal((await exited)[0], 0);
    if (process.platform !== 'win32') {
      assert.equal(await scope.close(), true);
      assert.deepEqual((await owners.listLive()).owners, []);
    }
  },
);
