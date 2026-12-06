import assert from 'node:assert/strict';
import test from 'node:test';
import { codexConfigObjectFromArgs } from '../src/domains/cats/services/agents/providers/codex-config-overrides.js';
import type { CodexMcpInputPlan } from '../src/domains/cats/services/agents/providers/codex-mcp-input.js';
import { buildCodexMcpLaunch } from '../src/domains/cats/services/agents/providers/codex-mcp-launch.js';

for (const catId of ['codex', 'cat-tcakq3r7']) {
  test(`projects the frozen ordinary Codex MCP scope for ${catId}`, async () => {
    const root = process.cwd();
    const callback = {
      CAT_CAFE_CAT_ID: catId,
      CAT_CAFE_MCP_TRANSPORT: 'shared',
      CAT_CAFE_CREDENTIAL_FILE: 'synthetic-callback-path',
      OPENAI_API_KEY: 'synthetic-provider-credential',
      CODEX_API_KEY: 'another-synthetic-provider-credential',
    };
    const frozen = {
      available: true,
      resolved: true,
      allowedWorkspaceDirs: root,
      servers: [
        {
          name: 'cat-cafe-collab',
          command: process.execPath,
          args: ['collab.js'],
          enabled: true,
          source: 'cat-cafe',
          catCafe: true,
          plugin: false,
        },
        {
          name: 'fixture-external-http',
          transport: 'streamableHttp',
          url: 'http://127.0.0.1:9/mcp',
          headers: { Authorization: 'Bearer synthetic-tool-credential' },
          enabled: true,
          source: 'external',
          catCafe: false,
          plugin: false,
        },
        {
          name: 'explicit-disabled',
          transport: 'streamableHttp',
          url: 'http://127.0.0.1:9/disabled',
          enabled: false,
          source: 'external',
          catCafe: false,
          plugin: false,
        },
        {
          name: 'plugin.fixture',
          command: process.execPath,
          args: ['fixture.js'],
          enabled: true,
          source: 'plugin',
          catCafe: false,
          plugin: false,
          env: { FIXTURE_TOOL_FLAG: '1' },
        },
      ],
    } satisfies CodexMcpInputPlan;

    const plan = await buildCodexMcpLaunch(callback, root, frozen);
    const rendered = codexConfigObjectFromArgs(plan.args).mcp_servers as Record<string, Record<string, unknown>>;
    assert.deepEqual(plan.declaredServerNames, ['cat-cafe-collab', 'fixture-external-http', 'plugin.fixture']);
    assert.equal(rendered['cat-cafe']?.enabled, false);
    assert.equal(rendered['explicit-disabled']?.enabled, false);
    assert.equal(rendered['cat-cafe-collab']?.default_tools_approval_mode, 'approve');
    assert.equal((rendered['cat-cafe-collab']?.env as Record<string, string>).ALLOWED_WORKSPACE_DIRS, root);
    assert.equal(rendered['plugin.fixture'], undefined);
    assert.deepEqual(plan.privateServers?.['plugin.fixture'], {
      command: process.execPath,
      args: ['fixture.js'],
      env: { FIXTURE_TOOL_FLAG: '1' },
      enabled: true,
    });
    const bearerName = rendered['fixture-external-http']?.bearer_token_env_var as string;
    assert.equal(plan.bearerEnv[bearerName], 'synthetic-tool-credential');
    const args = plan.args.join('\n');
    assert.doesNotMatch(args, /synthetic-tool-credential|synthetic-provider-credential/);
    assert.doesNotMatch(JSON.stringify(plan.privateServers), /synthetic-provider-credential/);
  });
}

test('an unadmitted Codex MCP scope contributes no process configuration', async () => {
  const denied = { available: false, resolved: false, servers: [], allowedWorkspaceDirs: '' };
  assert.deepEqual(await buildCodexMcpLaunch({ CAT_CAFE_CAT_ID: 'codex' }, process.cwd(), denied), {
    args: [],
    bearerEnv: {},
  });
});

test('ordinary MCP servers that normalize to the same name retain their own bearer token', async () => {
  const callback = { CAT_CAFE_CAT_ID: 'codex' };
  const allowedWorkspaceDirs = process.cwd();
  const names = ['fixture-tool', 'fixture_tool'];
  const servers = names.map((name) => ({
    name,
    transport: 'streamableHttp' as const,
    url: 'http://127.0.0.1:9/' + name,
    headers: { Authorization: 'Bearer synthetic-' + name },
    enabled: true,
    source: 'external' as const,
    catCafe: false,
    plugin: false,
  }));
  const plan = await buildCodexMcpLaunch(callback, allowedWorkspaceDirs, {
    available: true,
    resolved: true,
    allowedWorkspaceDirs,
    servers,
  });
  const rendered = codexConfigObjectFromArgs(plan.args).mcp_servers as Record<string, { bearer_token_env_var: string }>;
  const variables = names.map((name) => rendered[name].bearer_token_env_var);
  assert.notEqual(variables[0], variables[1]);
  assert.deepEqual(
    variables.map((name) => plan.bearerEnv[name]),
    names.map((name) => 'synthetic-' + name),
  );
  assert.doesNotMatch(plan.args.join(' '), /synthetic-fixture[-_]tool/);
});
