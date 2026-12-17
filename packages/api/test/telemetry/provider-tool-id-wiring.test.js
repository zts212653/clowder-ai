/**
 * F153 AC-J2: native tool IDs and structured outcomes reach ToolSpanTracker.
 */

if (!process.env.NODE_ENV) process.env.NODE_ENV = 'test';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentSessionBridgeService } from '../../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { createAgentAdapterSessionProvider } from '../../dist/domains/plugin/declared/agent-adapter-session-provider.js';

test('declared Worker results carry the same native call ID and the explicit status', async () => {
  const activation = new AbortController();
  const provider = createAgentAdapterSessionProvider(
    {
      invoke: async (action) => {
        if (action === 'describe') return { title: 'Telemetry fixture' };
        if (action === 'openSession') return { ok: true, binding: { state: 'bound', nativeSessionId: 'fixture' } };
        assert.equal(action, 'startTurn');
        return (async function* () {
          yield { type: 'tool_call', callId: 'native-ok', name: 'read' };
          yield { type: 'tool_result', callId: 'native-ok', status: 'ok', output: 'Error: literal file content' };
          yield { type: 'tool_call', callId: 'native-denied', name: 'read' };
          yield { type: 'tool_result', callId: 'native-denied', status: 'error', output: 'fixture failure' };
          yield { type: 'done', outcome: 'completed' };
        })();
      },
      catId: 'fixture',
    },
    activation.signal,
  );
  const bridge = new AgentSessionBridgeService({
    catId: 'fixture',
    provider,
    resolveHostSession: () => ({ sessionId: 'telemetry' }),
  });
  const messages = await Array.fromAsync(bridge.invoke('fixture', { invocationId: 'fixture-turn' }));
  assert.deepEqual(
    messages.filter(({ type }) => type === 'tool_use').map(({ toolUseId }) => toolUseId),
    ['native-ok', 'native-denied'],
  );
  assert.deepEqual(
    messages
      .filter(({ type }) => type === 'tool_result')
      .map(({ toolUseId, toolResultStatus }) => [toolUseId, toolResultStatus]),
    [
      ['native-ok', 'ok'],
      ['native-denied', 'error'],
    ],
  );
});
