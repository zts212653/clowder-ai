import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createAcpServiceForConfig } from '../../dist/domains/cats/services/agents/providers/acp/AcpServiceFactory.js';
import {
  prepareDshTurnPatch,
  verifyDshTurnPatch,
} from '../../dist/domains/cats/services/agents/providers/acp/dsh/dsh-turn-patch.js';

const selection = '["deepseek-official","deepseek-flash"]';

function desktopFixture() {
  const root = mkdtempSync(join(tmpdir(), 'issue1947-turn-admission-'));
  const command = join(root, 'desktop/resources/runtime/cli/bin/dsh.cmd');
  const manifest = join(root, 'desktop/resources/runtime/primary-runtime/runtime.json');
  mkdirSync(dirname(command), { recursive: true });
  mkdirSync(dirname(manifest), { recursive: true });
  writeFileSync(
    command,
    [
      '@echo off',
      'setlocal DisableDelayedExpansion',
      'set "ELECTRON_RUN_AS_NODE=1"',
      '"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" --expose-internals "%~dp0..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*',
      'exit /b %errorlevel%',
    ].join('\n'),
    { mode: 0o700 },
  );
  writeFileSync(join(root, 'desktop/DeepSeek Harness.exe'), '');
  writeFileSync(join(root, 'desktop/resources/app.asar'), '');
  writeFileSync(manifest, JSON.stringify({ desktopVersion: '0.2.2-rc.1' }));
  return { root, command, manifest };
}

test('ordinary ACP never confers DSH startup overlays or turn input from a Desktop launcher name', async (t) => {
  const { root, command, manifest } = desktopFixture();
  const pools = new Map();
  const services = [];
  const compatibility = process.env.CAT_CAFE_TRUSTED_HOST_COMPATIBILITY;
  if (process.platform === 'win32') process.env.CAT_CAFE_TRUSTED_HOST_COMPATIBILITY = '1';
  t.after(async () => {
    if (compatibility === undefined) delete process.env.CAT_CAFE_TRUSTED_HOST_COMPATIBILITY;
    else process.env.CAT_CAFE_TRUSTED_HOST_COMPATIBILITY = compatibility;
    await Promise.all(services.map((service) => service.disposeHostService()));
    await Promise.all([...pools.values()].map((pool) => pool.closeAll()));
  });
  const input = {
    projectRoot: root,
    bootstrapRoot: join(root, 'bootstrap'),
    profileId: 'dsh-turn-admission',
    effectiveModel: selection,
    acpConfig: { command, startupArgs: ['--profile', 'acp'] },
    poolRegistry: pools,
    log: { info() {}, warn() {} },
    config: {
      id: 'dsh-turn-admission',
      name: 'DSH',
      displayName: 'DSH',
      clientId: 'acp',
      configurationSource: 'native_tool',
      mcpSupport: false,
      color: { primary: '#111111', secondary: '#eeeeee' },
      avatar: '/fixture.png',
      mentionPatterns: ['@dsh-turn-admission'],
      roleDescription: 'isolated cold-start admission fixture',
    },
  };
  const admitted = await createAcpServiceForConfig(input);
  assert.ok(admitted);
  services.push(admitted);
  const pool = pools.get(input.profileId);
  assert.ok(pool);
  const client = pool.clientFactory();
  assert.deepEqual(client.config.args, input.acpConfig.startupArgs);
  assert.equal(existsSync(join(root, '.cat-cafe', 'native-guards')), false);
  assert.equal(admitted.freshnessCarrierCapability().deliverySemantics, 'unsupported');

  writeFileSync(manifest, JSON.stringify({ desktopVersion: '0.2.2-rc.2' }));
  assert.deepEqual(pool.clientFactory().config.args, input.acpConfig.startupArgs);
  // No Electron/model is started; retain only isolated fixture state for failure diagnosis.
});

test('a turn patch cannot be reused for another supported Desktop installation', async () => {
  const original = desktopFixture();
  const replacement = desktopFixture();
  const args = ['--profile', 'acp'];
  const prepared = await prepareDshTurnPatch(original.command, args, original.root, selection);
  const patch = prepared.at(-1);
  assert.equal(verifyDshTurnPatch(patch, original.command, args), true);
  assert.equal(verifyDshTurnPatch(patch, replacement.command, args), false);
  assert.equal(verifyDshTurnPatch(patch, original.command, args), true, 'the old rc.1 installation still exists');
});
