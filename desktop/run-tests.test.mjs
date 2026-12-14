import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDesktopTestEnv, collectDesktopTestFiles } from './scripts/run-tests.mjs';

const desktopRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(desktopRoot, '..');
const runnerPath = join(desktopRoot, 'scripts', 'run-tests.mjs');

test('buildDesktopTestEnv isolates HOME, USERPROFILE, LOCALAPPDATA, APPDATA and strips instance root', () => {
  const tempHome = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-env-unit-')));
  try {
    const env = buildDesktopTestEnv(
      {
        HOME: '/real/home',
        USERPROFILE: 'C:\\Users\\real',
        LOCALAPPDATA: 'C:\\Users\\real\\AppData\\Local',
        APPDATA: 'C:\\Users\\real\\AppData\\Roaming',
        CAT_CAFE_DESKTOP_INSTANCE_ROOT: 'C:\\real-instance',
        FRONTEND_PORT: '5100',
        API_SERVER_PORT: '5101',
        REDIS_PORT: '6379',
      },
      tempHome,
    );
    assert.equal(env.HOME, tempHome);
    assert.equal(env.USERPROFILE, tempHome);
    assert.equal(env.LOCALAPPDATA, join(tempHome, 'AppData', 'Local'));
    assert.equal(env.APPDATA, join(tempHome, 'AppData', 'Roaming'));
    assert.equal(env.CAT_CAFE_DESKTOP_INSTANCE_ROOT, undefined);
    assert.equal(env.FRONTEND_PORT, undefined);
    assert.equal(env.API_SERVER_PORT, undefined);
    assert.equal(env.REDIS_PORT, undefined);
    assert.equal(env.REDIS_URL, 'redis://127.0.0.1:0');
  } finally {
    rmSync(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('desktop runner isolates service-manager.js logs away from inherited profile and instance root', () => {
  const sentinelRoot = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-sentinel-')));
  const tempHome = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-runner-temp-')));
  try {
    const childEnv = buildDesktopTestEnv(
      {
        ...process.env,
        HOME: join(sentinelRoot, 'home'),
        USERPROFILE: join(sentinelRoot, 'profile'),
        LOCALAPPDATA: join(sentinelRoot, 'localappdata'),
        APPDATA: join(sentinelRoot, 'appdata'),
        CAT_CAFE_DESKTOP_INSTANCE_ROOT: join(sentinelRoot, 'instance-root'),
        FRONTEND_PORT: '5190',
        API_SERVER_PORT: '5191',
        REDIS_PORT: '6391',
      },
      tempHome,
    );

    const probe = spawnSync(
      process.execPath,
      ['-e', 'const ServiceManager = require("./desktop/service-manager"); console.log(ServiceManager.USER_DATA_DIR);'],
      {
        cwd: repoRoot,
        env: childEnv,
        encoding: 'utf8',
      },
    );
    assert.equal(probe.status, 0, probe.stderr);
    const resolvedDir = realpathSync(probe.stdout.trim());
    assert.ok(
      resolvedDir.startsWith(tempHome),
      `Expected ServiceManager.USER_DATA_DIR (${resolvedDir}) to be inside tempHome (${tempHome})`,
    );
    assert.deepEqual(
      readdirSync(sentinelRoot),
      [],
      'Expected desktop test env to leave inherited profile and instance root untouched',
    );
  } finally {
    rmSync(sentinelRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('desktop runner discovers subdirectory and ESM/CJS tests and executes plugin-network-bridge isolated', () => {
  const discovered = collectDesktopTestFiles(desktopRoot);
  assert.ok(discovered.includes('desktop/plugin-network-bridge.test.js'));
  assert.ok(discovered.some((f) => f.startsWith('desktop/companion-live/') && f.endsWith('.test.cjs')));
  assert.ok(discovered.some((f) => f.endsWith('.test.mjs')));

  const sentinelRoot = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-e2e-sentinel-')));
  try {
    const res = spawnSync(process.execPath, [runnerPath, 'desktop/plugin-network-bridge.test.js'], {
      cwd: repoRoot,
      env: {
        ...process.env,
        HOME: join(sentinelRoot, 'home'),
        USERPROFILE: join(sentinelRoot, 'profile'),
        LOCALAPPDATA: join(sentinelRoot, 'localappdata'),
        APPDATA: join(sentinelRoot, 'appdata'),
        CAT_CAFE_DESKTOP_INSTANCE_ROOT: join(sentinelRoot, 'instance-root'),
        FRONTEND_PORT: '5192',
        API_SERVER_PORT: '5193',
        REDIS_PORT: '6393',
      },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.deepEqual(
      readdirSync(sentinelRoot),
      [],
      'Running plugin-network-bridge.test.js via run-tests.mjs must not touch inherited profile/instance root',
    );
  } finally {
    rmSync(sentinelRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
