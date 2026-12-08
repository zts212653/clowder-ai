import '../../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import {
  captureProviderMcpConfig,
  materializeProviderMcpConfig,
} from '../../../dist/config/capabilities/agent-mcp/native-mcp-plan.js';
import { prepareInvocationExecutionBinding } from '../../../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { ensureFakeCliOnPath } from '../../helpers/fake-cli-path.js';

ensureFakeCliOnPath('claude');

for (const scenario of ['capabilities', 'project-mcp', 'plugin-mcp', 'official-sdk', 'read-only']) {
  test(`native Claude uses admitted MCP configuration: ${scenario}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'cat-cafe-native-mcp-freeze-'));
    const host = join(root, 'host');
    const project = join(root, 'project');
    const mcpServerPath = join(host, 'packages', 'mcp-server', 'dist', 'index.js');
    mkdirSync(join(host, '.cat-cafe'), { recursive: true });
    mkdirSync(join(host, 'packages', 'mcp-server', 'dist'), { recursive: true });
    mkdirSync(project);
    copyFileSync(process.env.CAT_TEMPLATE_PATH, join(host, 'cat-template.json'));
    writeFileSync(mcpServerPath, '// not executed');
    t.diagnostic(`retained isolated native MCP fixture: ${root}`);
    const all = catRegistry.getAllConfigs();
    const id = 'native-mcp-freeze';
    catRegistry.register(id, {
      ...all.opus,
      id,
      carrier: scenario === 'official-sdk' ? 'sdk' : 'cli',
      configurationSource: 'native_tool',
      accountRef: undefined,
    });
    const keys = [
      'CAT_CAFE_CONFIG_ROOT',
      'CAT_CAFE_PROJECT_ALLOWED_ROOTS',
      'CAT_CAFE_MCP_SERVER_PATH',
      'CAT_CAFE_DATA_DIR',
      'MCP_FREEZE_FIXTURE',
    ];
    const old = new Map(keys.map((key) => [key, process.env[key]]));
    process.env.CAT_CAFE_CONFIG_ROOT = host;
    process.env.CAT_CAFE_MCP_SERVER_PATH = mcpServerPath;
    process.env.CAT_CAFE_DATA_DIR = join(root, 'test-data');
    process.env.CAT_CAFE_PROJECT_ALLOWED_ROOTS = root;
    process.env.MCP_FREEZE_FIXTURE = 'before';
    t.after(() => {
      old.forEach((value, key) => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
      catRegistry.reset();
      Object.entries(all).forEach(([key, value]) => catRegistry.register(key, value));
    });
    const pluginId = 'fixture-plugin';
    const tokenlessCapabilityId = `plugin:${pluginId}:tokenless`;
    const tokenlessServerName = tokenlessCapabilityId.replaceAll(':', '__');
    const capabilityId =
      scenario === 'plugin-mcp'
        ? `plugin:${pluginId}:native`
        : scenario === 'project-mcp'
          ? 'plugin__docs'
          : 'fixture-server';
    const serverName = capabilityId.replaceAll(':', '__');
    let marker = 'before';
    const writeConfig = (value) => {
      marker = value;
      const server = { command: process.execPath, args: [`--fixture=${value}`], env: { FIXTURE_SCOPE: value } };
      writeFileSync(
        join(host, '.cat-cafe', 'capabilities.json'),
        JSON.stringify({
          version: scenario === 'plugin-mcp' ? 2 : 1,
          capabilities:
            scenario === 'project-mcp'
              ? []
              : [
                  {
                    id: capabilityId,
                    type: 'mcp',
                    enabled: true,
                    globalEnabled: true,
                    ...(scenario === 'plugin-mcp' ? { source: 'plugin', pluginId } : {}),
                    mcpServer:
                      scenario === 'plugin-mcp' ? { ...server, args: ['--fixture=formal-unselected'] } : server,
                  },
                  ...(scenario === 'plugin-mcp'
                    ? [
                        {
                          id: tokenlessCapabilityId,
                          type: 'mcp',
                          enabled: true,
                          globalEnabled: true,
                          source: 'plugin',
                          pluginId,
                          mcpServer: server,
                        },
                      ]
                    : []),
                ],
        }),
      );
      if (scenario === 'project-mcp')
        writeFileSync(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { [serverName]: server } }));
    };
    writeConfig('before');
    const service = {
      injectsL0Natively: () => true,
      async captureInvocationOptions({ toolExecutionPolicy, workingDirectory }) {
        if (toolExecutionPolicy?.mode === 'read_only') return {};
        return {
          frozenNativeMcpConfig: await captureProviderMcpConfig({
            workingDirectory,
            callbackEnv: { CAT_CAFE_CAT_ID: id },
            provider: 'claude',
            mcpServerPath,
          }),
        };
      },
    };
    const deps = {
      apiUrl: 'http://127.0.0.1:13004',
      threadStore: { get: () => ({ id: 'thread', projectPath: project, createdBy: 'owner' }) },
      ...(scenario === 'plugin-mcp'
        ? {
            resolveInvocationPluginMcpView: async () => ({
              entries: [
                {
                  capabilityId,
                  pluginId,
                  isCurrent: () => true,
                  server: {
                    command: process.execPath,
                    args: [`--fixture=${marker}`],
                    transport: 'stdio',
                    workingDir: host,
                    env: {
                      FIXTURE_SCOPE: '${MCP_FREEZE_FIXTURE}',
                      CLOWDER_PLUGIN_ACTION_TOKEN: 'owned-fixture-action',
                    },
                  },
                },
                {
                  capabilityId: tokenlessCapabilityId,
                  pluginId,
                  isCurrent: () => true,
                  server: {
                    command: process.execPath,
                    args: [`--fixture=${marker}`],
                    transport: 'stdio',
                    workingDir: host,
                    env: {},
                  },
                },
              ],
            }),
          }
        : {}),
    };
    const toolExecutionPolicy = scenario === 'read-only' ? { mode: 'read_only', replayDeniedToolNames: [] } : undefined;
    const binding = await prepareInvocationExecutionBinding(deps, {
      catId: id,
      threadId: 'thread',
      userId: 'owner',
      service,
      toolExecutionPolicy,
    });
    writeConfig('after');
    process.env.MCP_FREEZE_FIXTURE = 'after';
    const options = {
      ...binding.providerOptions,
      frozenL0Input: binding.frozenL0Input,
      executionPreferences: binding.executionPreferences,
      workingDirectory: binding.workspace.workingDirectory,
      toolExecutionPolicy,
      callbackEnv: {
        CAT_CAFE_CAT_ID: id,
        CAT_CAFE_API_URL: 'http://127.0.0.1:1',
        CAT_CAFE_INVOCATION_ID: 'current-invocation',
        CAT_CAFE_CALLBACK_TOKEN: 'current-fixture-token',
      },
    };
    let launchedServers;
    if (scenario !== 'read-only') {
      const { CAT_CAFE_CALLBACK_TOKEN: _token, ...callbackEnv } = options.callbackEnv;
      const { servers, pluginSourceServerNames } = await materializeProviderMcpConfig(
        binding.providerOptions.frozenNativeMcpConfig,
        {
          callbackEnv,
          credentialFile: join(root, 'invocation-fixture'),
        },
      );
      launchedServers = servers;
      assert.deepEqual(pluginSourceServerNames, scenario === 'plugin-mcp' ? [serverName, tokenlessServerName] : []);
    }
    if (scenario === 'read-only') {
      assert.equal(launchedServers, undefined);
      assert.equal(
        binding.providerOptions?.frozenNativeMcpConfig,
        undefined,
        'read-only admission must not discover unused tools',
      );
    } else {
      assert.deepEqual(launchedServers[serverName].args, ['--fixture=before']);
      assert.equal(launchedServers[serverName].env.FIXTURE_SCOPE, 'before');
      if (scenario === 'plugin-mcp') {
        assert.deepEqual(launchedServers[tokenlessServerName].args, ['--fixture=before']);
        assert.equal(launchedServers[tokenlessServerName].env.CLOWDER_PLUGIN_ACTION_TOKEN, undefined);
        assert.equal(launchedServers[serverName].env.CAT_CAFE_INVOCATION_ID, 'current-invocation');
        assert.equal(launchedServers[serverName].env.CAT_CAFE_CALLBACK_TOKEN, undefined);
      }
      assert.ok(Object.isFrozen(binding.providerOptions.frozenNativeMcpConfig.servers));
    }
  });
}
