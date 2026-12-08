import '../../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendLocalImagePathHints } from '../../../dist/domains/cats/services/agents/providers/image-cli-bridge.js';
import { isKimiNativeL0ChannelAvailable } from '../../../dist/domains/cats/services/agents/providers/kimi-l0-agent-file.js';
import { discoverAdditionalRuntimes } from '../../../dist/routes/native-additional-runtimes.js';
import { invalidateCliCommand } from '../../../dist/utils/cli-resolve.js';
import { resolveKimiCliRuntime } from '../../../dist/utils/kimi-cli-runtime.js';
import { isolateKimiTestEnvironment } from '../../helpers/kimi-test-environment.js';

function fixture(t, modern = true) {
  const restore = isolateKimiTestEnvironment();
  const root = mkdtempSync(join(tmpdir(), 'kimi-native-only-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  for (const command of modern ? ['kimi-cli', 'kimi'] : ['kimi-cli']) {
    const file = join(bin, command);
    writeFileSync(file, '#!/bin/sh\nexit 0\n');
    chmodSync(file, 0o755);
  }
  process.env.PATH = bin;
  for (const name of ['kimi', 'kimi-cli']) invalidateCliCommand(name);
  t.after(() => {
    restore();
    for (const name of ['kimi', 'kimi-cli']) invalidateCliCommand(name);
    rmSync(root, { recursive: true, force: true });
  });
  return bin;
}

test('discovery and native identity choose Kimi Code when an obsolete shim also exists', (t) => {
  const bin = fixture(t);
  const [found] = discoverAdditionalRuntimes();
  assert.equal(found.command, join(bin, 'kimi'));
  assert.equal(isKimiNativeL0ChannelAvailable(), true);
});

test('an obsolete kimi-cli shim alone is not a supported Kimi installation', (t) => {
  fixture(t, false);
  assert.equal(resolveKimiCliRuntime(), null);
  assert.equal(discoverAdditionalRuntimes()[0].installed, false);
  assert.equal(isKimiNativeL0ChannelAvailable(), false);
});

test('the prompt image bridge retains original text and adds only specified local image paths', () => {
  const prompt = 'Synthetic prompt for the native tool';
  assert.equal(appendLocalImagePathHints(prompt, []), prompt);
  const result = appendLocalImagePathHints(prompt, ['/fixture/image-a.png', '/fixture/image-b.png']);
  assert.ok(result.includes(prompt));
  assert.match(result, /image-a\.png/);
  assert.match(result, /image-b\.png/);
});
