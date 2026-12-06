import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentServiceOptions } from '../src/domains/cats/services/types.js';
import { grantAgentAdapterClaudePrint } from '../src/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-native-grant.js';

test('official Claude Print does not grant the retired scoped-member action payload', () => {
  const cwd = process.cwd();
  const hostOptions: AgentServiceOptions = {
    executionAccountProjectRoot: cwd,
    executionPreferences: {
      clientId: 'anthropic',
      carrier: 'cli',
      configurationSource: 'native_tool',
      model: '',
      effort: '',
      nativeAuthentication: true,
    },
  };
  const request = {
    pluginId: 'official.agent-claude-code',
    contributionId: 'claude-code',
    packageDigest: 'fixture-digest',
    pluginInstanceId: 'fixture-instance',
    catId: 'opus',
    activationSignal: new AbortController().signal,
    hostSession: { sessionId: 'fixture-session', cwd, instructions: 'current identity', hostOptions },
  };
  assert.equal(typeof grantAgentAdapterClaudePrint({ ...request, action: 'openSession' })?.prepare, 'function');

  const scopedOptions: AgentServiceOptions = {
    ...hostOptions,
    toolExecutionPolicy: {
      mode: 'plugin_native',
      pluginInstanceId: 'installed',
      contributionId: 'player',
      memberSession: { sessionId: 'member', generation: 1, executionId: 'event' },
    },
    pluginNativeLaunch: {
      server: {
        name: 'scope.game',
        command: process.execPath,
        args: ['/fixture/game.mjs'],
        env: {},
        transport: 'stdio',
        workingDirectory: cwd,
      },
      sandbox: { kind: 'scoped-member', workspaceRoot: cwd },
      assertCurrent: async () => assert.fail('retired launch authority must not be consulted'),
    },
  };
  assert.equal(
    grantAgentAdapterClaudePrint({
      ...request,
      action: 'openSession',
      hostSession: { ...request.hostSession, hostOptions: scopedOptions },
    }),
    undefined,
  );
});
