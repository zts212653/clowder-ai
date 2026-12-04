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
