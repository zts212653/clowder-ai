import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { prepareInvocationExecutionBinding } from '../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { ExecutionAdmissionConflict } from '../dist/domains/cats/services/agents/registry/AgentServiceUnavailableError.js';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { freezeKimiMcpFixture } from './helpers/kimi-native-fixture.js';
import { kimiNativeMemberPreparation } from '../dist/domains/cats/services/agents/session-contract/kimi-member-preparation.js';
import { captureProviderMcpConfig } from '../dist/domains/cats/services/agents/providers/provider-mcp-config.js';
import { kimiAdapter } from '../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import { isolateAccountAuthEnvironment } from './helpers/account-auth-environment.js';
import { configuredAcpMemberForAdmission } from './helpers/configured-acp-member.js';
import { ensureFakeCliOnPath } from './helpers/fake-cli-path.js';

['claude', 'kimi'].forEach((client) => ensureFakeCliOnPath(client));
const cases = ['acp', 'claude', 'kimi']
  .flatMap((client) => ['changed', 'appeared'].map((change) => ({ client, change })))
  .concat([{ client: 'kimi', change: 'native-home' }]);

for (const { client, change } of cases) {
  test(`${client} ${change} MCP source is checked after the final admission wait`, async (t) => {
    t.after(isolateAccountAuthEnvironment());
    const parent = join(tmpdir(), 'client-mcp-currentness');
    mkdirSync(parent, { recursive: true });
    const root = mkdtempSync(join(parent, 'fixture-'));
    const host = join(root, 'host'),
      project = join(root, 'project'),
      nativeHome = join(root, 'native-home');
    const mcpServerPath = join(host, 'packages/mcp-server/dist/index.js');
    [join(host, '.cat-cafe'), join(host, 'packages/mcp-server/dist'), join(project, '.git'), nativeHome].forEach(
      (path) => mkdirSync(path, { recursive: true }),
    );
    copyFileSync(process.env.CAT_TEMPLATE_PATH, join(host, 'cat-template.json'));
    writeFileSync(mcpServerPath, '// never executed');
    writeFileSync(join(host, '.cat-cafe/capabilities.json'), JSON.stringify({ version: 2, capabilities: [] }));
    const keys = [
      'CAT_CAFE_CONFIG_ROOT',
      'CAT_CAFE_GLOBAL_CONFIG_ROOT',
      'CAT_CAFE_PROJECT_ALLOWED_ROOTS',
      'CAT_CAFE_MCP_SERVER_PATH',
      'KIMI_CODE_HOME',
    ];
    const old = new Map(keys.map((key) => [key, process.env[key]]));
    process.env.CAT_CAFE_CONFIG_ROOT = host;
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = host;
    process.env.CAT_CAFE_PROJECT_ALLOWED_ROOTS = root;
    process.env.CAT_CAFE_MCP_SERVER_PATH = mcpServerPath;
    process.env.KIMI_CODE_HOME = nativeHome;
    const all = catRegistry.getAllConfigs(),
      catId = 'client-mcp-currentness';
    catRegistry.register(catId, {
      ...all[client === 'claude' ? 'opus' : client === 'kimi' ? 'kimi' : 'codex'],
      id: catId,
      clientId: client === 'claude' ? 'anthropic' : client,
      carrier: client === 'acp' ? 'acp' : client === 'claude' ? 'sdk' : 'cli',
      mcpSupport: true,
      configurationSource: 'native_tool',
      defaultModel: '',
      cli: { effort: '' },
    });
    t.after(() => {
      old.forEach((value, key) => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
      catRegistry.reset();
      Object.entries(all).forEach(([id, member]) => catRegistry.register(id, member));
    });
    const sourcePath = change === 'native-home' ? join(nativeHome, 'mcp.json') : join(project, '.mcp.json');
    const write = (marker) =>
      writeFileSync(
        sourcePath,
        JSON.stringify({
          mcpServers: {
            [change === 'native-home' ? `native_${marker}` : 'userSource']: {
              command: process.execPath,
              args: [`--${marker}`],
            },
          },
        }),
      );
    if (change !== 'appeared') write('before');
    const registry = new SessionImplementationRegistry();
    const claudeRef = { pluginId: 'official.agent-claude-code', contributionId: 'claude-sdk' };
    const ref = client === 'claude' ? claudeRef : client === 'kimi' ? kimiAdapter : undefined;
    if (ref) {
      registry.register(ref, () => ({
        ...(client === 'claude' && {
          injectsL0Natively: () => true,
          async captureInvocationOptions(input) {
            return {
              frozenNativeMcpConfig: await captureProviderMcpConfig({
                workingDirectory: input.workingDirectory,
                callbackEnv: { CAT_CAFE_CAT_ID: catId },
                provider: 'claude',
                mcpServerPath,
              }),
            };
          },
        }),
        ...(client === 'kimi' && { captureInvocationOptions: freezeKimiMcpFixture(catId, mcpServerPath) }),
        openSession() {
          assert.fail('invocation admission must not launch the synthetic provider');
        },
      }));
    }
    const service = ref
      ? new RegisteredSessionAgentService({
          catId,
          ref,
          registry,
          ...(client === 'kimi' ? kimiNativeMemberPreparation(catId) : {}),
        })
      : configuredAcpMemberForAdmission(t, {
          projectRoot: host,
          config: { ...catRegistry.getAllConfigs()[catId], configurationSource: 'native_tool' },
          model: '',
        }).service;
    let reads = 0;
    const deps = {
      apiUrl: 'http://127.0.0.1:13004',
      threadStore: {
        get() {
          if (++reads === 2) write('after');
          return { id: 'thread', projectPath: project, createdBy: 'owner' };
        },
      },
    };
    const prepare = () =>
      prepareInvocationExecutionBinding(deps, { catId, service, threadId: 'thread', userId: 'owner' });
    await assert.rejects(prepare(), ExecutionAdmissionConflict);
    const next = await prepare();
    if (client === 'acp')
      assert.deepEqual(next.providerOptions.frozenAcpMcpServers.find((s) => s.name === 'userSource').args, ['--after']);
    else if (client === 'claude')
      assert.deepEqual(next.providerOptions.frozenNativeMcpConfig.servers.userSource.args, ['--after']);
    else {
      const servers = next.providerOptions.frozenNativeMcpConfig.servers;
      if (change === 'native-home') assert.equal(servers.native_after.enabled, false);
      else assert.deepEqual(servers.userSource.args, ['--after']);
    }
  });
}
