import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkAddedRootPatchTests, runHostKernelGuards } from './check-host-kernel-guards.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./check-host-kernel-guards.mjs', import.meta.url));
const DOMAINS = 'packages/api/src/domains';
const API_TEST = 'packages/api/test';
const tempRoots = [];

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function createRepo() {
  const root = mkdtempSync(join(tmpdir(), 'cc-host-guards-'));
  tempRoots.push(root);
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  return root;
}

function writeFixture(root, path, content = '// fixture\n') {
  const fullPath = join(root, path);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

function runCli(root, args = [], envBase = '') {
  return spawnSync(process.execPath, [SCRIPT_PATH, '--root', root, ...args], {
    encoding: 'utf8',
    env: { ...process.env, CAT_CAFE_GATE_BASE_SHA: envBase },
  });
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('check-host-kernel-guards', () => {
  it('flags new top-level domains and domains recreated after baseline removal', () => {
    const root = createRepo();
    writeFixture(root, `${DOMAINS}/retired-domain/index.ts`);
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'old domain');
    git(root, 'rm', '-r', `${DOMAINS}/retired-domain`);
    git(root, 'commit', '-m', 'retire domain');
    git(root, 'checkout', '-b', 'feature');

    writeFixture(root, `${DOMAINS}/new-vertical/nested/index.ts`);
    writeFixture(root, `${DOMAINS}/new-vertical/other.ts`);
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'add new domain');
    writeFixture(root, `${DOMAINS}/retired-domain/index.ts`);

    const findings = runHostKernelGuards({ root, base: 'main' });
    assert.deepEqual(
      findings.map(({ check, path }) => [check, path]),
      [
        ['top-level-domain', `${DOMAINS}/new-vertical`],
        ['top-level-domain', `${DOMAINS}/retired-domain`],
      ],
    );
  });

  it('allows modifying, extending, and deleting existing domains', () => {
    const root = createRepo();
    writeFixture(root, `${DOMAINS}/messaging/index.ts`);
    writeFixture(root, `${DOMAINS}/becoming-obsolete/index.ts`);
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'base');
    git(root, 'checkout', '-b', 'feature');

    writeFixture(root, `${DOMAINS}/messaging/index.ts`, '// updated\n');
    writeFixture(root, `${DOMAINS}/messaging/nested/feature.ts`);
    writeFixture(root, `${DOMAINS}/index.ts`);
    git(root, 'rm', '-r', `${DOMAINS}/becoming-obsolete`);
    git(root, 'add', '.');

    assert.deepEqual(runHostKernelGuards({ root, base: 'main' }), []);
  });

  it('uses the target tree for existing domains without attributing upstream removals to a stale branch', () => {
    const root = createRepo();
    writeFixture(root, `${DOMAINS}/retired-on-main/index.ts`);
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'common base');
    git(root, 'branch', 'feature');

    git(root, 'rm', '-r', `${DOMAINS}/retired-on-main`);
    writeFixture(root, `${DOMAINS}/added-on-main/index.ts`);
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'upstream changes');

    git(root, 'checkout', 'feature');
    writeFixture(root, `${DOMAINS}/added-on-main/feature.ts`);
    git(root, 'add', '.');
    assert.deepEqual(runHostKernelGuards({ root, base: 'main' }), []);
  });

  it('flags newly added root patch test files and ignores subdirectory or descriptive tests', () => {
    const findings = checkAddedRootPatchTests([
      `${API_TEST}/f999-regression.test.ts`,
      `${API_TEST}/pr2300-fix.test.js`,
      `${API_TEST}/issue1234-bug.test.mjs`,
      `${API_TEST}/2300-hotfix.test.ts`,
      `${API_TEST}/domains/messaging/f999-case.test.ts`,
      `${API_TEST}/host-kernel-boundary.test.ts`,
      'packages/web/test/f999-ui.test.tsx',
    ]);

    assert.deepEqual(
      findings.map((finding) => finding.path),
      [
        `${API_TEST}/f999-regression.test.ts`,
        `${API_TEST}/pr2300-fix.test.js`,
        `${API_TEST}/issue1234-bug.test.mjs`,
        `${API_TEST}/2300-hotfix.test.ts`,
      ],
    );
  });

  it('catches staged and committed git mv into api/test root alongside new files, while allowing legacy edits', () => {
    const root = createRepo();
    const scoped = `${API_TEST}/domains/messaging/f999-scoped.test.ts`;
    const moved = `${API_TEST}/f999-moved.test.ts`;
    const legacy = `${API_TEST}/f041-integration.test.js`;
    writeFixture(root, scoped, '// baseline scoped test\n');
    writeFixture(root, legacy, '// legacy root test\n');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'base');
    git(root, 'checkout', '-b', 'feature');

    writeFixture(root, legacy, '// updated legacy root test\n');
    writeFixture(root, `${API_TEST}/domains/messaging/issue42-scoped.test.ts`);
    git(root, 'add', '.');
    assert.deepEqual(runHostKernelGuards({ root, base: 'main' }), []);

    git(root, 'mv', scoped, moved);
    const staged = runHostKernelGuards({ root, base: 'main' });
    assert.deepEqual(
      staged.map((finding) => finding.path),
      [moved],
    );
    assert.match(staged[0].reason, /domains\/<domain>\/, routes\//);

    const committed = `${API_TEST}/pr2301-committed.test.ts`;
    writeFixture(root, committed);
    git(root, 'add', committed);
    git(root, 'commit', '-m', 'move and add root tests');

    const stagedNew = `${API_TEST}/f999-staged.test.ts`;
    const untracked = `${API_TEST}/issue42-untracked.test.mjs`;
    writeFixture(root, stagedNew);
    git(root, 'add', stagedNew);
    writeFixture(root, untracked);

    const findings = runHostKernelGuards({ root, base: 'main' });
    assert.deepEqual(
      findings.map((finding) => finding.path),
      [moved, stagedNew, untracked, committed],
    );
  });

  it('probes upstream/next, origin/next, upstream/main, then origin/main and warns with none', () => {
    const root = createRepo();
    git(root, 'commit', '--allow-empty', '-m', 'base');
    const base = git(root, 'rev-parse', 'HEAD');

    writeFixture(root, `${DOMAINS}/committed-domain/index.ts`);
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'add domain');
    const head = git(root, 'rev-parse', 'HEAD');

    const candidates = ['upstream/next', 'origin/next', 'upstream/main', 'origin/main'];
    for (const ref of candidates) {
      git(root, 'update-ref', `refs/remotes/${ref}`, base);
    }
    for (const ref of candidates) {
      const remoteRef = `refs/remotes/${ref}`;
      git(root, 'update-ref', remoteRef, head);
      const result = runCli(root);
      assert.equal(result.status, 0, ref);
      assert.equal(result.stderr, '', ref);
      git(root, 'update-ref', '-d', remoteRef);
    }

    writeFixture(root, `${DOMAINS}/local-domain/index.ts`);
    const result = runCli(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no baseline found \(upstream\/next, origin\/next, upstream\/main, origin\/main\)/);
    assert.match(result.stderr, /Checking staged and untracked changes only/);
    assert.match(result.stderr, /\[top-level-domain\] packages\/api\/src\/domains\/local-domain/);
    assert.doesNotMatch(result.stderr, /\[top-level-domain\] packages\/api\/src\/domains\/committed-domain/);
  });

  it('uses the explicit env base ahead of fallback refs and the CLI base ahead of the env', () => {
    const root = createRepo();
    git(root, 'commit', '--allow-empty', '-m', 'base');
    const base = git(root, 'rev-parse', 'HEAD');

    writeFixture(root, `${DOMAINS}/new-domain/index.ts`);
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'add domain');
    git(root, 'update-ref', 'refs/remotes/upstream/next', 'HEAD');

    const fromEnv = runCli(root, [], base);
    assert.equal(fromEnv.status, 1);
    assert.match(fromEnv.stderr, /\[top-level-domain\] packages\/api\/src\/domains\/new-domain/);

    const fromCli = runCli(root, ['--base', 'HEAD'], base);
    assert.equal(fromCli.status, 0);
    assert.equal(fromCli.stderr, '');

    const invalid = runCli(root, ['--base', 'missing-ref'], base);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Cannot resolve Host Kernel Guard baseline "missing-ref" to a commit/);
  });
});
