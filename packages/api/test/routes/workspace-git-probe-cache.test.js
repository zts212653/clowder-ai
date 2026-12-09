import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

test('a cold worktree inventory uses one Git process and concurrent callers share it', async (t) => {
  const root = process.cwd();
  let calls = 0;
  const original = childProcess.execFile;
  childProcess.execFile = (_file, args, _options, callback) => {
    calls += 1;
    const stdout = args[0] === 'worktree' ? `worktree ${root}\nHEAD abc123\n` : 'true\n';
    setImmediate(() => callback(null, { stdout }));
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFile = original;
    syncBuiltinESMExports();
  });
  const probe = await import('../../dist/domains/workspace/git-worktree-probe.js');
  const [first, second] = await Promise.all([
    probe.readGitWorktreeList(root),
    probe.readGitWorktreeList(join(root, '.')),
  ]);
  assert.equal(first, second);
  assert.match(first, /^worktree /);
  assert.equal(calls, 1, 'concurrent requests must share exactly one cold spawned process');
  assert.equal(await probe.readGitWorktreeList(root), first);
  assert.equal(calls, 1, 'warm lookup must not spawn a process');
  probe.invalidateGitWorktreeCache(root);
  await probe.readGitWorktreeList(root);
  assert.equal(calls, 2, 'explicit invalidation must force a new probe');
});
