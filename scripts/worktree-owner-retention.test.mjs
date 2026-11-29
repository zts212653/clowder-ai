import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fixture, git, idle, NOW } from './lib/worktree-finish-fixture.mjs';
import { mergedNoticeKey } from './lib/worktree-merged-notices.mjs';
import { moveToQuarantine, quarantineRoot } from './lib/worktree-quarantine.mjs';
import { safeRealpath } from './lib/worktree-reaper-probes.mjs';
import { ownerWorktreeRetention } from './worktree-owner-retention.mjs';

test('owner sees only their quarantine and restores or confirms exactly one eligible checkout', async () => {
  const f = fixture();
  try {
    const repo = safeRealpath(f.repo);
    const root = quarantineRoot(dirname(repo));
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    const sourceRef = 'pr:zts212653/clowder-ai#42';
    git(repo, 'remote', 'add', 'upstream', 'https://github.com/zts212653/clowder-ai.git');
    git(repo, 'update-ref', 'refs/remotes/upstream/next', head);
    function make(name, userId) {
      const path = safeRealpath(f.make(name));
      const owner = 'codex61-sol';
      const origin = { threadId: 'thread_original', userId, sourceRef, role: 'review' };
      git(path, 'config', '--worktree', 'catcafe.lifecycle.origin', JSON.stringify(origin));
      const born = git(path, 'config', '--worktree', '--get', 'catcafe.lifecycle.createdat').trim();
      const key = mergedNoticeKey(repo, path, head, owner, sourceRef, head, born);
      return moveToQuarantine({
        repo,
        root,
        entry: {
          path,
          name,
          registered: true,
          kind: 'worktree',
          reason: 'merged',
          notice: { ...origin, path, head, owner, key },
        },
        clock: () => NOW + 86_400_000,
      });
    }
    const a = make('first', 'owner'),
      b = make('second', 'owner'),
      other = make('secret', 'another');
    const state = { userId: 'owner', owned: true, pinned: false, working: false };
    const readPr = () => ({ sourceRef, state: 'MERGED', commits: [head], baseRef: 'next', mergedAt: head });
    const options = {
      repos: [repo],
      userId: 'owner',
      readOwnerState: async () => state,
      now: NOW + 18 * 86_400_000,
      cwdProbe: idle,
      readPr,
    };
    const call = (action, changes = {}) => ownerWorktreeRetention({ ...options, ...changes, action });
    const list = await call({ action: 'list' });
    assert.deepEqual(list.items.map((i) => i.name).sort(), ['first', 'second']);
    const first = list.items.find((i) => i.name === 'first'),
      second = list.items.find((i) => i.name === 'second');
    const purge = { action: 'purge', id: second.id, confirmItemId: second.id };
    assert.ok((await call({ ...purge, confirmItemId: first.id })).reason);
    assert.ok((await call(purge, { userId: 'stranger' })).reason);
    assert.ok((await call(purge, { now: NOW + 3 * 86_400_000 })).reason);
    assert.ok((await call(purge, { readPr: () => ({ ...readPr(), baseRef: 'main' }) })).reason);
    let checks = 0;
    assert.ok((await call(purge, { readOwnerState: async () => ({ ...state, pinned: ++checks >= 2 }) })).reason);
    assert.ok((await call(purge, { readOwnerState: async () => ({ ...state, working: true }) })).reason);
    writeFileSync(join(b, 'retained.txt'), 'mine');
    assert.ok((await call(purge)).reason);
    assert.equal(existsSync(b), true);
    rmSync(join(b, 'retained.txt'));
    writeFileSync(first.originalPath, 'original path already used');
    assert.ok((await call({ action: 'restore', id: first.id })).reason);
    rmSync(first.originalPath);
    assert.equal((await call({ action: 'restore', id: first.id })).state, 'restored');
    assert.equal(readFileSync(join(first.originalPath, 'README.md'), 'utf8').replaceAll('\r', ''), 'original\n');
    assert.equal((await call(purge)).state, 'purged');
    assert.ok((await call(purge)).reason);
    assert.deepEqual((await call({ action: 'list' })).items, []);
    assert.equal(existsSync(other), true);
    assert.equal(existsSync(a) || existsSync(b), false);
    const ledger = readFileSync(join(root, 'ledger.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    for (const [action, id] of [
      ['restore', first.id],
      ['purge', second.id],
    ]) {
      assert.ok(ledger.some((r) => r.action === action && r.state === 'done' && r.txn === id && r.userId === 'owner'));
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
