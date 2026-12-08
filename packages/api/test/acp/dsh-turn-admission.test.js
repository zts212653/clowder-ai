import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { configuredAcpMemberForAdmission } from '../helpers/configured-acp-member.js';
import { auditedWindowsAcpStartup } from '../../dist/config/acp-bootstrap/acp-bootstrap-startup-policy.js';
import { dshDesktopL0Compatibility } from '../../dist/utils/dsh-desktop-launch.js';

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
  writeFileSync(manifest, JSON.stringify({ desktopVersion: '0.2.2-rc.5' }));
  return { root, command, manifest };
}

test('ordinary ACP never confers DSH startup overlays or turn input from a Desktop launcher name', async (t) => {
  const { root, command, manifest } = desktopFixture();
  const acpConfig = { command, startupArgs: ['--profile', 'acp'] };
  const input = {
    projectRoot: root,
    model: selection,
    acpConfig,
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
  const checkOrdinaryMember = () => {
    const member = configuredAcpMemberForAdmission(t, input);
    assert.deepEqual(acpConfig.startupArgs, ['--profile', 'acp']);
    assert.equal(existsSync(join(root, '.cat-cafe', 'native-guards')), false);
    assert.equal(member.service.freshnessCarrierCapability().deliverySemantics, 'unsupported');
  };
  checkOrdinaryMember();
  writeFileSync(manifest, JSON.stringify({ desktopVersion: '0.2.2-rc.2' }));
  checkOrdinaryMember();
  // No Electron/model is started.
});

test(
  'Desktop ACP checks the semver floor before native capability negotiation',
  { skip: process.platform !== 'win32' },
  () => {
    const { command, manifest } = desktopFixture();
    const args = ['--profile', 'acp'];
    for (const [desktopVersion, supported] of [
      ['0.2.2-rc.4', false],
      ['0.2.2-rc.5', true],
      ['0.2.3-alpha.2', true],
      ['0.2.4', true],
      ['unknown', false],
    ]) {
      writeFileSync(manifest, JSON.stringify({ desktopVersion }));
      assert.deepEqual(dshDesktopL0Compatibility(command, args), { desktopVersion, supported });
    }
  },
);

test(
  'Desktop startup audit accepts compatible package bytes and rejects redirected vendor files',
  { skip: process.platform !== 'win32' },
  () => {
    const { root, command, manifest } = desktopFixture();
    const home = join(root, 'home');
    mkdirSync(home);
    const env = { DSH_HOME: home };
    const args = ['--profile', 'acp'];
    const vendorFiles = [
      'dsh/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node',
      'dsh/node_modules/node-addon-require-builtin-win32-x64-msvc/prebuilt/win32-x64-msvc-napi-v9.node',
    ].map((file) => join(root, 'desktop/resources/app.asar.unpacked', file));
    for (const file of vendorFiles) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, 'synthetic new package bytes');
    }
    const classify = () => auditedWindowsAcpStartup(command, args, env, root);
    assert.equal(classify(), 'dsh-desktop-0.2.2-rc.5');
    writeFileSync(manifest, JSON.stringify({ desktopVersion: '0.2.4' }));
    assert.equal(classify(), 'dsh-desktop-0.2.4');
    const resources = join(root, 'desktop/resources/app.asar.unpacked');
    const alternate = join(root, 'redirected-native-files');
    renameSync(resources, alternate);
    symlinkSync(alternate, resources, 'junction');
    assert.equal(classify(), undefined);
  },
);
