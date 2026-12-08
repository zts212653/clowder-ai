import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  readKimiConfiguredModel,
  readKimiContextUsedTokens,
  readKimiModelConfigInfo,
} from '../dist/domains/cats/services/agents/providers/kimi-config.js';
import { grantKimiCatalog } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-kimi-native-grant.js';
import { discoverAdditionalRuntimes } from '../dist/routes/native-additional-runtimes.js';
import { invalidateCliCommand } from '../dist/utils/cli-resolve.js';
import { resolveKimiCliRuntime, resolveKimiRuntimePaths } from '../dist/utils/kimi-cli-runtime.js';

function fixture(t, { legacy = false, modernConfig = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'kimi-default-home-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const keys = [
    'PATH',
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'KIMI_CODE_HOME',
    'KIMI_SHARE_DIR',
    'KIMI_CONFIG_FILE',
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) process.env[key] = root;
  process.env.PATH = bin;
  for (const command of legacy ? ['kimi', 'kimi-cli'] : ['kimi']) {
    const file = join(bin, command);
    writeFileSync(file, '#!/bin/sh\nexit 0\n');
    chmodSync(file, 0o755);
  }
  for (const [directory, alias, window] of [
    ['.kimi', 'legacy-alias', 12345],
    ['.kimi-code', 'modern-alias', 45678],
  ]) {
    if (directory === '.kimi-code' && !modernConfig) continue;
    mkdirSync(join(root, directory));
    writeFileSync(
      join(root, directory, 'config.toml'),
      `default_model="${alias}"\n[models."${alias}"]\nmax_context_size=${window}\n`,
    );
  }
  for (const command of ['kimi-cli', 'kimi']) invalidateCliCommand(command);
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    for (const command of ['kimi-cli', 'kimi']) invalidateCliCommand(command);
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { root, bin };
}

test('the Kimi catalog uses the modern CLI home when both configuration directories exist', async (t) => {
  const { bin } = fixture(t);
  const [found] = discoverAdditionalRuntimes();
  assert.equal(found.command, join(bin, 'kimi'));
  assert.deepEqual(found.models, []);
  const catalog = await grantKimiCatalog(t.signal).readCatalog(t.signal);
  assert.equal(catalog.defaultModel, 'modern-alias');
});

test('modern CLI without a config never borrows stale legacy metadata', async (t) => {
  const { bin } = fixture(t, { modernConfig: false });
  const [found] = discoverAdditionalRuntimes();
  assert.equal(found.command, join(bin, 'kimi'));
  assert.deepEqual(found.models, []);
  assert.deepEqual(await grantKimiCatalog(t.signal).readCatalog(t.signal), { models: [] });
});

test('discovery and dispatch ignore an obsolete shim when Kimi Code is installed', (t) => {
  const { bin } = fixture(t, { legacy: true });
  const [found] = discoverAdditionalRuntimes();
  assert.equal(found.command, join(bin, 'kimi'));
  assert.equal(resolveKimiCliRuntime()?.command, found.command);
});

test('native paths ignore retired share/config environment variables', (t) => {
  const { root } = fixture(t);
  const modernHome = join(root, 'custom-modern');
  const env = {
    KIMI_CODE_HOME: modernHome,
    KIMI_SHARE_DIR: join(root, 'old-share'),
    KIMI_CONFIG_FILE: join(root, 'old.toml'),
  };
  assert.deepEqual(resolveKimiRuntimePaths(env), { shareDir: modernHome, configPath: join(modernHome, 'config.toml') });
  assert.equal(resolveKimiRuntimePaths({ KIMI_SHARE_DIR: env.KIMI_SHARE_DIR }).shareDir, join(root, '.kimi-code'));
});

test('account-specific OS home affects the native default without inventing an authentication override', (t) => {
  const { root } = fixture(t);
  const accountHome = join(root, 'account-home');
  const env = { HOME: accountHome, USERPROFILE: accountHome };
  const paths = resolveKimiRuntimePaths(env);
  assert.equal(paths.shareDir, join(accountHome, '.kimi-code'));
  assert.equal(paths.configPath, join(accountHome, '.kimi-code', 'config.toml'));
  assert.deepEqual(env, { HOME: accountHome, USERPROFILE: accountHome });
});

test('native model and context reads stay on the modern HOME with an obsolete shim present', async (t) => {
  const { root } = fixture(t, { legacy: true });
  const modern = join(root, '.kimi-code');
  const legacy = join(root, '.kimi');
  const known = join(modern, 'sessions', 'owned-project', 'owned-session');
  const stale = join(legacy, 'sessions', 'stale-project', 'legacy-session');
  for (const directory of [known, stale]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(known, 'context.jsonl'), '{"role":"_usage","token_count":37}\n');
  writeFileSync(join(stale, 'context.jsonl'), '{"role":"_usage","token_count":999}\n');
  const paths = resolveKimiRuntimePaths({ KIMI_SHARE_DIR: legacy });
  assert.equal(readKimiConfiguredModel(undefined, paths), 'modern-alias');
  assert.equal(readKimiModelConfigInfo('modern-alias', undefined, paths).maxContextSize, 45678);
  assert.equal(await readKimiContextUsedTokens('owned-session', undefined, paths), 37);
  assert.equal(await readKimiContextUsedTokens('legacy-session', undefined, paths), undefined);
});
