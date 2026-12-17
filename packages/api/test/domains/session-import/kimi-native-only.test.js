import '../../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { invalidateCliCommand, resolveCliCommand } from '../../../dist/utils/cli-resolve.js';
import { resolveKimiCliRuntime } from '../../../dist/utils/kimi-cli-runtime.js';
import { setupBundledOfficialAgentRuntime } from '../../helpers/bundled-official-agent-runtime.js';
import { isolateKimiTestEnvironment } from '../../helpers/kimi-test-environment.js';

const ref = { pluginId: 'official.agent-kimi', contributionId: 'kimi' };

function fixture(t, modern = true) {
  const restore = isolateKimiTestEnvironment();
  const root = mkdtempSync(join(tmpdir(), 'kimi-native-only-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  for (const command of modern ? ['kimi-cli', 'kimi'] : ['kimi-cli']) {
    const file = join(bin, process.platform === 'win32' ? `${command}.exe` : command);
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

test('the signed adapter detects Kimi Code alongside an obsolete shim without launching either', async (t) => {
  const { runtime } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
  fixture(t);
  assert.equal((await runtime.agentAdaptersV2.detect(ref)).status, 'ready');
  assert.notEqual(resolveCliCommand('kimi'), null);
});

test('the signed adapter and account login ignore a standalone obsolete kimi-cli shim', async (t) => {
  const { runtime } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
  fixture(t, false);
  assert.equal(resolveKimiCliRuntime(), null);
  assert.equal((await runtime.agentAdaptersV2.detect(ref)).status, 'not-installed');
  assert.equal(resolveCliCommand('kimi'), null);
});
