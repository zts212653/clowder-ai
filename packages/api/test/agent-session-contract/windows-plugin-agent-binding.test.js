import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentRegistry } from '../../dist/domains/cats/services/agents/registry/AgentRegistry.js';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import {
  RegisteredSessionAgentService,
  selectSessionAgentService,
} from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { resolveRuntimeMemberSessionRef } from '../../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import { windowsPluginAgentBindingFailure } from '../../dist/domains/plugin/declared/windows-plugin-agent-binding.js';
import { collect, FakeSessionProvider, options } from './fake-session-provider.js';

function fixture() {
  const registry = new SessionImplementationRegistry();
  const agents = new AgentRegistry();
  const calls = [];
  const select = (member, acp, enabled = true, legacy) =>
    agents.refresh(async () => {
      const ref = resolveRuntimeMemberSessionRef(member, legacy, acp?.agentProvider);
      const denied = windowsPluginAgentBindingFailure(enabled, member, acp, ref);
      if (denied) {
        agents.markUnavailable('fixture', denied);
        return;
      }
      const service = selectSessionAgentService(
        ref,
        (selected) => new RegisteredSessionAgentService({ catId: 'fixture', registry, ref: selected }),
        () => {
          calls.push('legacy');
          return {
            invoke: async function* () {
              yield { type: 'done' };
            },
          };
        },
      );
      agents.register('fixture', service);
    });
  return { registry, agents, calls, select };
}

test('Windows first-party members bind implicitly, and unproved generic ACP launchers stay closed', async () => {
  const { agents, calls, select } = fixture();
  for (const [clientId, carrier, pluginId] of [
    ['openai', 'app_server', 'official.agent-codex'],
    ['codeagent', 'app_server', 'official.agent-codeagent'],
    ['codeagent', 'cli', 'official.agent-codeagent'],
    ['anthropic', 'sdk', 'official.agent-claude-code'],
    ['google', 'cli', 'official.agent-agy'],
    ['opencode', 'cli', 'official.agent-opencode'],
    ['kimi', 'acp', 'official.agent-kimi'],
  ]) {
    await select({ clientId, carrier });
    const result = await collect(agents.get('fixture').invoke('binding without package', options()));
    assert.equal(result[0].errorCode, 'session_implementation_unavailable');
    assert.match(result[0].error, new RegExp(pluginId));
  }
  for (const [acp, name] of [
    [{ command: 'C:/tools/agy.exe', startupArgs: ['acp'] }, 'AGY'],
    [{ command: 'dsh.cmd', startupArgs: ['acp'] }, 'DeepSeek Harness'],
    [
      { command: 'node.exe', startupArgs: ['C:/cli/node_modules/@deepseek-ai/dsh/lib/bin.js', 'acp'] },
      'DeepSeek Harness',
    ],
  ]) {
    await select({ clientId: 'acp', carrier: 'acp' }, acp);
    assert.equal(agents.has('fixture'), false, name);
    const failure = agents.getAllUnavailableEntries().get('fixture');
    assert.equal(failure.code, 'AGENT_PLUGIN_BINDING_REQUIRED');
    assert.ok(failure.message.includes(name));
  }
  assert.deepEqual(calls, []);
  await select({ clientId: 'fixture', carrier: 'cli' }, undefined, false);
  assert.equal(agents.has('fixture'), true);
  assert.deepEqual(calls, ['legacy']);
});

test('A saved explicit null does not inherit the old startup selection', async () => {
  const { agents, calls, select } = fixture();
  for (const [clientId, carrier] of [
    ['kimi', 'cli'],
    ['openai', 'app_server'],
    ['opencode', 'cli'],
  ]) {
    await select({ clientId, carrier, agentProvider: null }, undefined, true, { builtin: 'old-host' });
    assert.equal(agents.getAllUnavailableEntries().get('fixture').code, 'AGENT_PLUGIN_BINDING_REQUIRED');
  }
  await select({ clientId: 'acp', carrier: 'acp' }, { command: 'agy.exe', startupArgs: ['acp'], agentProvider: null });
  assert.equal(agents.getAllUnavailableEntries().get('fixture').code, 'AGENT_PLUGIN_BINDING_REQUIRED');
  assert.deepEqual(calls, []);
});

test('Windows blocks saved first-party ACP launchers before selecting a legacy service', async (t) => {
  const launches = [
    ['OpenCode', 'opencode', ['acp', '--pure']],
    ['OpenCode', 'C:/tools/OpenCode.CMD', ['acp']],
    ['Kimi', 'C:/tools/KIMI.EXE', ['acp']],
    ['Kimi', 'node.exe', ['C:/tools/node_modules/@moonshot-ai/kimi-code/dist/main.mjs', 'acp']],
    ['AGY', 'C:/tools/agy.cmd', ['acp']],
    ['AGY', 'C:/tools/agy_acp_server.par', []],
    ['AGY', 'gemini.cmd', ['--acp', '--approval-mode', 'yolo']],
    [
      'DeepSeek Harness',
      'C:/apps/DeepSeek Harness.exe',
      [
        '--expose-internals',
        'C:/apps/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js',
        '--profile',
        'acp',
      ],
    ],
  ];
  for (const [name, command, startupArgs] of launches) {
    await t.test(command + ' ' + startupArgs[0], async () => {
      const { agents, calls, select } = fixture();
      const member = { clientId: 'acp', carrier: 'acp' };
      await select(member, { command, startupArgs });
      assert.equal(agents.getAllUnavailableEntries().get('fixture')?.code, 'AGENT_PLUGIN_BINDING_REQUIRED', name);
      await select({ ...member, agentProvider: null }, { command, startupArgs }, true, { builtin: 'old-host' });
      assert.equal(agents.has('fixture'), false);
      assert.deepEqual(calls, []);
    });
  }
});

test('generic ACP preserves independent launchers and an explicitly selected third-party plugin', async () => {
  const { agents, calls, select, registry } = fixture();
  const member = { clientId: 'acp', carrier: 'acp' };
  for (const command of ['other-opencode.exe', 'custom-acp.exe']) {
    await select(member, { command, startupArgs: ['acp', '--model', 'kimi'] });
    assert.equal(agents.has('fixture'), true);
  }
  const ref = { pluginId: 'local.independent', contributionId: 'portable' };
  const provider = new FakeSessionProvider();
  registry.register(ref, () => provider);
  await select(member, {
    command: 'opencode',
    startupArgs: ['acp'],
    agentProvider: 'plugin:local.independent/portable',
  });
  await collect(agents.get('fixture').invoke('bound plugin', options({ hostSessionId: 'plugin-only' })));
  assert.equal(provider.calls.open.length, 1);
  assert.deepEqual(calls, ['legacy', 'legacy']);
});

test('Unavailable, registered, and stopped plugin selections all use the real shared registry', async () => {
  const { registry, agents, calls, select } = fixture();
  const ref = { pluginId: 'official.agent-codex', contributionId: 'codex' };
  const member = {
    clientId: 'openai',
    carrier: 'app_server',
    agentProvider: 'plugin:local.agent-codex-app-server-candidate/codex-app-server',
  };
  const read = () =>
    collect(agents.get('fixture').invoke('safely mocked native launch', options({ hostSessionId: 'test-id' })));
  await select(member);
  assert.equal((await read())[0].errorCode, 'session_implementation_unavailable');
  const provider = new FakeSessionProvider();
  const stop = registry.register(ref, () => provider);
  await select(member);
  await read();
  assert.equal(provider.calls.open.length, 1);
  stop();
  assert.equal((await read())[0].errorCode, 'session_implementation_unavailable');
  await select({ ...member, agentProvider: 'unknown hand-edited ref' });
  assert.equal((await read())[0].errorCode, 'session_implementation_unavailable');
  assert.deepEqual(calls, []);
});

test('Unrelated generic ACP and non-target clients keep their existing carrier', async () => {
  const { agents, calls, select } = fixture();
  for (const acp of [
    { command: 'node.exe', startupArgs: ['./my-tools/dsh.js', 'acp'] },
    { command: 'C:/tools/my-agy.exe', startupArgs: ['acp'] },
    { command: 'C:/tools/agy.exe', startupArgs: ['not-acp', 'agy'] },
  ]) {
    await select({ clientId: 'acp', carrier: 'acp' }, acp);
    assert.equal(agents.has('fixture'), true);
  }
  await select({ clientId: 'catagent', carrier: 'cli' });
  assert.equal(agents.has('fixture'), false);
  assert.equal(agents.getAllUnavailableEntries().get('fixture')?.code, 'AGENT_EXECUTION_RETIRED');
  assert.deepEqual(calls, ['legacy', 'legacy', 'legacy']);
});
