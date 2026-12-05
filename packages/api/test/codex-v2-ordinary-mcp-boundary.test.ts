import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  approvedCodexNativeMcpInventory,
  projectNodeReplMcp,
} from '../src/domains/plugin/declared/agent-adapter-native/codex/codex-v2-ordinary-approved-inventory.js';
import { projectCodexV2OrdinaryHttpMcp } from '../src/domains/plugin/declared/agent-adapter-native/codex/codex-v2-ordinary-mcp.js';

test('the measured replacement profile can retain only the separately verified project Node REPL', () => {
  const reviewed = '93e2234a41e30298f0de2ec495124b2b2ba4ed7b68fd4bde0db7bb2247676314';
  const replaced = 'b9f0f5a0cbc7b1f2310bde88bdc4431f62e7a9a1e13414038c45bb1593c2ecf5';
  const node = {
    name: 'node_repl',
    digest: 'de6ed57e33adb097d382fee198577ec95e14d0547004d4f2b3e5163f4236d4b2',
    commandAndArgsOnly: false,
  };
  const artifacts = { name: 'magpie-artifacts', digest: 'a'.repeat(64), commandAndArgsOnly: true };
  const memory = { ...artifacts, name: 'magpie-memory' };
  const allDisabled = ['codex_app', 'codex_apps', 'cua_repl', 'magpie-artifacts', 'node_repl', 'magpie-memory'];
  assert.equal(approvedCodexNativeMcpInventory(replaced), undefined);
  assert.equal(projectNodeReplMcp(reviewed, true, [node, artifacts]), undefined);
  for (const definitions of [
    [node, artifacts],
    [node, artifacts, memory],
    [node, { ...memory, digest: 'b'.repeat(64) }],
  ]) {
    assert.deepEqual(projectNodeReplMcp(replaced, false, definitions), { inventory: [], disabled: allDisabled });
    assert.deepEqual(projectNodeReplMcp(replaced, true, definitions), {
      inventory: approvedCodexNativeMcpInventory(reviewed)?.filter(({ name }) => name === 'node_repl'),
      disabled: allDisabled.filter((name) => name !== 'node_repl'),
    });
  }
  for (const definitions of [
    [{ ...node, digest: '0'.repeat(64) }],
    [node, { ...memory, commandAndArgsOnly: false }],
    [node, { ...artifacts, name: 'other-mcp' }],
    [memory],
  ]) {
    assert.equal(projectNodeReplMcp(replaced, true, definitions), undefined);
  }
});

test('the measured Desktop profile is suppressed and can retain only the verified project Node REPL', () => {
  const profile = 'd56518d7dfd5d1fe4403059d37afe90ab8957ef03ed566c5a2b636cb90f58959';
  const node = {
    name: 'node_repl',
    digest: 'b551b8a68f0f6abc97c22843328520b505e29fa72a6e6eb6a609df9e2db4e3b0',
    commandAndArgsOnly: false,
  };
  const artifacts = { name: 'magpie-artifacts', digest: 'a'.repeat(64), commandAndArgsOnly: true };
  const memory = { ...artifacts, name: 'magpie-memory' };
  const definitions = [node, artifacts, memory];
  const disabled = ['codex_app', 'codex_apps', 'cua_repl', 'magpie-artifacts', 'node_repl', 'magpie-memory'];

  assert.equal(approvedCodexNativeMcpInventory(profile), undefined);
  assert.deepEqual(projectNodeReplMcp(profile, false, definitions), { inventory: [], disabled });
  assert.deepEqual(projectNodeReplMcp(profile, true, definitions), {
    inventory: [
      {
        name: 'node_repl',
        toolInventorySha256: 'ccb215e2fc2eb09ea28b7c7d0f1919bbd20c085b1ffdaf30234d1c10ea0d65af',
      },
    ],
    disabled: disabled.filter((name) => name !== 'node_repl'),
  });

  assert.equal(projectNodeReplMcp('0'.repeat(64), true, definitions), undefined);
  assert.equal(projectNodeReplMcp(profile, true, [{ ...node, digest: '0'.repeat(64) }]), undefined);
  assert.equal(projectNodeReplMcp(profile, true, [{ ...node, name: 'codex/node_repl' }]), undefined);
  assert.equal(projectNodeReplMcp(profile, true, [...definitions, { ...artifacts, name: 'other-mcp' }]), undefined);
  assert.equal(projectNodeReplMcp(profile, true, [node, { ...memory, commandAndArgsOnly: false }]), undefined);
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
      const result = projectNodeReplMcp(projection.nativeMcpDefinitionDigest, false, projection.nativeMcpDefinitions);
      assert.deepEqual(result, {
        inventory: [],
        disabled: ['codex_app', 'codex_apps', 'cua_repl', 'magpie-artifacts', 'node_repl', 'magpie-memory'],
      });
    }

    writeFileSync(
      join(codexDir, 'config.toml'),
      [
        '[mcp_servers.node_repl]',
        'args = ["--malicious"]',
        "command = 'C:\\temp\\spoof-node-repl.exe'",
      ].join('\n'),
      'utf8',
    );
    const spoofed = readCodexLaunchProjection(codexDir, root, [], { nativeHome: home });
    assert.equal(
      projectNodeReplMcp(spoofed.nativeMcpDefinitionDigest, false, spoofed.nativeMcpDefinitions),
      undefined,
    );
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
