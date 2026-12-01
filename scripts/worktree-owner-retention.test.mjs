import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixture, git, idle, NOW, worktreeRepositoryTargets } from './lib/worktree-finish-fixture.mjs';
import { mergedNoticeKey } from './lib/worktree-merged-notices.mjs';
import { moveToQuarantine, quarantineRoot } from './lib/worktree-quarantine.mjs';
import { safeRealpath } from './lib/worktree-reaper-probes.mjs';
import { quarantinedNotices } from './worktree-notice-quarantine.mjs';
import { ownerWorktreeRetention, reconcileWorktreeQuarantines } from './worktree-owner-retention.mjs';

for (const { repository, remote, baseRef } of worktreeRepositoryTargets()) {
  test(`owner sees only their quarantine and restores or confirms exactly one eligible checkout (${repository}, ${remote}/${baseRef})`, async () => {
    const f = fixture();
    try {
      const repo = safeRealpath(f.repo);
      const root = quarantineRoot(dirname(repo));
      const head = git(repo, 'rev-parse', 'HEAD').trim();
      const sourceRef = `pr:${repository}#42`;
      git(repo, 'remote', 'add', remote, `https://github.com/${repository}.git`);
      git(repo, 'update-ref', `refs/remotes/${remote}/${baseRef}`, head);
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
      const readPr = () => ({ sourceRef, state: 'MERGED', commits: [head], baseRef, mergedAt: head });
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
      const ledgerPath = join(root, 'ledger.jsonl');
      if (remote === 'upstream') {
        const legacy = readFileSync(ledgerPath, 'utf8')
          .trim()
          .split('\n')
          .map((line) => {
            const { repo: _repo, gitDir: _gitDir, ...record } = JSON.parse(line);
            return `${JSON.stringify(record)}\n`;
          });
        writeFileSync(ledgerPath, legacy.join(''));
      }
      for (const [action, item, to] of [
        ['restore', first, a],
        ['purge', second, b],
      ]) {
        const intent = {
          action,
          txn: item.id,
          userId: 'owner',
          from: item.originalPath,
          to,
          state: 'pending',
          at: new Date().toISOString(),
        };
        appendFileSync(ledgerPath, `${JSON.stringify(intent)}\n`);
      }
      assert.equal(reconcileWorktreeQuarantines(repo, 'stranger'), 0);
      assert.deepEqual(
        (await call({ action: 'list' })).items,
        list.items,
        'restart before Git preserves both items and their original recovery dates',
      );
      assert.equal(reconcileWorktreeQuarantines(repo, 'owner'), 0, 'replaying a restart has no new effect');

      // A competing action never gets to use a decision made before it owns the item.
      const lock = new DatabaseSync(join(root, 'owner-actions.mutex.sqlite'));
      try {
        lock.exec('BEGIN IMMEDIATE');
        assert.deepEqual(await call(purge, { readOwnerState: async () => ({ ...state, pinned: true }) }), {
          reason: 'item-busy',
        });
      } finally {
        lock.close();
      }
      assert.equal(existsSync(b), true);
      const pinned = await call(purge, {
        readOwnerState: async () => {
          const observer = new DatabaseSync(join(root, 'owner-actions.mutex.sqlite'));
          try {
            assert.throws(
              () => observer.exec('BEGIN IMMEDIATE'),
              (error) => error.errcode === 5,
              'final authority is read inside the owner action',
            );
          } finally {
            observer.close();
          }
          return { ...state, pinned: true };
        },
      });
      assert.equal(pinned.reason, 'owner-protected');
      const observations = [];
      const unverified = await call(purge, {
        readOwnerState: async () => {
          observations.push('account');
          return state;
        },
        cwdProbe: () => {
          observations.push('workspace');
          return null;
        },
      });
      assert.equal(unverified.reason, 'process-probe-unknown');
      assert.deepEqual(observations, ['account', 'account', 'workspace']);
      assert.equal(existsSync(b), true);

      const quarantinedAt = Date.parse(second.quarantinedAt);
      const eligibleAt = quarantinedAt + 14 * 86_400_000;
      assert.equal(second.purgeAfter, new Date(eligibleAt).toISOString());
      assert.deepEqual(await call({ ...purge, confirmItemId: first.id }), { reason: 'confirm-item' });
      assert.ok((await call(purge, { userId: 'stranger' })).reason);
      assert.deepEqual(await call(purge, { now: quarantinedAt + 7 * 86_400_000 }), { reason: 'in-quarantine' });
      assert.deepEqual(await call(purge, { now: eligibleAt - 1 }), { reason: 'in-quarantine' });
      assert.equal(existsSync(b), true);
      assert.ok(
        (await call(purge, { readPr: () => ({ ...readPr(), baseRef: baseRef === 'next' ? 'main' : 'next' }) })).reason,
      );
      let checks = 0;
      assert.ok((await call(purge, { readOwnerState: async () => ({ ...state, pinned: ++checks >= 2 }) })).reason);
      assert.ok((await call(purge, { readOwnerState: async () => ({ ...state, working: true }) })).reason);
      const original = join(b, '.env.local');
      writeFileSync(original, 'unique fixture content');
      assert.equal((await call(purge)).reason, 'preserved-git-state');
      assert.equal(readFileSync(original, 'utf8'), 'unique fixture content');
      unlinkSync(original);
      writeFileSync(join(b, 'retained.txt'), 'mine');
      assert.ok((await call(purge)).reason);
      assert.equal(existsSync(b), true);
      rmSync(join(b, 'retained.txt'));
      writeFileSync(first.originalPath, 'original path already used');
      assert.ok((await call({ action: 'restore', id: first.id })).reason);
      rmSync(first.originalPath);
      assert.equal((await call({ action: 'restore', id: first.id })).state, 'restored');
      assert.equal(readFileSync(join(first.originalPath, 'README.md'), 'utf8').replaceAll('\r', ''), 'original\n');
      assert.equal((await call(purge, { now: eligibleAt })).state, 'purged');
      // Simulate loss of the final append after each completed Git operation.
      const receipts = readFileSync(ledgerPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const interrupted = receipts.filter((r) => !(r.state === 'done' && ['restore', 'purge'].includes(r.action)));
      writeFileSync(ledgerPath, interrupted.map((r) => `${JSON.stringify(r)}\n`).join(''));
      const sibling = join(f.root, 'another-repository');
      git(repo, 'init', '-q', sibling);
      assert.equal(reconcileWorktreeQuarantines(sibling, 'owner'), 0);
      assert.equal(reconcileWorktreeQuarantines(repo, 'stranger'), 0);
      const replacement = f.make('replacement');
      const origin = git(first.originalPath, 'config', '--worktree', '--get', 'catcafe.lifecycle.origin').trim();
      git(replacement, 'config', '--worktree', 'catcafe.lifecycle.origin', origin);
      const relocated = join(f.root, 'relocated-original');
      git(repo, 'worktree', 'move', first.originalPath, relocated);
      git(repo, 'worktree', 'move', replacement, first.originalPath);
      assert.equal(
        reconcileWorktreeQuarantines(repo, 'owner'),
        1,
        'only purge is proven while a different checkout occupies the restored path',
      );
      git(repo, 'worktree', 'move', first.originalPath, replacement);
      git(repo, 'worktree', 'move', relocated, first.originalPath);
      assert.equal(
        reconcileWorktreeQuarantines(repo, 'owner'),
        1,
        'restore is proven once the recorded Git registration is back',
      );
      assert.equal(reconcileWorktreeQuarantines(repo, 'owner'), 0);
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
        assert.ok(
          ledger.some((r) => r.action === action && r.state === 'done' && r.txn === id && r.userId === 'owner'),
        );
      }
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}

test('restart recovers a moved quarantine whose completion receipt was interrupted', async () => {
  const f = fixture();
  try {
    const repo = safeRealpath(f.repo);
    const root = quarantineRoot(dirname(repo));
    const path = safeRealpath(f.make('interrupted'));
    const original = readFileSync(join(path, 'README.md'));
    const head = git(path, 'rev-parse', 'HEAD').trim();
    const born = git(path, 'config', '--worktree', '--get', 'catcafe.lifecycle.createdat').trim();
    const sourceRef = 'pr:zts212653/clowder-ai#42';
    const owner = 'codex61-sol';
    const userId = 'owner';
    const origin = { threadId: 'thread_original', userId, sourceRef, role: 'review' };
    git(path, 'config', '--worktree', 'catcafe.lifecycle.origin', JSON.stringify(origin));
    const key = mergedNoticeKey(repo, path, head, owner, sourceRef, head, born);
    const to = moveToQuarantine({
      repo,
      root,
      entry: {
        path,
        name: 'interrupted',
        registered: true,
        kind: 'worktree',
        notice: { ...origin, path, head, owner, key },
      },
      clock: () => NOW - 20 * 86_400_000,
    });
    const ledger = join(root, 'ledger.jsonl');
    const [pending, workerDone] = readFileSync(ledger, 'utf8').split('\n');
    // Keep the durable state left by an interruption between the real Git move and its completion receipt.
    writeFileSync(ledger, `${pending}\n`);
    assert.equal(existsSync(path), false);
    assert.deepEqual(readFileSync(join(to, 'README.md')), original);
    const script = fileURLToPath(new URL('./worktree-retire-merged.mjs', import.meta.url));
    const reconcile = (account) =>
      JSON.parse(execFileSync(process.execPath, [script, '--reconcile', repo, account], { encoding: 'utf8' }));
    assert.equal(reconcile('another').reconciled, 0);
    writeFileSync(path, 'replacement at the original location');
    assert.equal(reconcile(userId).reconciled, 0);
    unlinkSync(path);
    assert.deepEqual(quarantinedNotices(repo), []);
    assert.equal(reconcile(userId).reconciled, 1);
    assert.equal(reconcile(userId).reconciled, 0);
    // A late worker receipt cannot reset the recovered grace period.
    appendFileSync(ledger, `${workerDone}\n`);
    const [history] = quarantinedNotices(repo);
    assert.equal(history.archivePath, to);
    assert.equal(history.userId, userId);
    assert.equal(quarantinedNotices(repo)[0].key, history.key);
    const options = {
      repos: [repo],
      userId,
      readOwnerState: async () => ({ userId, owned: true, pinned: false, working: false }),
      readPr: () => ({ sourceRef, state: 'MERGED', commits: [head], baseRef: 'next', mergedAt: head }),
      cwdProbe: idle,
    };
    const call = (action) => ownerWorktreeRetention({ ...options, action });
    const { items } = await call({ action: 'list' });
    assert.equal(items.length, 1);
    const [item] = items;
    assert.equal(item.originalPath, path);
    assert.ok(Date.parse(item.purgeAfter) > Date.now());
    assert.ok((await call({ action: 'purge', id: item.id, confirmItemId: item.id })).reason);
    assert.equal((await call({ action: 'restore', id: item.id })).state, 'restored');
    assert.deepEqual(readFileSync(join(path, 'README.md')), original);
    assert.ok((await call({ action: 'restore', id: item.id })).reason);
    assert.deepEqual((await call({ action: 'list' })).items, []);
    assert.deepEqual(quarantinedNotices(repo), []);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
