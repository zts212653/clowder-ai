import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import workerThreads from 'node:worker_threads';

test('a cold worktree inventory uses one Git process and concurrent callers share it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-git-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  childProcess.execFileSync('git', ['init', '--quiet', root]);
  const expected = childProcess.execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: root,
    encoding: 'utf8',
  });

  let mainThreadCalls = 0;
  const original = childProcess.execFile;
  const runGit = promisify(original);
  childProcess.execFile = (file, args, options, callback) => {
    mainThreadCalls++;
    void runGit(file, args, options).then((result) => callback(null, result), callback);
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFile = original;
    syncBuiltinESMExports();
  });
  const probe = await import('../../dist/domains/workspace/git-worktree-probe.js');
  const initialCount = probe.gitWorktreeProbeCount();
  const [first, second] = await Promise.all([probe.readGitWorktreeList(root), probe.readGitWorktreeList(`${root}/.`)]);
  assert.equal(first, expected);
  assert.equal(second, expected);
  assert.equal(probe.gitWorktreeProbeCount() - initialCount, 1, 'concurrent requests share one cold Git process');
  assert.equal(await probe.readGitWorktreeList(root), expected);
  assert.equal(probe.gitWorktreeProbeCount() - initialCount, 1, 'warm lookup uses the cached inventory');
  probe.invalidateGitWorktreeCache(root);
  assert.equal(await probe.readGitWorktreeList(root), expected);
  assert.equal(probe.gitWorktreeProbeCount() - initialCount, 2, 'explicit invalidation forces a new probe');
  assert.equal(mainThreadCalls, process.platform === 'win32' ? 0 : 2, 'Windows creates Git off the API thread');
});

test('a broken repository preserves the Git exit code and diagnostic and is retried', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-git-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const probe = await import('../../dist/domains/workspace/git-worktree-probe.js');
  assert.deepEqual(await probe.readGitWorktreeListing(root), { kind: 'not-git' });
  const marker = join(root, '.git');
  await writeFile(marker, 'gitdir: ./missing\n');
  probe.invalidateGitWorktreeCache(root);
  const expected = childProcess.spawnSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: root,
    env: { ...process.env, LC_ALL: 'C' },
    encoding: 'utf8',
  });
  assert.equal(expected.status, 128);
  assert.match(expected.stderr, /^fatal:/);
  await assert.rejects(probe.readGitWorktreeListing(root), {
    code: expected.status,
    stderr: expected.stderr,
  });
  await rm(marker);
  assert.deepEqual(await probe.readGitWorktreeListing(root), { kind: 'not-git' });
});

test('the off-loop probe resolves worker failures and terminates a timed-out worker', async (t) => {
  const startupError = new Error('worker startup failed');
  let worker;
  let startupFails = false;
  t.mock.method(
    workerThreads,
    'Worker',
    class extends EventEmitter {
      constructor() {
        super();
        if (startupFails) throw startupError;
        worker = this;
        this.terminate = t.mock.fn(async () => 1);
      }
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const { execWorktreeGitInWorker, execWorktreeGitOffLoop } = await import(
    '../../dist/domains/workspace/git-worktree-probe.js'
  );
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const input = { cwd: tmpdir(), args: [], env: {} };
  assert.deepEqual(await execWorktreeGitInWorker({ ...input, deadline: 0 }), {
    ok: false,
    err: new Error('No time left to start worktree Git'),
    details: {},
  });

  const failed = execWorktreeGitOffLoop(input);
  const failure = new Error('worker failed');
  worker.emit('error', failure);
  worker.emit('exit', 1);
  assert.deepEqual(await failed, { ok: false, err: failure });
  t.mock.timers.tick(10_000);
  assert.equal(worker.terminate.mock.callCount(), 0);

  const exited = execWorktreeGitOffLoop(input);
  worker.emit('exit', 1);
  assert.deepEqual(await exited, {
    ok: false,
    err: new Error('Projection worker exited without a result (1)'),
  });
  t.mock.timers.tick(10_000);
  assert.equal(worker.terminate.mock.callCount(), 0);

  const timedOut = execWorktreeGitOffLoop(input);
  t.mock.timers.tick(10_000);
  assert.deepEqual(await timedOut, { ok: false, err: new Error('Projection worker timed out') });
  assert.equal(worker.terminate.mock.callCount(), 1);

  worker.emit('exit', 1);

  startupFails = true;
  assert.deepEqual(await execWorktreeGitOffLoop(input), { ok: false, err: startupError });
});
