import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  captureInvocationPluginMcpCurrentness,
  withInvocationPluginMcpView,
} from '../../dist/config/capabilities/invocation-plugin-mcp-view.js';
import { captureSessionMcpServers } from '../../dist/domains/cats/services/agents/providers/acp/acp-session-env.js';
import { scriptedAcpMember } from '../helpers/configured-acp-member.js';

for (const failureAt of [
  'lease',
  'new',
  'load',
  'prompt',
  'unrelated',
  'second-init',
  'load-fresh-fails',
  'foreign',
  'override',
  'wrong-token',
]) {
  test(`optional plugin crash at ${failureAt} preserves the ACP prompt boundary and initialization budget`, async (t) => {
    let current = true;
    const capabilityId = 'plugin:fixture:broken';
    const broken = {
      name: capabilityId.replaceAll(':', '__'),
      command: process.execPath,
      args: ['--broken-plugin'],
      env: [{ name: 'CLOWDER_PLUGIN_ACTION_TOKEN', value: 'isolated-token' }],
      ...(failureAt === 'foreign' ? {} : { hostSource: 'plugin' }),
    };
    const core = { name: 'host-core', command: process.execPath, args: ['--host-core'], env: [] };
    const healthyCapabilityId = 'plugin:healthy-fixture:healthy';
    const healthy = { ...broken, name: healthyCapabilityId.replaceAll(':', '__'), args: ['--healthy-plugin'] };
    const attempts = [];
    const prompts = [];
    const client = {
      async initialize() {
        if (failureAt === 'lease') current = false;
      },
      async newSession(_cwd, servers) {
        attempts.push(servers.map(({ name }) => name));
        if (failureAt === 'unrelated') throw new Error('provider initialization failed');
        if (['new', 'foreign', 'override', 'wrong-token'].includes(failureAt) && attempts.length === 1) {
          current = false;
          throw new Error('ACP error -32603: Internal error');
        }
        if (['second-init', 'load-fresh-fails'].includes(failureAt)) {
          current = false;
          throw new Error('ACP error -32603: Internal error');
        }
        return { sessionId: 'isolated-session' };
      },
      async loadSession(_session, _cwd, servers) {
        attempts.push(servers.map(({ name }) => name));
        current = false;
        throw new Error('ACP error -32603: Internal error');
      },
      async *promptStream(_session, prompt) {
        prompts.push(prompt);
        if (failureAt === 'prompt') {
          current = false;
          throw new Error('prompt failed before first event');
        }
        yield { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'host works' } } };
        return 'end_turn';
      },
      onCapacity() {},
      offCapacity() {},
      cancelSession() {},
      clearRecentCapacitySignal() {},
    };
    const service = scriptedAcpMember({
      config: { id: 'kimi', clientId: 'acp', defaultModel: '', mcpSupport: false },
      projectRoot: process.cwd(),
      client,
    });
    t.after(() => service.stop());
    const frozenAcpMcpServers = captureSessionMcpServers([core, broken, healthy]);
    const entry = (id, server, isCurrent) => ({
      capabilityId: id,
      pluginId: id === capabilityId ? 'fixture' : 'healthy-fixture',
      isCurrent,
      server: {
        command: server.command,
        args: server.args,
        env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
      },
    });
    const original = entry(capabilityId, broken, () => current);
    if (failureAt === 'override') original.server.args = ['--registered-original'];
    if (failureAt === 'wrong-token') original.server.env.CLOWDER_PLUGIN_ACTION_TOKEN = 'other-activation-token';
    const frozen = await withInvocationPluginMcpView(() => captureInvocationPluginMcpCurrentness(frozenAcpMcpServers), {
      entries: [original, entry(healthyCapabilityId, healthy, () => true)],
    });
    const messages = await Array.fromAsync(
      service.invoke('read the Host', {
        frozenAcpMcpServers,
        frozenAcpMcpCurrentness: frozen,
        ...(['load', 'load-fresh-fails'].includes(failureAt) ? { sessionId: 'old-session' } : {}),
      }),
    );
    const succeeds = ['lease', 'new', 'load'].includes(failureAt);
    assert.equal(prompts.length, succeeds || failureAt === 'prompt' ? 1 : 0);
    assert.equal(attempts.length, ['new', 'load', 'second-init', 'load-fresh-fails'].includes(failureAt) ? 2 : 1);
    if (succeeds) {
      assert.deepEqual(attempts.at(-1), [core.name, healthy.name]);
      assert.ok(messages.some((message) => message.content === 'host works'));
      assert.match(prompts[0], /plugin(?:__|:)fixture(?:__|:)broken/);
      assert.ok(!messages.some((message) => message.type === 'error'));
    } else {
      const failure = messages.find((message) => message.type === 'error');
      assert.ok(failure);
      if (failureAt !== 'prompt') assert.equal(failure.errorCode, 'init_failure');
    }
  });
}
