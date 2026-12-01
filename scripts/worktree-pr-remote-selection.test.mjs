import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, git, idle } from './lib/worktree-finish-fixture.mjs';
import { prRepositoryRemote } from './lib/worktree-pr-remote.mjs';
import { parseFinishArgs } from './worktree-finish.mjs';

const sourceRef = 'pr:fixture/repo#1916';
const url = 'https://github.com/fixture/repo.git';
function prFixture() {
  const f = fixture();
  const path = f.make('selected-remote');
  const base = git(f.repo, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(path, 'README.md'), 'accepted change\n');
  git(path, 'commit', '-qam', 'accepted change');
  const head = git(path, 'rev-parse', 'HEAD').trim();
  git(f.repo, 'checkout', '-qb', 'next');
  git(f.repo, 'merge', '--squash', head);
  git(f.repo, 'commit', '-qm', 'accepted squash');
  const mergedAt = git(f.repo, 'rev-parse', 'HEAD').trim();
  git(f.repo, 'remote', 'add', 'upstream', url);
  git(f.repo, 'remote', 'add', 'mirror', url);
  git(f.repo, 'update-ref', 'refs/remotes/upstream/next', mergedAt);
  git(f.repo, 'update-ref', 'refs/remotes/mirror/next', base);
  const truth = { sourceRef, state: 'MERGED', head, mergedAt, baseRef: 'next', commits: [head] };
  const finish = (overrides = {}) =>
    f.finish(path, { sourceRef, mergedPr: sourceRef, prRemote: 'upstream', readPr: () => truth, ...overrides });
  return { ...f, path, base, head, truth, finish };
}

test('the CLI accepts one explicit configured PR remote only with merged-pr release', () => {
  assert.equal(
    parseFinishArgs(['../checkout', '--merged-pr', sourceRef, '--pr-remote', 'upstream'], {}).prRemote,
    'upstream',
  );
  for (const args of [
    ['--pr-remote', 'upstream'],
    ['--merged-pr', sourceRef, '--pr-remote', 'upstream', '--check'],
    ['--merged-pr', sourceRef, '--pr-remote', 'upstream', '--retain'],
    ['--merged-pr', sourceRef, '--pr-remote', 'upstream', '--pr-remote', 'mirror'],
  ])
    assert.throws(() => parseFinishArgs(['../checkout', ...args], {}), /remote|merged-pr/);
});

test('an explicit remote disambiguates native finish, preserves originals and supports the same-source check/restore', () => {
  const f = prFixture();
  try {
    assert.throws(() => f.finish({ prRemote: undefined }), /unambiguous/);
    mkdirSync(join(f.path, '.cat-cafe'), { recursive: true });
    writeFileSync(join(f.path, '.cat-cafe', 'original.txt'), 'recoverable original\n');
    const receipt = f.finish();
    assert.equal(receipt.state, 'released');
    assert.equal(receipt.storageDisposition, 'removed');
    assert.equal(existsSync(f.path), false);
    assert.equal(f.finish({ mode: 'check', mergedPr: undefined, prRemote: undefined }).head, f.head);
    execFileSync('/bin/sh', ['-c', receipt.restore], { stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(readFileSync(join(f.path, '.cat-cafe', 'original.txt'), 'utf8'), 'recoverable original\n');
    assert.equal(git(f.path, 'rev-parse', 'HEAD').trim(), f.head);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('no selection keeps origin preference and otherwise requires a unique repository match', () => {
  const f = prFixture();
  try {
    assert.throws(() => prRepositoryRemote(f.repo, 'fixture/repo'), /unambiguous/);
    git(f.repo, 'remote', 'remove', 'mirror');
    assert.equal(prRepositoryRemote(f.repo, 'fixture/repo'), 'upstream');
    git(f.repo, 'remote', 'add', 'origin', url);
    assert.equal(prRepositoryRemote(f.repo, 'fixture/repo'), 'origin');
    assert.equal(prRepositoryRemote(f.repo, 'fixture/repo', 'upstream'), 'upstream');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('missing, malformed, foreign and mixed-URL selections preserve the worktree', () => {
  const f = prFixture();
  try {
    for (const prRemote of ['', 'missing', '-option', '../upstream', 'bad name', 'upstream\nother', 'upstream@{1}']) {
      assert.throws(() => f.finish({ prRemote }), /remote|ref/);
      assert(existsSync(f.path));
    }
    for (const key of ['url', 'pushurl']) {
      git(f.repo, 'config', '--add', `remote.upstream.${key}`, 'https://github.com/foreign/repo.git');
      assert.throws(() => f.finish(), /remote|repository/);
      assert(existsSync(f.path));
      git(f.repo, 'config', '--unset-all', `remote.upstream.${key}`, 'foreign');
    }
    git(f.repo, 'remote', 'set-url', 'upstream', 'https://github.com/foreign/repo.git');
    assert.throws(() => f.finish(), /remote|repository/);
    assert(existsSync(f.path));
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('selection never fetches a stale base or substitutes another remote or non-member HEAD', () => {
  const f = prFixture();
  try {
    assert.throws(() => f.finish({ prRemote: 'mirror' }), /history|base/);
    assert.equal(git(f.repo, 'rev-parse', 'refs/remotes/mirror/next').trim(), f.base);
    assert.throws(() => f.finish({ readPr: () => ({ ...f.truth, commits: [f.base] }) }), /exact checkout HEAD/);
    assert(existsSync(f.path));
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

for (const [drift, duringProbe] of ['url', 'base', 'head', 'source'].flatMap((drift) => [
  [drift, 1],
  [drift, 3],
  [drift, 4],
])) {
  test(`release process probe ${duringProbe} rejects ${drift} drift and preserves the checkout`, () => {
    const f = prFixture();
    try {
      let changed = false;
      let probe = 0;
      const cwdProbe = () => {
        if (!changed && probe === duringProbe) {
          changed = true;
          if (drift === 'url') git(f.repo, 'remote', 'set-url', 'upstream', 'git@github.com:fixture/repo.git');
          if (drift === 'base') git(f.repo, 'update-ref', 'refs/remotes/upstream/next', f.base);
          if (drift === 'head') git(f.path, 'commit', '--allow-empty', '-qm', 'changed HEAD');
          if (drift === 'source')
            git(f.path, 'config', '--worktree', 'catcafe.lifecycle.prSource', 'pr:fixture/repo#99');
        }
        return idle();
      };
      assert.throws(
        () =>
          f.finish({
            cwdProbe,
            releaseGuard: () => {
              probe += 1;
            },
          }),
        /changed|exact checkout HEAD|history/,
      );
      assert(existsSync(f.path), drift);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}

test('remote URL validation preserves exact configured values instead of trimming or splitting malformed URLs', () => {
  const f = prFixture();
  try {
    for (const malformed of ['', `${url} `, ` ${url}`, `${url}\n${url}`]) {
      git(f.repo, 'remote', 'set-url', 'upstream', malformed);
      assert.throws(() => prRepositoryRemote(f.repo, 'fixture/repo', 'upstream'), /remote|repository/);
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
