import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  ALLOWED_TOP_LEVEL_DOMAINS,
  checkAddedRootPatchTests,
  checkTopLevelDomains,
  runHostKernelGuards,
} from './check-host-kernel-guards.mjs';

const tempRoots = [];

function createTempDir(prefix = 'cc-host-guards-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function initGitRepo(root) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: 'pipe' });
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('check-host-kernel-guards', () => {
  it('passes when packages/api/src/domains exactly matches ALLOWED_TOP_LEVEL_DOMAINS', () => {
    const root = createTempDir();
    const domainsRoot = join(root, 'packages/api/src/domains');
    for (const name of ALLOWED_TOP_LEVEL_DOMAINS) {
      mkdirSync(join(domainsRoot, name), { recursive: true });
    }
    assert.deepEqual(checkTopLevelDomains(root), []);
  });

  it('fails when an unapproved top-level domain directory is added', () => {
    const root = createTempDir();
    mkdirSync(join(root, 'packages/api/src/domains/messaging'), { recursive: true });
    mkdirSync(join(root, 'packages/api/src/domains/new-vertical'), { recursive: true });

    const findings = checkTopLevelDomains(root, { allowedDomains: new Set(['messaging']) });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].check, 'top-level-domain');
    assert.equal(findings[0].path, 'packages/api/src/domains/new-vertical');
  });

  it('flags stale allowlisted domains missing from disk to prevent silent recreation', () => {
    const root = createTempDir();
    mkdirSync(join(root, 'packages/api/src/domains/messaging'), { recursive: true });

    const findings = checkTopLevelDomains(root, { allowedDomains: new Set(['messaging', 'retired-domain']) });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].check, 'stale-allowed-domain');
    assert.equal(findings[0].path, 'packages/api/src/domains/retired-domain');
  });

  it('flags newly added root patch test files and ignores subdirectory or descriptive tests', () => {
    const findings = checkAddedRootPatchTests([
      'packages/api/test/f999-regression.test.ts',
      'packages/api/test/pr2300-fix.test.js',
      'packages/api/test/issue1234-bug.test.mjs',
      'packages/api/test/2300-hotfix.test.ts',
      'packages/api/test/domains/messaging/f999-case.test.ts',
      'packages/api/test/host-kernel-boundary.test.ts',
      'packages/web/test/f999-ui.test.tsx',
    ]);

    assert.deepEqual(
      findings.map((f) => f.path),
      [
        'packages/api/test/f999-regression.test.ts',
        'packages/api/test/pr2300-fix.test.js',
        'packages/api/test/issue1234-bug.test.mjs',
        'packages/api/test/2300-hotfix.test.ts',
      ],
    );
  });

  it('flags added and renamed root patch tests while allowing legacy edits and subdirectory tests', () => {
    const root = createTempDir();
    initGitRepo(root);

    mkdirSync(join(root, 'packages/api/src/domains/messaging'), { recursive: true });
    mkdirSync(join(root, 'packages/api/test/domains/messaging'), { recursive: true });
    writeFileSync(join(root, 'packages/api/test/f041-integration.test.js'), '// legacy root test\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['checkout', '-b', 'feat/branch'], { cwd: root, stdio: 'pipe' });

    // Editing a legacy root patch test and adding a properly scoped subdirectory test passes.
    writeFileSync(join(root, 'packages/api/test/f041-integration.test.js'), '// updated legacy root test\n', 'utf8');
    writeFileSync(join(root, 'packages/api/test/domains/messaging/f999-scoped.test.ts'), '// scoped test\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'scoped work'], { cwd: root, stdio: 'pipe' });

    const domainOnly = new Set(['messaging']);
    assert.deepEqual(runHostKernelGuards({ root, base: 'main', allowedDomains: domainOnly }), []);

    // Renaming a subdirectory test into packages/api/test root also fails.
    execFileSync(
      'git',
      ['mv', 'packages/api/test/domains/messaging/f999-scoped.test.ts', 'packages/api/test/f999-moved.test.ts'],
      { cwd: root, stdio: 'pipe' },
    );
    execFileSync('git', ['commit', '-m', 'rename to root'], { cwd: root, stdio: 'pipe' });

    // Committed, staged, and untracked root patch tests all fail.
    writeFileSync(join(root, 'packages/api/test/pr2301-committed.test.ts'), '// bad root test\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'bad committed test'], { cwd: root, stdio: 'pipe' });

    writeFileSync(join(root, 'packages/api/test/f999-staged.test.ts'), '// staged\n', 'utf8');
    execFileSync('git', ['add', 'packages/api/test/f999-staged.test.ts'], { cwd: root, stdio: 'pipe' });
    writeFileSync(join(root, 'packages/api/test/issue42-untracked.test.mjs'), '// untracked\n', 'utf8');

    const violations = runHostKernelGuards({ root, base: 'main', allowedDomains: domainOnly });
    assert.deepEqual(
      violations.map((v) => v.path),
      [
        'packages/api/test/f999-moved.test.ts',
        'packages/api/test/f999-staged.test.ts',
        'packages/api/test/issue42-untracked.test.mjs',
        'packages/api/test/pr2301-committed.test.ts',
      ],
    );
  });
});
