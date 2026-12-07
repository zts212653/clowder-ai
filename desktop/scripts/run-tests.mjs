#!/usr/bin/env node
/**
 * Auto-discovers and runs all unit/contract tests under `desktop/` with an
 * isolated temporary profile (HOME / USERPROFILE / LOCALAPPDATA / APPDATA),
 * cleared desktop instance-root overrides, and non-routable Redis address so
 * tests never touch local user state or Windows desktop logs.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(desktopRoot, '..');
const require = createRequire(import.meta.url);

const TEST_FILE_RE = /\.test\.(?:js|mjs|cjs)$/u;
const DESKTOP_DEP_TESTS = new Map([['desktop/startup-recovery-actions.test.js', 'fflate']]);

export const DESKTOP_ISOLATED_ENV_CLEARED = [
  'CAT_CAFE_DESKTOP_INSTANCE_ROOT',
  'FRONTEND_PORT',
  'API_SERVER_PORT',
  'REDIS_PORT',
];

function hasPackage(pkgName) {
  try {
    require.resolve(pkgName, { paths: [desktopRoot, repoRoot] });
    return true;
  } catch {
    return false;
  }
}

export function collectDesktopTestFiles(dir = desktopRoot) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectDesktopTestFiles(full));
    } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
      out.push(relative(repoRoot, full).split('\\').join('/'));
    }
  }
  return out.sort();
}

export function buildDesktopTestEnv(baseEnv, tempHome) {
  const env = { ...baseEnv };
  for (const key of DESKTOP_ISOLATED_ENV_CLEARED) delete env[key];
  delete env.NODE_TEST_CONTEXT;
  const localAppData = join(tempHome, 'AppData', 'Local');
  const appData = join(tempHome, 'AppData', 'Roaming');
  mkdirSync(localAppData, { recursive: true });
  mkdirSync(appData, { recursive: true });
  return {
    ...env,
    HOME: tempHome,
    USERPROFILE: tempHome,
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    CAT_CAFE_TEST_SANDBOX: '1',
    NODE_ENV: 'test',
    REDIS_URL: 'redis://127.0.0.1:0',
    CAT_CAFE_DISABLE_SHARED_STATE_PREFLIGHT: '1',
  };
}

function main() {
  const args = process.argv.slice(2);
  const listOnly = args.includes('--list');
  const explicitTargets = args.filter((arg) => !arg.startsWith('-'));

  const discovered = explicitTargets.length > 0 ? explicitTargets : collectDesktopTestFiles(desktopRoot);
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

  if (listOnly) {
    for (const f of selected) console.log(f);
    return;
  }

  if (skipped.length > 0) {
    console.log(`[desktop/test] Skipping ${skipped.length} test(s) missing optional desktop install:`);
    for (const note of skipped) console.log(`  - ${note}`);
  }

  const concurrency = Math.max(1, Math.min(4, availableParallelism()));
  const tempHome = realpathSync(mkdtempSync(join(tmpdir(), 'cat-cafe-desktop-test-')));
  try {
    console.log(`[desktop/test] Running ${selected.length} test file(s) (concurrency=${concurrency})...`);
    const res = spawnSync(
      process.execPath,
      ['--test', `--test-concurrency=${concurrency}`, '--test-timeout=30000', ...selected],
      {
        cwd: repoRoot,
        env: buildDesktopTestEnv(process.env, tempHome),
        stdio: 'inherit',
      },
    );
    if (res.error) throw res.error;
    process.exitCode = res.status ?? 1;
  } finally {
    rmSync(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
