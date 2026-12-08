import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { prepareInvocationExecutionBinding } from '../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { resolveClaudeMcpConfig } from '../dist/domains/cats/services/agents/providers/claude-mcp-config.js';
import { grantAgentAdapterClaudePrint } from '../dist/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-native-grant.js';
import { claudeNativeMemberPreparation } from '../dist/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-native-profile-transport.js';
import { ensureFakeCliOnPath } from './helpers/fake-cli-path.js';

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
    const capabilityId = scenario === 'plugin-mcp' ? `plugin:${pluginId}:native` : 'fixture-server';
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
                ],
        }),
      );
      if (scenario === 'project-mcp')
        writeFileSync(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { [serverName]: server } }));
    };
    writeConfig('before');
    const { nativePreparation: service } = claudeNativeMemberPreparation(id, mcpServerPath);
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
    let recorded;
    if (scenario === 'official-sdk') {
      assert.ok(binding.providerOptions?.frozenNativeMcpConfig);
      const mcp = await resolveClaudeMcpConfig({ ...options, mcpServerPath });
      assert.ok(mcp);
      launchedServers = mcp.servers;
    } else {
      const activation = new AbortController();
      t.after(() => activation.abort());
      const credentialFile = join(root, 'invocation-fixture');
      const scope = { sessionId: 'host-fixture', cwd: project, instructions: 'fixture L0', prompt: 'isolated task' };
      const request = {
        pluginId: 'official.agent-claude-code',
        contributionId: 'claude-code',
        packageDigest: 'fixture-digest',
        pluginInstanceId: 'fixture-instance',
        catId: id,
        activationSignal: activation.signal,
        hostSession: {
          ...scope,
          hostOptions: {
            ...options,
            executionAccountProjectRoot: host,
            callbackEnv: { ...options.callbackEnv, CAT_CAFE_CREDENTIAL_FILE: credentialFile },
            async beforeProviderLaunch(prepared) {
              recorded = prepared;
              throw new Error('fixture stops before launch');
            },
          },
        },
      };
      const preparation = grantAgentAdapterClaudePrint({ ...request, action: 'openSession' });
      const { agentFile } = await preparation.prepare(
        { hostSessionId: scope.sessionId, instructions: scope.instructions },
        activation.signal,
      );
      const grant = grantAgentAdapterClaudePrint({ ...request, action: 'startTurn' });
      await assert.rejects(
        grant.run(
          {
            hostSessionId: scope.sessionId,
            stdin: scope.prompt,
            args: [
              '--print',
              '--verbose',
              '--output-format',
              'stream-json',
              '--system-prompt-file',
              agentFile,
              '--tools',
              '',
              '--strict-mcp-config',
              '--setting-sources',
              '',
            ],
          },
          activation.signal,
        ),
        /fixture stops before launch/,
      );
      if (scenario !== 'read-only') {
        launchedServers = JSON.parse(readFileSync(`${credentialFile}.mcp.json`, 'utf8')).mcpServers;
        assert.deepEqual(recorded.tools.declaredServerNames, Object.keys(launchedServers).sort());
      }
    }
    if (scenario === 'read-only') {
      assert.equal(launchedServers, undefined);
      assert.equal(recorded.runtime.toolExecutionPolicy, 'read_only');
      assert.deepEqual(recorded.tools.declaredServerNames, []);
      assert.throws(() => readFileSync(join(root, 'invocation-fixture.mcp.json')), { code: 'ENOENT' });
      assert.equal(
        binding.providerOptions?.frozenNativeMcpConfig,
        undefined,
        'read-only admission must not discover unused tools',
      );
    } else {
      assert.deepEqual(launchedServers[serverName].args, ['--fixture=before']);
      assert.equal(launchedServers[serverName].env.FIXTURE_SCOPE, 'before');
      if (scenario === 'plugin-mcp') {
        assert.equal(launchedServers[serverName].env.CAT_CAFE_INVOCATION_ID, 'current-invocation');
        assert.equal(launchedServers[serverName].env.CAT_CAFE_CALLBACK_TOKEN, 'current-fixture-token');
      }
      assert.ok(Object.isFrozen(binding.providerOptions.frozenNativeMcpConfig.servers));
    }
  });
}
