import { strict as assert } from 'node:assert';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, git, idle, NOW } from './lib/worktree-finish-fixture.mjs';
import { mergedNoticeKey } from './lib/worktree-merged-notices.mjs';
import { quarantineMergedNotice } from './worktree-notice-quarantine.mjs';

test('a scheduled merged notice holds a new pin and moves only a proven old checkout with a restore receipt', async () => {
  const f = fixture();
  try {
    const path = f.make('scheduled-merged');
    const original = readFileSync(join(path, 'README.md'), 'utf8');
    const head = git(path, 'rev-parse', 'HEAD').trim();
    const born = git(path, 'config', '--worktree', '--get', 'catcafe.lifecycle.createdat').trim();
    const sourceRef = 'pr:zts212653/clowder-ai#42';
    const origin = { threadId: 'thread_original', userId: 'owner', sourceRef, role: 'review' };
    git(path, 'config', '--worktree', 'catcafe.lifecycle.origin', JSON.stringify(origin));
    git(f.repo, 'remote', 'add', 'upstream', 'https://github.com/zts212653/clowder-ai.git');
    git(f.repo, 'update-ref', 'refs/remotes/upstream/next', head);
    const notice = {
      ...origin,
      path,
      head,
      owner: 'codex61-sol',
      key: mergedNoticeKey(f.repo, path, head, 'codex61-sol', sourceRef, head, born),
    };
    const options = {
      repo: f.repo,
      notice,
      now: NOW + 9 * 86_400_000,
      cwdProbe: idle,
      readPr: () => ({ sourceRef, baseRef: 'next', mergedAt: head, state: 'MERGED', commits: [head] }),
      readOwnerState: async () => ({ owned: true, pinned: false, working: false }),
    };
    let reads = 0;
    const changed = await quarantineMergedNotice({
      ...options,
      readOwnerState: async () => ({ owned: true, pinned: ++reads === 2, working: false }),
    });
    assert.equal(changed.reason, 'owner-pinned');
    assert.equal(existsSync(path), true);
    assert.equal((await quarantineMergedNotice({ ...options, now: NOW + 2 * 86_400_000 })).reason, 'recently-active');
    assert.equal(
      (await quarantineMergedNotice({ ...options, readPr: () => ({ ...options.readPr(), baseRef: 'main' }) })).reason,
      'merge-unverified',
    );
    assert.equal(
      (await quarantineMergedNotice({ ...options, notice: { ...notice, userId: 'other' } })).reason,
      'origin-changed',
    );
    const done = await quarantineMergedNotice(options);
    assert.equal(done.kind, 'merged-quarantined');
    assert.equal(existsSync(path), false);
    assert.equal(readFileSync(join(done.archivePath, 'README.md'), 'utf8'), original);
    assert.equal((await quarantineMergedNotice(options)).archivePath, done.archivePath);
    git(f.repo, 'worktree', 'move', done.archivePath, path);
    assert.equal(readFileSync(join(path, 'README.md'), 'utf8'), original);
    assert.equal((await quarantineMergedNotice(options)).reason, 'restored-worktree');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
