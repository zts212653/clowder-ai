import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const matrixUrl = new URL('../../../dist/domains/services/recommendation-matrix-data.js', import.meta.url).href;

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'cat-cafe-recommendation-shell-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return root;
}

function runShell(cwd, runtimeRoot) {
  const code = 'const { SERVICE_MATRIX } = await import(process.argv[1]); console.log(JSON.stringify(Object.keys(SERVICE_MATRIX)))';
  const args = ['--input-type=module', '--eval', code, matrixUrl];
  const env = { ...process.env };
  if (runtimeRoot === undefined) delete env.CAT_CAFE_RUNTIME_ROOT;
  else env.CAT_CAFE_RUNTIME_ROOT = runtimeRoot;
  return spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env, timeout: 20_000, windowsHide: true });
}

test('an independent desktop shell reads the matrix from its trusted runtime root', (t) => {
  const root = makeRoot(t);
  const shellRoot = join(root, 'shell');
  mkdirSync(join(shellRoot, 'scripts', 'services'), { recursive: true });
  writeFileSync(
    join(shellRoot, 'scripts', 'services', 'recommendation-matrix.yaml'),
    'services:\n  independent-shell-fixture: []\n',
  );

  const child = runShell(root, shellRoot);

  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim()), ['independent-shell-fixture']);
});

test('a missing matrix under the trusted runtime root fails closed instead of falling back', (t) => {
  const root = makeRoot(t);
  const shellRoot = join(root, 'shell');
  mkdirSync(shellRoot);

  const child = runShell(root, shellRoot);

  assert.notEqual(child.status, 0);
  assert.equal(child.stdout.trim(), '');
  assert.match(child.stderr, /ENOENT/);
  assert.ok(
    child.stderr.includes(join(shellRoot, 'scripts', 'services', 'recommendation-matrix.yaml')),
    `expected the missing trusted-shell path in stderr: ${child.stderr}`,
  );
});

test('a non-desktop checkout keeps resolving the matrix from the module location', (t) => {
  const root = makeRoot(t);

  const child = runShell(root, undefined);

  assert.equal(child.status, 0, child.stderr);
  assert.ok(JSON.parse(child.stdout.trim()).includes('whisper-stt'));
});
