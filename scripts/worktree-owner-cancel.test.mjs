import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, git, SOURCE } from './lib/worktree-finish-fixture.mjs';
import { parseFinishArgs } from './worktree-finish.mjs';

const origin = { threadId: 'thread_cancel_fixture', userId: 'fixture-user', sourceRef: SOURCE, role: 'author' };

function cancelledFixture() {
  const f = fixture();
  const path = f.make();
  git(path, 'config', '--worktree', 'catcafe.lifecycle.origin', JSON.stringify(origin));
  writeFileSync(join(path, 'cancelled.mjs'), 'export const original = 42;\n');
  git(path, 'add', 'cancelled.mjs');
  git(path, 'commit', '-qm', 'cancelled implementation');
  const head = git(path, 'rev-parse', 'HEAD').trim();
  const cancelAdmission = {
    disposition: 'abandoned',
    owner: 'codex61-sol',
    userId: origin.userId,
    threadId: origin.threadId,
    originSourceRef: SOURCE,
    expectedHead: head,
    cancelKind: 'human-stop-message',
    cancelRef: 'thread:thread_cancel_fixture#human-stop',
    cancelReason: 'Original owner confirms this implementation is stopped and unused.',
  };
  return { ...f, path, head, cancelAdmission };
}

test('authenticated owner cancellation preserves an unmerged checkout and records its actual disposition', () => {
  const f = cancelledFixture();
  try {
    writeFileSync(join(f.path, '.env.local'), 'PRIVATE_ORIGINAL=fixture\n');
    assert.throws(() => f.finish(f.path), /not-merged.*cat_cafe_retire_worktree/);
    const receipt = f.finish(f.path, { cancelAdmission: f.cancelAdmission, expectedHead: f.head });
    assert.equal(receipt.state, 'released');
    assert.equal(receipt.storageDisposition, 'removed');
    assert.equal(receipt.disposition, 'abandoned');
    assert.equal(receipt.originSourceRef, SOURCE);
    assert.equal(receipt.cancelRef, f.cancelAdmission.cancelRef);
    assert.equal(receipt.mergedAt, undefined);
    assert.equal(receipt.mergedPr, undefined);
    assert.equal(existsSync(f.path), false);
    assert.deepEqual(f.finish(f.path, { mode: 'check' }), receipt);
    const manifest = JSON.parse(readFileSync(join(receipt.archivePath, 'manifest.json'), 'utf8'));
    assert.equal(manifest.disposition, 'abandoned');
    assert.equal(manifest.cancelReason, f.cancelAdmission.cancelReason);
    execFileSync('/bin/sh', ['-c', receipt.restore], { encoding: 'utf8' });
    assert.equal(readFileSync(join(f.path, 'cancelled.mjs'), 'utf8'), 'export const original = 42;\n');
    assert.equal(readFileSync(join(f.path, '.env.local'), 'utf8'), 'PRIVATE_ORIGINAL=fixture\n');
    assert.equal(git(f.path, 'rev-parse', 'HEAD').trim(), f.head);
    assert.throws(() => f.finish(f.path, { mode: 'check' }), /retained|disposition/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('cancellation cannot change owner, user, birth source, thread, HEAD or run as the automatic actor', () => {
  const f = cancelledFixture();
  try {
    for (const delta of [
      { owner: 'sonnet' },
      { userId: 'another-user' },
      { threadId: 'thread_other' },
      { originSourceRef: 'task:another' },
      { expectedHead: '0'.repeat(40) },
      { cancelReason: '' },
      { cancelKind: 'unknown' },
    ]) {
      assert.throws(
        () => f.finish(f.path, { cancelAdmission: { ...f.cancelAdmission, ...delta }, expectedHead: f.head }),
        /cancel|owner|HEAD|source|thread/,
      );
      assert(existsSync(f.path));
    }
    assert.throws(
      () => f.finish(f.path, { actor: 'worktree-lifecycle', cancelAdmission: f.cancelAdmission, expectedHead: f.head }),
      /cancel|automatic|owner/,
    );
    assert.throws(
      () => f.finish(f.path, { mergedAt: f.head, cancelAdmission: f.cancelAdmission, expectedHead: f.head }),
      /cancel|combine|merged/,
    );
    writeFileSync(join(f.path, 'untracked-source.mjs'), 'original\n');
    assert.throws(() => f.finish(f.path, { cancelAdmission: f.cancelAdmission, expectedHead: f.head }), /dirty/);
    assert(existsSync(f.path));
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('the standalone CLI cannot claim cancellation admission by setting an owner label or flag', () => {
  assert.throws(
    () => parseFinishArgs(['somewhere', '--source-ref', SOURCE, '--abandon'], { CAT_CAFE_CAT_ID: 'codex61-sol' }),
    /invalid flag/,
  );
});

test('canceled sparse checkout pins reflog-only work through real GC and restores private metadata and originals', () => {
  const f = cancelledFixture();
  try {
    writeFileSync(join(f.path, 'reflog-only.txt'), 'unique abandoned history\n');
    git(f.path, 'add', 'reflog-only.txt');
    git(f.path, 'commit', '-qm', 'private historical version');
    const historical = git(f.path, 'rev-parse', 'HEAD').trim();
    git(f.path, 'reset', '--hard', f.head);
    git(f.path, 'sparse-checkout', 'init', '--cone');
    git(f.path, 'sparse-checkout', 'set', 'scripts');
    const sparsePath = git(f.path, 'rev-parse', '--path-format=absolute', '--git-path', 'info/sparse-checkout').trim();
    const configPath = git(f.path, 'rev-parse', '--path-format=absolute', '--git-path', 'config.worktree').trim();
    const sparse = readFileSync(sparsePath),
      config = readFileSync(configPath);
    writeFileSync(join(f.path, '.env.local'), 'SPARSE_ORIGINAL=keep\n');
    const receipt = f.finish(f.path, { cancelAdmission: f.cancelAdmission, expectedHead: f.head });
    git(f.repo, 'reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all');
    git(f.repo, 'gc', '--prune=now');
    assert.equal(git(f.repo, 'show', `${historical}:reflog-only.txt`), 'unique abandoned history\n');
    execFileSync('/bin/sh', ['-c', receipt.restore]);
    assert.deepEqual(readFileSync(sparsePath), sparse);
    assert.deepEqual(readFileSync(configPath), config);
    assert.equal(readFileSync(join(f.path, '.env.local'), 'utf8'), 'SPARSE_ORIGINAL=keep\n');
    assert.equal(git(f.path, 'rev-parse', 'HEAD').trim(), f.head);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('a checkout change after archiving cannot produce a removed receipt', () => {
  const f = cancelledFixture();
  let probes = 0;
  try {
    writeFileSync(join(f.path, '.env.local'), 'ORIGINAL=keep\n');
    assert.throws(
      () =>
        f.finish(f.path, {
          cancelAdmission: f.cancelAdmission,
          expectedHead: f.head,
          releaseGuard: () => {
            if (++probes === 3) writeFileSync(join(f.path, 'cancelled.mjs'), 'new original work\n');
          },
        }),
      /incomplete.*dirty/,
    );
    assert.equal(existsSync(f.path), true);
    assert.equal(readFileSync(join(f.path, '.env.local'), 'utf8'), 'ORIGINAL=keep\n');
    assert.throws(() => f.finish(f.path, { mode: 'check' }), /retained|disposition/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
