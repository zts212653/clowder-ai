import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { checkDirSize } from './check-dir-size.mjs';

const tempDirs = [];

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dir-size-ratchet-'));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function writeTsFiles(repoRoot, relDir, names) {
  const targetDir = path.join(repoRoot, relDir);
  fs.mkdirSync(targetDir, { recursive: true });
  for (const name of names) {
    fs.writeFileSync(path.join(targetDir, name), `export const v = '${name}';\n`, 'utf8');
  }
}

function numberedTsFiles(count, prefix = 'mod') {
  return Array.from({ length: count }, (_, idx) => `${prefix}-${String(idx + 1).padStart(2, '0')}.ts`);
}

function commitAll(repoRoot, message) {
  execFileSync('git', ['add', '-A'], { cwd: repoRoot, stdio: 'ignore' });
  execFileSync('git', ['commit', '--no-verify', '-m', message], { cwd: repoRoot, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('check-dir-size baseline ratchet', () => {
  it('passes when an existing oversized directory stays unchanged', () => {
    const repo = makeTempRepo();
    writeTsFiles(repo, 'packages/api/src/routes', numberedTsFiles(26));
    const baseSha = commitAll(repo, 'base oversized dir');

    writeTsFiles(repo, 'packages/api/src/small', ['one.ts']);
    commitAll(repo, 'unrelated feature');

    const res = checkDirSize({ repoRoot: repo, baseRef: baseSha });
    assert.equal(res.ok, true);
    assert.equal(res.violations.length, 0);
    assert.equal(res.grandfathered.length, 1);
    assert.equal(res.grandfathered[0].dir, 'packages/api/src/routes');
  });

  it('passes when an existing oversized directory shrinks', () => {
    const repo = makeTempRepo();
    writeTsFiles(repo, 'packages/api/src/routes', numberedTsFiles(26));
    const baseSha = commitAll(repo, 'base oversized dir');

    fs.rmSync(path.join(repo, 'packages/api/src/routes/mod-26.ts'));
    commitAll(repo, 'shrink oversized dir');

    const res = checkDirSize({ repoRoot: repo, baseRef: baseSha });
    assert.equal(res.ok, true);
    assert.equal(res.violations.length, 0);
    assert.equal(res.grandfathered[0].baseCount, 26);
    assert.equal(res.grandfathered[0].currentCount, 25);
  });

  it('fails when any .ts file is added to an existing oversized directory', () => {
    const repo = makeTempRepo();
    writeTsFiles(repo, 'packages/api/src/routes', numberedTsFiles(26));
    const baseSha = commitAll(repo, 'base oversized dir');

    writeTsFiles(repo, 'packages/api/src/routes', ['mod-27.ts']);

    const res = checkDirSize({ repoRoot: repo, baseRef: baseSha });
    assert.equal(res.ok, false);
    assert.equal(res.violations.length, 1);
    assert.deepEqual(res.violations[0], {
      dir: 'packages/api/src/routes',
      baseCount: 26,
      currentCount: 27,
    });
  });

  it('fails when a normal directory crosses the error threshold', () => {
    const repo = makeTempRepo();
    writeTsFiles(repo, 'packages/api/src/normal', numberedTsFiles(24));
    const baseSha = commitAll(repo, 'base under threshold');

    writeTsFiles(repo, 'packages/api/src/normal', ['mod-25.ts']);

    const res = checkDirSize({ repoRoot: repo, baseRef: baseSha });
    assert.equal(res.ok, false);
    assert.equal(res.violations.length, 1);
    assert.deepEqual(res.violations[0], {
      dir: 'packages/api/src/normal',
      baseCount: 24,
      currentCount: 25,
    });
  });

  it('fails when a brand-new directory is created at or above the error threshold', () => {
    const repo = makeTempRepo();
    writeTsFiles(repo, 'packages/api/src/core', ['base.ts']);
    const baseSha = commitAll(repo, 'base');

    writeTsFiles(repo, 'packages/api/src/new-feature', numberedTsFiles(25));

    const res = checkDirSize({ repoRoot: repo, baseRef: baseSha });
    assert.equal(res.ok, false);
    assert.equal(res.violations.length, 1);
    assert.deepEqual(res.violations[0], {
      dir: 'packages/api/src/new-feature',
      baseCount: 0,
      currentCount: 25,
    });
  });

  it('excludes index.ts and *.d.ts from directory file counts', () => {
    const repo = makeTempRepo();
    writeTsFiles(repo, 'packages/api/src/core', ['seed.ts']);
    const baseSha = commitAll(repo, 'base');

    writeTsFiles(repo, 'packages/api/src/typed', [...numberedTsFiles(24), 'index.ts', 'types.d.ts']);

    const res = checkDirSize({ repoRoot: repo, baseRef: baseSha });
    assert.equal(res.ok, true);
    assert.equal(res.violations.length, 0);
    assert.equal(res.dirWarnings.length, 1);
    assert.equal(res.dirWarnings[0].currentCount, 24);
  });

  it('uses merge-base so upstream deletions after branch point do not fail a PR branch', () => {
    const repo = makeTempRepo();
    writeTsFiles(repo, 'packages/api/src/routes', numberedTsFiles(27));
    commitAll(repo, 'common ancestor');

    execFileSync('git', ['checkout', '-b', 'feature'], { cwd: repo, stdio: 'ignore' });
    writeTsFiles(repo, 'packages/api/src/other', ['feature.ts']);
    commitAll(repo, 'feature work');

    execFileSync('git', ['checkout', 'main'], { cwd: repo, stdio: 'ignore' });
    fs.rmSync(path.join(repo, 'packages/api/src/routes/mod-27.ts'));
    fs.rmSync(path.join(repo, 'packages/api/src/routes/mod-26.ts'));
    const upstreamHead = commitAll(repo, 'upstream shrank routes');

    execFileSync('git', ['checkout', 'feature'], { cwd: repo, stdio: 'ignore' });

    const res = checkDirSize({ repoRoot: repo, baseRef: upstreamHead });
    assert.equal(res.ok, true);
    assert.equal(res.violations.length, 0);
  });

  it('fails closed when an explicit base ref cannot be resolved', () => {
    const repo = makeTempRepo();
    writeTsFiles(repo, 'packages/api/src/core', ['seed.ts']);
    commitAll(repo, 'base');

    const res = checkDirSize({ repoRoot: repo, baseRef: 'nonexistent-ref-123456' });
    assert.equal(res.ok, false);
    assert.match(res.error ?? '', /Cannot resolve base commit\/ref/);
  });
});
