import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { getRepositoryCoordinates } from './brand-dictionary-helper.mjs';
import { fixture, git } from './lib/worktree-finish-fixture.mjs';
import { prRepositoryRemote, worktreeMergeTarget } from './lib/worktree-pr-remote.mjs';

test('ordinary public finish uses official fetch evidence with disabled or fork push URLs and trailing slashes', (t) => {
  const { public: host } = getRepositoryCoordinates();
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  git(fx.repo, 'remote', 'add', 'origin', `https://github.com/contributor/${host.split('/')[1]}.git`);
  git(fx.repo, 'remote', 'add', 'upstream', `https://github.com/${host}.git`);
  git(fx.repo, 'update-ref', 'refs/remotes/upstream/next', 'HEAD');
  for (const [index, [fetch, push]] of [
    [`https://github.com/${host}.git`, 'DISABLED'],
    [`https://github.com/${host}.git`, 'https://github.com/contributor/fork.git'],
    [`https://github.com/${host}/`, 'DISABLED'],
    [`ssh://git@github.com/${host}/`, 'DISABLED'],
  ].entries()) {
    git(fx.repo, 'remote', 'set-url', 'upstream', fetch);
    git(fx.repo, 'config', 'remote.upstream.pushurl', push);
    assert.equal(worktreeMergeTarget(fx.repo)?.ref, 'refs/remotes/upstream/next');
    const checkout = fx.make(`fetch-evidence-${index}`);
    assert.equal(fx.finish(checkout).state, 'released');
    assert.equal(existsSync(checkout), false);
    assert.throws(() => prRepositoryRemote(fx.repo, host, 'upstream'), /remote|repository/);
  }
});

test('public merge evidence rejects credential-bearing and unsupported fetch URLs', (t) => {
  const { public: host } = getRepositoryCoordinates();
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  git(fx.repo, 'remote', 'add', 'upstream', `https://github.com/${host}.git`);
  git(fx.repo, 'update-ref', 'refs/remotes/upstream/next', 'HEAD');
  const checkout = fx.make('untrusted-fetch');
  for (const url of [
    `https://fixture-token@github.com/${host}.git`,
    `https://fixture-user:fixture-password@github.com/${host}.git`,
    `http://github.com/${host}.git`,
    `ssh://other@github.com/${host}.git`,
  ]) {
    git(fx.repo, 'remote', 'set-url', 'upstream', url);
    assert.equal(worktreeMergeTarget(fx.repo, 'origin/main'), null);
    assert.throws(() => fx.finish(checkout), /official.*merge target/);
    assert.equal(existsSync(checkout), true);
  }
});

for (const [repo, target, other] of [
  ['clowder-ai', 'next', 'main'],
  ['clowder-ai-plugins', 'main', 'next'],
]) {
  test(`merged-policy finish verifies the official ${repo} ${target} for current and historical proof`, (t) => {
    const fx = fixture();
    t.after(() => rmSync(fx.root, { recursive: true, force: true }));
    git(fx.repo, 'remote', 'add', 'origin', `https://github.com/contributor/${repo}.git`);
    git(fx.repo, 'remote', 'add', 'upstream', `https://github.com/zts212653/${repo}.git`);
    git(fx.repo, 'update-ref', `refs/remotes/upstream/${target}`, 'HEAD');
    const path = fx.make();
    writeFileSync(join(path, 'only-in-checkout.txt'), 'work still in progress\n');
    git(path, 'add', 'only-in-checkout.txt');
    git(path, 'commit', '-qm', 'checkout-only work');
    const commit = git(path, 'rev-parse', 'HEAD').trim();
    git(fx.repo, 'update-ref', `refs/remotes/upstream/${other}`, commit);
    git(fx.repo, 'update-ref', `refs/remotes/origin/${target}`, commit);
    git(fx.repo, 'update-ref', 'refs/remotes/origin/main', commit);
    assert.throws(() => fx.finish(path), /not-merged/);
    assert.throws(() => fx.finish(path, { mergedAt: commit }), new RegExp(`merged-at.*upstream/${target}`));
    assert.equal(readFileSync(join(path, 'only-in-checkout.txt'), 'utf8'), 'work still in progress\n');

    git(fx.repo, 'update-ref', `refs/remotes/upstream/${target}`, commit);
    const otherPath = fx.make('cat-cafe-ordinary-proof');
    git(fx.repo, 'update-ref', '-d', 'refs/remotes/origin/main');
    const reachedProcessCheck = new Error('process occupancy probe after the merge check');
    for (const [checkout, options] of [
      [path, { mergedAt: commit }],
      [otherPath, {}],
    ]) {
      assert.throws(
        () =>
          fx.finish(checkout, {
            ...options,
            cwdProbe() {
              throw reachedProcessCheck;
            },
          }),
        (error) => error === reachedProcessCheck,
      );
      assert.equal(fx.finish(checkout, options).state, 'released');
      assert.equal(existsSync(checkout), false);
    }
  });
}

test('a Clowder fork alone cannot certify a local commit for release', (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  git(fx.repo, 'remote', 'add', 'origin', 'https://github.com/contributor/clowder-ai.git');
  const path = fx.make();
  writeFileSync(join(path, 'unpublished.md'), 'local work\n');
  git(path, 'add', 'unpublished.md');
  git(path, 'commit', '-qm', 'local work');
  git(fx.repo, 'update-ref', 'refs/remotes/origin/main', git(path, 'rev-parse', 'HEAD').trim());
  assert.throws(() => fx.finish(path), /official.*merge target/);
  assert.equal(readFileSync(join(path, 'unpublished.md'), 'utf8'), 'local work\n');
});

test('only a distinct home origin disambiguates Host and Plugins remotes', (t) => {
  const { home, public: host } = getRepositoryCoordinates();
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  git(fx.repo, 'remote', 'add', 'origin', `https://github.com/${home}.git`);
  git(fx.repo, 'remote', 'add', 'upstream', `https://github.com/${host}.git`);
  if (home === host) assert.equal(worktreeMergeTarget(fx.repo)?.ref, 'refs/remotes/upstream/next');
  git(fx.repo, 'remote', 'add', 'plugins', `https://github.com/${host}-plugins.git`);
  if (home === host) {
    assert.equal(worktreeMergeTarget(fx.repo), null);
    return;
  }
  const checkout = fx.make('home-and-public-remotes');
  writeFileSync(join(checkout, 'README.md'), 'only the home maintainer can accept this revision\n');
  git(checkout, 'commit', '-qam', 'home change');
  const head = git(checkout, 'rev-parse', 'HEAD').trim();
  git(fx.repo, 'update-ref', 'refs/remotes/upstream/next', head);
  git(fx.repo, 'update-ref', 'refs/remotes/plugins/main', head);
  assert.throws(() => fx.finish(checkout), /not-merged/);
  assert.equal(existsSync(checkout), true);
  git(fx.repo, 'update-ref', 'refs/remotes/origin/main', head);
  assert.equal(fx.finish(checkout).state, 'released');
});
