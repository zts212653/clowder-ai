import assert from 'node:assert/strict';
import { mkdtemp, lstat, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { createWin32PrivateDirectoryAsync, resetWin32SecurityCacheForTest } from '../../dist/config/win32-fs-security.js';
import { requirePrivateLaunchDirectory } from '../../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';

const roots: string[] = [];
const windows = process.platform === 'win32';

afterEach(async () => {
  resetWin32SecurityCacheForTest();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test(
  'icacls private directories pass the launch gatekeeper and cold creates settle under 2s',
  { skip: !windows },
  async () => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), 'win32-icacls-private-')));
    roots.push(parent);
    const homes = [1, 2, 3].map((index) => join(parent, `agent-launch-${index}`));
    const started = performance.now();
    await Promise.all(
      homes.map(async (home) => {
        await createWin32PrivateDirectoryAsync(home);
        // The exact production admission that rejected Codex before the fix.
        await requirePrivateLaunchDirectory(home);
      }),
    );
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 2_000, `cold private-directory admission took ${Math.round(elapsed)}ms`);
    for (const home of homes) assert.equal((await lstat(home)).isDirectory(), true);
  },
);

test('repeated verification of an unchanged private directory reuses the stat-keyed decision', { skip: !windows }, async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'win32-icacls-cache-')));
  roots.push(parent);
  const home = join(parent, 'agent-launch-cache');
  await createWin32PrivateDirectoryAsync(home);
  await requirePrivateLaunchDirectory(home);
  const started = performance.now();
  for (let index = 0; index < 20; index += 1) await requirePrivateLaunchDirectory(home);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1_000, `20 cached verifications took ${Math.round(elapsed)}ms`);
});
