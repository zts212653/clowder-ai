#!/usr/bin/env node
/**
 * Auto-discovers and runs all unit/contract tests under `desktop/` with an
 * isolated temporary HOME and non-routable Redis address so tests never touch
 * local user state.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(desktopRoot, '..');
const require = createRequire(import.meta.url);

const TEST_FILE_RE = /\.test\.(?:js|mjs|cjs)$/u;
const DESKTOP_DEP_TESTS = new Map([['desktop/startup-recovery-actions.test.js', 'fflate']]);

function hasPackage(pkgName) {
  try {
    require.resolve(pkgName, { paths: [desktopRoot, repoRoot] });
    return true;
  } catch {
    return false;
  }
}

function collectTestFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTestFiles(full));
    } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
      out.push(relative(repoRoot, full).split('\\').join('/'));
    }
  }
  return out.sort();
}

const discovered = collectTestFiles(desktopRoot);
const skipped = [];
const selected = [];
for (const rel of discovered) {
  const dep = DESKTOP_DEP_TESTS.get(rel);
  if (dep && !hasPackage(dep)) {
    skipped.push(`${rel} (requires desktop dependency "${dep}")`);
    continue;
  }
  selected.push(rel);
}

if (process.argv.includes('--list')) {
  for (const f of selected) console.log(f);
  process.exit(0);
}

if (skipped.length > 0) {
  console.log(`[desktop/test] Skipping ${skipped.length} test(s) missing optional desktop install:`);
  for (const note of skipped) console.log(`  - ${note}`);
}

const tempHome = mkdtempSync(join(tmpdir(), 'cat-cafe-desktop-test-'));
try {
  console.log(`[desktop/test] Running ${selected.length} test file(s)...`);
  const res = spawnSync(process.execPath, ['--test', '--test-concurrency=6', '--test-timeout=30000', ...selected], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: tempHome,
      NODE_ENV: 'test',
      REDIS_URL: 'redis://127.0.0.1:0',
      CAT_CAFE_DISABLE_SHARED_STATE_PREFLIGHT: '1',
    },
    stdio: 'inherit',
  });
  if (res.error) throw res.error;
  process.exitCode = res.status ?? 1;
} finally {
  rmSync(tempHome, { recursive: true, force: true });
}
