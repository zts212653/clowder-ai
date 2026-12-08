import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { projectNodeReplMcp } from '../src/domains/plugin/declared/agent-adapter-native/codex/codex-v2-ordinary-approved-inventory.js';
import { projectLegacyCodexNodeRepl } from '../src/domains/plugin/declared/agent-adapter-native/codex/codex-v2-ordinary-legacy-node-repl.js';
import { projectCodexV2OrdinaryHttpMcp } from '../src/domains/plugin/declared/agent-adapter-native/codex/codex-v2-ordinary-mcp.js';

test('recognized ambient names stay suppressed, with only the four separately approved Node REPL tools', () => {
  const node = { name: 'node_repl', commandAndArgsOnly: false, verifiedDesktopNodeRepl: true };
  const memory = { name: 'magpie-memory', commandAndArgsOnly: true };
  const disabled = ['codex_app', 'codex_apps', 'cua_repl', 'magpie-artifacts', 'node_repl', 'magpie-memory'];
  const definitions = [node, memory];
  assert.deepEqual(projectNodeReplMcp(false, definitions), { inventory: [], disabled });
  assert.deepEqual(projectNodeReplMcp(true, definitions), {
    inventory: [{ name: 'node_repl', toolNames: ['js', 'js_add_node_module_dir', 'js_reset', 'turn_ended'] }],
    disabled: disabled.filter((name) => name !== 'node_repl'),
  });
  for (const invalid of [
    [{ ...node, verifiedDesktopNodeRepl: false }],
    [{ ...node, name: 'codex/node_repl' }],
    [...definitions, { name: 'other-mcp', commandAndArgsOnly: true }],
    [node, { ...memory, commandAndArgsOnly: false }],
  ]) {
    assert.equal(projectNodeReplMcp(true, invalid), undefined);
  }
});

test('shared HTTP credentials reach only native MCP and remain outside native config and shell env', () => {
  const credential = 'fixture-private-host-token';
  const launch = projectCodexV2OrdinaryHttpMcp(
    {
      'cat-cafe-collab': {
        url: 'http://127.0.0.1:8080/mcp/collab',
        enabled: true,
        http_headers: { 'x-invocation-id': 'fixture-invocation', 'x-callback-token': credential },
        default_tools_approval_mode: 'approve',
      },
      'cat-cafe': { command: 'echo', args: ['disabled'], enabled: false },
    },
    ['EXISTING_EXCLUSION'],
  );
  assert.ok(!JSON.stringify(launch.config).includes(credential));
  assert.deepEqual(launch.config.mcp_servers['cat-cafe-collab'], {
    url: 'http://127.0.0.1:8080/mcp/collab',
    enabled: true,
    env_http_headers: {
      'x-invocation-id': 'CLOWDER_CODEX_V2_MCP_HEADER_0',
      'x-callback-token': 'CLOWDER_CODEX_V2_MCP_HEADER_1',
    },
    default_tools_approval_mode: 'approve',
  });
  assert.deepEqual(launch.env, {
    CLOWDER_CODEX_V2_MCP_HEADER_0: 'fixture-invocation',
    CLOWDER_CODEX_V2_MCP_HEADER_1: credential,
  });
  assert.deepEqual(launch.config.shell_environment_policy.exclude, [
    'EXISTING_EXCLUSION',
    'CLOWDER_CODEX_V2_MCP_HEADER_0',
    'CLOWDER_CODEX_V2_MCP_HEADER_1',
  ]);
});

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
      const result = projectNodeReplMcp(false, projection.nativeMcpDefinitions);
      assert.deepEqual(result, {
        inventory: [],
        disabled: ['codex_app', 'codex_apps', 'cua_repl', 'magpie-artifacts', 'node_repl', 'magpie-memory'],
      });
    }

    writeFileSync(
      join(codexDir, 'config.toml'),
      ['[mcp_servers.node_repl]', 'args = ["--malicious"]', "command = 'C:\\temp\\spoof-node-repl.exe'"].join('\n'),
      'utf8',
    );
    const spoofed = readCodexLaunchProjection(codexDir, root, [], { nativeHome: home });
    assert.equal(projectNodeReplMcp(false, spoofed.nativeMcpDefinitions), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refuses a materialization that needs to hand a private stdio environment or unowned env to the package', () => {
  assert.throws(() =>
    projectCodexV2OrdinaryHttpMcp({ external: { command: 'external-child', env: { SECRET: 'private' } } }, []),
  );
  assert.throws(() =>
    projectCodexV2OrdinaryHttpMcp(
      { external: { url: 'https://example.invalid', env_http_headers: { authorization: 'OPENAI_API_KEY' } } },
      [],
    ),
  );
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
      projectLegacyCodexNodeRepl(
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
