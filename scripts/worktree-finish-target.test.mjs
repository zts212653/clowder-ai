import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, git } from './lib/worktree-finish-fixture.mjs';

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
      if (process.platform !== 'win32') {
        assert.equal(fx.finish(checkout, options).state, 'released');
        assert.equal(existsSync(checkout), false);
      }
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
