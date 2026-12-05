import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { discoverAdditionalRuntimes } from '../dist/routes/native-additional-runtimes.js';

test('a known Kimi boolean model advertises no tiers instead of an unknown capability', () => {
  const root = mkdtempSync(join(tmpdir(), 'kimi-no-tiers-'));
  const previous = process.env.KIMI_CODE_HOME;
  process.env.KIMI_CODE_HOME = root;
  try {
    writeFileSync(
      join(root, 'config.toml'),
      'default_model="boolean-model"\n[models.boolean-model]\nmodel="kimi-for-coding"\n',
    );
    const [runtime] = discoverAdditionalRuntimes(root, () => null);
    assert.deepEqual(runtime.modelCatalog[0].efforts, []);
    assert.equal(runtime.configuredEffort, undefined);
  } finally {
    if (previous === undefined) delete process.env.KIMI_CODE_HOME;
    else process.env.KIMI_CODE_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('detects Kimi without disclosing authentication or probing OpenCode or retired Pi', () => {
  const root = mkdtempSync(join(tmpdir(), 'additional-runtime-'));
  const keys = ['KIMI_CODE_HOME', 'KIMI_SHARE_DIR', 'KIMI_CONFIG_FILE'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  try {
    mkdirSync(join(root, '.kimi-code'), { recursive: true });
    writeFileSync(
      join(root, '.kimi-code/config.toml'),
      'default_model="kimi-code/k3.1-pro"\n[thinking]\nenabled=true\neffort="high"\n[models."kimi-code/k3.1-pro"]\nprovider="native"\nsupport_efforts=["low","high","max"]\ndefault_effort="low"\n[providers.native]\napi_key="sensitive-sentinel"\n',
    );
    const command = (name) => join(root, `${name}.cmd`);
    const found = discoverAdditionalRuntimes(root, command);
    assert.deepEqual(
      found.map((r) => r.id),
      ['kimi'],
    );
    assert.deepEqual(
      found.slice(0, 1).map((r) => r.configuredModel),
      ['kimi-code/k3.1-pro'],
    );
    assert.equal(found[0].configuredEffort, 'high');
    assert.deepEqual(
      found[0].modelCatalog[0].efforts.map((item) => item.value),
      ['low', 'high', 'max'],
    );
    assert.doesNotMatch(JSON.stringify(found), /sensitive-sentinel|api_key/);
    // Current kimi-code migrates to ~/.kimi-code; the old ~/.kimi may still exist.
    writeFileSync(join(root, '.kimi-code/config.toml'), 'default_model="native-current-model"\n');
    const modernOnly = (name) => (name === 'kimi-cli' ? null : command(name));
    assert.equal(discoverAdditionalRuntimes(root, modernOnly)[0].configuredModel, 'native-current-model');
  } finally {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
  }
});
