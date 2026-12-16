/**
 * First-run client detection availability tests (P105 / LL-055).
 *
 * Locks in:
 * - A PATH hit only counts when it resolves to a real, readable, non-zero-byte
 *   binary/shim; missing, zero-byte and unreadable shims are not runnable.
 * - An empty config directory (or empty/zero-byte/`{}` metadata) is not
 *   configured.
 * - Leftover substantive config without a runnable binary is `stale` and is
 *   excluded from `getInstalledClients`.
 * - A real binary plus substantive config is available, and env API keys keep
 *   their existing configured/authenticated behavior.
 * - Detection stays spawn-free (the candidate binary is only stat/access
 *   checked, never executed).
 */

import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const { detectAvailableClients, getInstalledClients, isRunnableBinary } = await import(
  '../dist/domains/cats/services/first-run-quest/client-detection.js'
);

const tempRoots = [];
async function tempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

after(async () => {
  for (const dir of tempRoots) {
    await rm(dir, { recursive: true, force: true });
  }
});

const claudeCreds = { claudeAiOauth: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh' } };
const codexCreds = { tokens: { access_token: 'fixture-access', refresh_token: 'fixture-refresh' } };

async function seedSubstantiveConfigs(home) {
  await mkdir(join(home, '.claude'), { recursive: true });
  await writeFile(join(home, '.claude', '.credentials.json'), JSON.stringify(claudeCreds));

  await mkdir(join(home, '.codex'), { recursive: true });
  await writeFile(join(home, '.codex', 'auth.json'), JSON.stringify(codexCreds));

  await mkdir(join(home, '.gemini'), { recursive: true });
  await writeFile(
    join(home, '.gemini', 'oauth_creds.json'),
    JSON.stringify({ access_token: 'fixture-access', refresh_token: 'fixture-refresh' }),
  );

  await mkdir(join(home, '.local', 'share', 'opencode'), { recursive: true });
  await writeFile(
    join(home, '.local', 'share', 'opencode', 'auth.json'),
    JSON.stringify({ anthropic: { type: 'oauth', access: 'fixture-access', refresh: 'fixture-refresh' } }),
  );

  await mkdir(join(home, '.kimi-code'), { recursive: true });
  await writeFile(join(home, '.kimi-code', 'config.toml'), 'model = "kimi-for-coding"\n');
}

function findClient(clients, id) {
  const client = clients.find((entry) => entry.client === id);
  assert.ok(client, `client ${id} missing from detection result`);
  return client;
}

test('missing, zero-byte, unreadable or non-file PATH shims are not runnable', async () => {
  const dir = await tempDir('cat-cafe-client-shim-');
  const missing = join(dir, 'missing-claude');
  const zeroByte = join(dir, 'claude-zero');
  const directory = await tempDir('cat-cafe-client-dir-');
  await writeFile(zeroByte, '');

  for (const candidate of [missing, zeroByte, directory]) {
    const result = await detectAvailableClients({
      existsOnPath: async (cli) => (cli === 'claude' ? candidate : null),
      auth: { homeDir: dir, env: {} },
    });
    const claude = findClient(result, 'claude');
    assert.equal(claude.runnable, false, `${candidate} must not be runnable`);
    assert.equal(claude.installed, false);
    assert.equal(claude.binaryPath, undefined);
    assert.equal(claude.diagnostics?.source, 'injected');
  }

  if (process.platform !== 'win32') {
    const unreadable = join(dir, 'claude-unreadable');
    await writeFile(unreadable, '#!/bin/sh\nexit 0\n');
    await chmod(unreadable, 0o000);
    try {
      const result = await detectAvailableClients({
        existsOnPath: async (cli) => (cli === 'claude' ? unreadable : null),
        auth: { homeDir: dir, env: {} },
      });
      const claude = findClient(result, 'claude');
      assert.equal(claude.runnable, false, 'unreadable shim must not be runnable');
      assert.equal(claude.binaryPath, undefined);
    } finally {
      await chmod(unreadable, 0o600);
    }
  }

  // Cross-platform: read access denied at the fs boundary also fails validation
  // (Windows accessSync does not enforce ACLs, so the probe seam pins the rule).
  const denied = isRunnableBinary('/fixture/denied-binary', {
    stat: () => ({ isFile: () => true, size: 32 }),
    access: () => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    },
  });
  assert.equal(denied, false, 'unreadable file must not be runnable');
});

test('an empty config directory or empty metadata is not configured', async () => {
  const home = await tempDir('cat-cafe-empty-home-');
  await mkdir(join(home, '.claude'), { recursive: true });
  await mkdir(join(home, '.codex'), { recursive: true });
  await writeFile(join(home, '.codex', 'auth.json'), ''); // zero-byte shell file
  await mkdir(join(home, '.local', 'share', 'opencode'), { recursive: true });
  await writeFile(join(home, '.local', 'share', 'opencode', 'auth.json'), '{}'); // empty shell object

  const result = await detectAvailableClients({
    existsOnPath: async () => null,
    auth: { homeDir: home, env: {} },
  });
  for (const id of ['claude', 'codex', 'gemini', 'opencode', 'kimi']) {
    const client = findClient(result, id);
    assert.equal(client.configured, false, `${id} empty shell must not be configured`);
    assert.equal(client.authenticated, false);
    assert.equal(client.stale, false);
    assert.equal(client.runnable, false);
    assert.equal(client.installed, false);
  }
});

test('leftover config without a runnable binary is stale and excluded from getInstalledClients', async () => {
  const home = await tempDir('cat-cafe-stale-home-');
  const binDir = await tempDir('cat-cafe-stale-bin-');
  await seedSubstantiveConfigs(home);
  const missing = join(binDir, 'missing-claude');
  const zeroByte = join(binDir, 'codex-zero');
  await writeFile(zeroByte, '');

  const deps = {
    existsOnPath: async (cli) => (cli === 'claude' ? missing : cli === 'codex' ? zeroByte : null),
    auth: { homeDir: home, env: {} },
  };
  const result = await detectAvailableClients(deps);
  for (const id of ['claude', 'codex', 'gemini', 'opencode', 'kimi']) {
    const client = findClient(result, id);
    assert.equal(client.configured, true, `${id} leftover config should be configured`);
    assert.equal(client.stale, true, `${id} leftover config should be stale`);
    assert.equal(client.runnable, false);
    assert.equal(client.installed, false);
    assert.equal(client.binaryPath, undefined);
  }

  // Authentication metadata is still reported as before; stale is orthogonal.
  assert.equal(findClient(result, 'claude').authenticated, true);
  assert.equal(findClient(result, 'codex').authenticated, true);
  assert.equal(findClient(result, 'gemini').authenticated, true);
  assert.equal(findClient(result, 'opencode').authenticated, true);
  assert.equal(findClient(result, 'kimi').authenticated, false);

  const installed = await getInstalledClients(deps);
  assert.deepEqual(installed, [], 'stale clients must not be counted as installed/available');
});

test('real binary path plus substantive config is available', async () => {
  const home = await tempDir('cat-cafe-available-home-');
  const binDir = await tempDir('cat-cafe-available-bin-');
  await seedSubstantiveConfigs(home);
  const claudeBinary = join(binDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  await writeFile(claudeBinary, process.platform === 'win32' ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n');
  if (process.platform !== 'win32') await chmod(claudeBinary, 0o755);

  const deps = {
    existsOnPath: async (cli) => (cli === 'claude' ? claudeBinary : null),
    auth: { homeDir: home, env: {} },
  };
  const result = await detectAvailableClients(deps);
  const claude = findClient(result, 'claude');
  assert.equal(claude.runnable, true);
  assert.equal(claude.installed, true);
  assert.equal(claude.configured, true);
  assert.equal(claude.authenticated, true);
  assert.equal(claude.stale, false);
  assert.equal(claude.binaryPath, claudeBinary);
  assert.equal(claude.authType, 'native');
  assert.equal(claude.diagnostics?.source, 'injected');

  const installed = await getInstalledClients(deps);
  assert.deepEqual(
    installed.map((client) => client.client),
    ['claude'],
  );
  // Other clients still have substantive config but no binary -> stale, not available.
  assert.equal(findClient(result, 'codex').stale, true);
});

test('env API key still counts as configured and authenticated', async () => {
  const home = await tempDir('cat-cafe-env-home-');
  const binDir = await tempDir('cat-cafe-env-bin-');
  const claudeBinary = join(binDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  await writeFile(claudeBinary, process.platform === 'win32' ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n');

  const result = await detectAvailableClients({
    existsOnPath: async (cli) => (cli === 'claude' ? claudeBinary : null),
    auth: { homeDir: home, env: { ANTHROPIC_API_KEY: 'sk-fixture-key' } },
  });
  const claude = findClient(result, 'claude');
  assert.equal(claude.hasApiKey, true);
  assert.equal(claude.authenticated, true);
  assert.equal(claude.configured, true);
  assert.equal(claude.authType, 'environment');
  assert.equal(claude.runnable, true);
  assert.equal(claude.stale, false);

  // OpenCode shares ANTHROPIC_API_KEY but has no binary here: env config is
  // still detected (configured/authenticated), yet not counted as runnable.
  const opencode = findClient(result, 'opencode');
  assert.equal(opencode.hasApiKey, true);
  assert.equal(opencode.configured, true);
  assert.equal(opencode.runnable, false);
  assert.equal(opencode.stale, true);
});
