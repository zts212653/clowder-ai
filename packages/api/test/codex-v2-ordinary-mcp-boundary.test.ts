import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { admitCodexNativeRepl } from '../src/config/codex-native-repl-admission.js';

test('allows official WindowsApps Codex Desktop node_repl across rotated pipe GUIDs while rejecting spoofed commands', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { readCodexLaunchProjection } = await import('../src/config/codex-launch-config.js');
  const root = mkdtempSync(join(tmpdir(), 'codex-node-repl-'));
  try {
    const home = join(root, 'home');
    const codexDir = join(home, '.codex');
    mkdirSync(codexDir, { recursive: true });
    const desktopConfig = [
      '[mcp_servers.node_repl]',
      'args = []',
      String.raw`command = 'C:\Program Files\WindowsApps\OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0\app\resources\cua_node\bin\node_repl.exe'`,
      'env_vars = ["CODEX_WINDOWS_REGISTERED_CORE"]',
      'startup_timeout_sec = 120',
      '[mcp_servers.node_repl.env]',
      String.raw`SKY_CUA_NATIVE_PIPE_DIRECTORY = '\\.\pipe\codex-computer-use-PIPE_ID'`,
      '',
      '[mcp_servers.magpie-artifacts]',
      String.raw`command = "E:\\magpie\\magpie.exe"`,
      'args = ["mcp", "artifacts"]',
    ].join('\n');
    for (const pipeId of ['840c51a8-2ebb-4b10-947e-6481771da786', '174a4696-4213-42e1-9f4a-62c026173a2d']) {
      writeFileSync(join(codexDir, 'config.toml'), desktopConfig.replace('PIPE_ID', pipeId), 'utf8');
      const projection = readCodexLaunchProjection(codexDir, root, [], { nativeHome: home });
      assert.equal(
        projection.nativeMcpDefinitions.find((item) => item.name === 'node_repl')?.verifiedDesktopNodeRepl,
        true,
      );
    }

    writeFileSync(
      join(codexDir, 'config.toml'),
      ['[mcp_servers.node_repl]', 'args = ["--malicious"]', "command = 'C:\\temp\\spoof-node-repl.exe'"].join('\n'),
      'utf8',
    );
    const spoofed = readCodexLaunchProjection(codexDir, root, [], { nativeHome: home });
    assert.notEqual(
      spoofed.nativeMcpDefinitions.find((item) => item.name === 'node_repl')?.verifiedDesktopNodeRepl,
      true,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  'an ordinary Node REPL needs a verified executable source even with the exact legacy environment names',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'node-repl-source-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const command = join(root, 'node_repl.exe');
    await writeFile(command, 'synthetic binary identity');
    const env = Object.fromEntries(
      [
        'BROWSER_USE_AVAILABLE_BACKENDS',
        'BROWSER_USE_CODEX_APP_BUILD_FLAVOR',
        'BROWSER_USE_CODEX_APP_VERSION',
        'BROWSER_USE_TINYSKY_ENABLED',
        'CODEX_CLI_PATH',
        'CODEX_HOME',
        'NODE_REPL_INSTRUCTIONS_USE_CASE_BROWSER',
        'NODE_REPL_INSTRUCTIONS_USE_CASE_CHROME',
        'NODE_REPL_INSTRUCTIONS_USE_CASE_COMPUTER_USE',
        'NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS',
        'NODE_REPL_NODE_MODULE_DIRS',
        'NODE_REPL_NODE_PATH',
        'NODE_REPL_TRUSTED_CODE_PATHS',
        'NODE_REPL_TRUSTED_SERVICES',
        'NODE_REPL_UNTRUSTED_ENV_ALLOWLIST',
        'SKY_CUA_NATIVE_PIPE',
        'SKY_CUA_NATIVE_PIPE_DIRECTORY',
      ].map((name) => [name, 'fixture']),
    );
    await assert.rejects(
      admitCodexNativeRepl(
        {
          name: 'node_repl',
          capabilityId: 'node_repl',
          source: 'external',
          enabled: true,
          legacyCodexDiscovery: true,
          command,
          args: [],
          env,
        },
        root,
        join(root, 'signed-node-repl-helper.mjs'),
      ),
      /executable is outside its approved source/,
    );
  },
);
