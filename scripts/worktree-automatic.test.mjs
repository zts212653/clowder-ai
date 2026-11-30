import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fixture, git, idle, NOW } from './lib/worktree-finish-fixture.mjs';
import { applyReap, collectEntries, planReap, purgeReap } from './worktree-reaper.mjs';

describe('merged worktree automation', () => {
  let fx;
  const available = () => ({ owned: true, pinned: false, working: false });
  beforeEach(() => {
    const base = fixture();
    const opts = (overrides = {}) => ({
      repo: base.repo,
      parentDir: base.root,
      sandboxRoots: [],
      now: NOW + 20 * 86_400_000,
      cwdProbe: idle,
      ...overrides,
    });
    const plan = (overrides) => {
      const options = opts(overrides);
      return planReap(collectEntries(options), undefined, options.now);
    };
    const verdictOf = (name, overrides) => {
      const entry = plan(overrides).find((item) => item.name === name);
      return entry && `${entry.verdict}:${entry.reason}`;
    };
    fx = { ...base, opts, plan, verdictOf };
  });
  afterEach(() => {
    rmSync(fx.root, { recursive: true, force: true });
  });

  it('uses the official Host next or Plugin main, never a contributor fork to prove a merge', () => {
    const dir = fx.make('cat-cafe-target');
    writeFileSync(join(dir, 'only-in-fork'), 'work');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'feature');
    const head = git(dir, 'rev-parse', 'HEAD').trim();
    git(fx.repo, 'remote', 'add', 'origin', 'https://github.com/contributor/clowder-ai.git');
    git(fx.repo, 'update-ref', 'refs/remotes/origin/main', head);
    git(fx.repo, 'remote', 'add', 'upstream', 'https://github.com/zts212653/clowder-ai.git');
    git(fx.repo, 'update-ref', 'refs/remotes/upstream/main', head);
    git(fx.repo, 'update-ref', 'refs/remotes/upstream/next', 'HEAD');
    assert.equal(
      fx.verdictOf('cat-cafe-target', { automatic: true, readOwnerState: available }),
      'keep:not-merged-yet',
    );
    git(fx.repo, 'update-ref', 'refs/remotes/upstream/next', head);
    assert.equal(
      fx.verdictOf('cat-cafe-target', { automatic: true, readOwnerState: available }),
      'quarantine:merged-idle',
    );
    git(fx.repo, 'remote', 'set-url', 'upstream', 'git@github.com:zts212653/clowder-ai-plugins.git');
    git(fx.repo, 'update-ref', 'refs/remotes/upstream/main', 'HEAD');
    assert.equal(
      fx.verdictOf('cat-cafe-target', { automatic: true, readOwnerState: available }),
      'keep:not-merged-yet',
    );
    git(fx.repo, 'remote', 'remove', 'upstream');
    assert.equal(
      fx.verdictOf('cat-cafe-target', { automatic: true, readOwnerState: available }),
      'review:ancestry-unknown',
    );
  });

  it('holds ignored data and worktree-only commits, including changes between planning and application', () => {
    git(fx.repo, 'remote', 'add', 'upstream', 'https://github.com/zts212653/clowder-ai');
    git(fx.repo, 'update-ref', 'refs/remotes/upstream/next', 'HEAD');
    const dir = fx.make('cat-cafe-owned');
    const opts = fx.opts({ automatic: true, readOwnerState: available });
    const pending = fx.plan(opts);
    assert.equal(pending.find((e) => e.path === dir).verdict, 'quarantine');
    writeFileSync(join(dir, '.gitignore'), 'saved-cache/\n');
    git(dir, 'add', '.gitignore');
    git(dir, 'commit', '-qm', 'ignore policy');
    git(fx.repo, 'update-ref', 'refs/remotes/upstream/next', git(dir, 'rev-parse', 'HEAD').trim());
    mkdirSync(join(dir, 'saved-cache'));
    writeFileSync(join(dir, 'saved-cache', 'user-note'), 'retained');
    assert.equal(fx.verdictOf('cat-cafe-owned', opts), 'review:preserved-git-state');
    assert.equal(applyReap(pending, opts)[0].outcome, 'skipped');
    assert.equal(readFileSync(join(dir, 'saved-cache', 'user-note'), 'utf8'), 'retained');
    const second = fx.make('cat-cafe-reflog');
    const merged = git(second, 'rev-parse', 'HEAD').trim();
    git(second, 'commit', '--allow-empty', '-qm', 'reflog-only');
    git(second, 'reset', '--quiet', '--keep', merged);
    assert.equal(fx.verdictOf('cat-cafe-reflog', opts), 'review:preserved-git-state');
  });

  it('keeps ignored data added after the move and purges only the one confirmed entry', () => {
    const names = ['cat-cafe-new-data', 'cat-cafe-selected', 'cat-cafe-unselected'];
    for (const name of names) fx.make(name);
    const opts = fx.opts();
    assert.deepEqual(
      applyReap(fx.plan(opts), { ...opts, clock: () => opts.now }).map((r) => r.outcome),
      names.map(() => 'quarantined'),
    );
    const late = { ...opts, now: opts.now + 15 * 86_400_000 };
    const plan = fx.plan(late);
    const [guarded, selected, unselected] = names.map((name) => plan.find((entry) => entry.name === name).path);
    mkdirSync(join(guarded, 'node_modules'));
    const note = join(guarded, 'node_modules', 'owner-note');
    writeFileSync(note, 'keep');
    assert.equal(purgeReap(plan, { ...late, confirmedPath: guarded })[0].detail, 'changed: preserved-git-state');
    assert.equal(readFileSync(note, 'utf8'), 'keep');
    assert.equal(purgeReap(plan, { ...late, confirmedPath: selected })[0].outcome, 'purged');
    assert.equal(existsSync(selected), false);
    assert.equal(existsSync(unselected), true);
  });

  it('requires positive current owner evidence and honours a pin or active task added after planning', () => {
    git(fx.repo, 'remote', 'add', 'upstream', 'https://github.com/zts212653/clowder-ai');
    git(fx.repo, 'update-ref', 'refs/remotes/upstream/next', 'HEAD');
    const dir = fx.make('cat-cafe-pin');
    const opts = fx.opts({ automatic: true, readOwnerState: available });
    const plan = fx.plan(opts);
    assert.equal(plan.find((entry) => entry.path === dir).verdict, 'quarantine');
    const noPolicy = { ...opts, automatic: false, readOwnerState: undefined };
    assert.equal(applyReap(plan, noPolicy)[0].detail, 'changed: owner-state-unknown');
    for (const [state, reason] of [
      [null, 'owner-state-unknown'],
      [{ owned: false, pinned: false, working: false }, 'different-owner'],
      [{ owned: true, pinned: true, working: false }, 'owner-pinned'],
      [{ owned: true, pinned: false, working: true }, 'active-task'],
    ]) {
      const changed = { ...opts, readOwnerState: () => state };
      assert.equal(applyReap(plan, changed)[0].detail, `changed: ${reason}`);
      assert.equal(existsSync(join(dir, 'README.md')), true);
    }
    assert.equal(applyReap(plan, opts)[0].outcome, 'quarantined');
    const entry = fx.plan(opts).find((e) => e.name === 'cat-cafe-pin');
    assert.equal(entry.quarantined, true);
    git(fx.repo, 'worktree', 'move', entry.path, dir);
    assert.equal(existsSync(join(dir, 'README.md')), true);
  });
});
