import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { isolateKimiTestEnvironment } from './helpers/kimi-test-environment.js';

after(isolateKimiTestEnvironment());

const { readKimiConfiguredModel, readKimiModelConfigInfo } = await import(
  '../dist/domains/cats/services/agents/providers/kimi-config.js'
);
const { invalidateCliCommand } = await import('../dist/utils/cli-resolve.js');

const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PATH',
  'KIMI_CODE_HOME',
  'KIMI_SHARE_DIR',
  'KIMI_CONFIG_FILE',
  'CAT_CAFE_MCP_SERVER_PATH',
];

const NATIVE_MODEL_CONFIG =
  'default_model="fixture-native"\n[models."fixture-native"]\ncapabilities=["thinking","image_in"]\nmax_context_size=424242\n';

/**
 * A native kimi-code fixture that owns the whole HOME/PATH surface.
 * Only `kimi` is planted on PATH, so dispatch resolves the native flavor even
 * when the developer machine has a legacy `kimi-cli` installed.
 */
function nativeKimiFixture(t, { config } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'kimi-native-model-identity-'));
  const bin = join(root, 'bin');
  const shareDir = join(root, '.kimi-code');
  mkdirSync(bin, { recursive: true });
  mkdirSync(shareDir, { recursive: true });
  const cli = join(bin, 'kimi');
  writeFileSync(cli, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  chmodSync(cli, 0o755);
  if (config !== undefined) writeFileSync(join(shareDir, 'config.toml'), config);
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.APPDATA = root;
  process.env.LOCALAPPDATA = root;
  process.env.PATH = bin;
  process.env.KIMI_CODE_HOME = shareDir;
  delete process.env.KIMI_SHARE_DIR;
  delete process.env.KIMI_CONFIG_FILE;
  process.env.CAT_CAFE_MCP_SERVER_PATH = '';
  invalidateCliCommand('kimi');
  invalidateCliCommand('kimi-cli');
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    invalidateCliCommand('kimi');
    invalidateCliCommand('kimi-cli');
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { root, shareDir };
}

test('native model identity and its metadata come from the selected Kimi configuration', (t) => {
  nativeKimiFixture(t, { config: NATIVE_MODEL_CONFIG });
  assert.equal(readKimiConfiguredModel(), 'fixture-native');
  assert.deepEqual(readKimiModelConfigInfo('fixture-native'), {
    defaultThinking: true,
    capabilities: ['thinking', 'image_in'],
    maxContextSize: 424242,
  });
});

test('native mode preserves unknown model identity and context when its configuration is absent', (t) => {
  nativeKimiFixture(t);
  assert.equal(readKimiConfiguredModel(), undefined);
  assert.equal(readKimiModelConfigInfo('fixture-native').maxContextSize, undefined);
});
