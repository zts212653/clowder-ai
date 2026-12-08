/**
 * F153 AC-J2: native tool IDs and structured outcomes reach ToolSpanTracker.
 */

if (!process.env.NODE_ENV) process.env.NODE_ENV = 'test';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentSessionBridgeService } from '../../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { createAgentAdapterSessionProvider } from '../../dist/domains/plugin/declared/agent-adapter-session-provider.js';

// ── Codex behavioral: item.started + item.completed of mcp_tool_call ─

const { transformCodexEvent } = await import(
  '../../dist/domains/cats/services/agents/providers/codex-event-transform.js'
);

test('F153 Phase J AC-J2 Codex: item.started mcp_tool_call → toolUseId from item.id', () => {
  const msg = transformCodexEvent(
    {
      type: 'item.started',
      item: { id: 'item_42', type: 'mcp_tool_call', server: 'cat-cafe', tool: 'post_message', arguments: { x: 1 } },
    },
    'codex',
  );
  assert.equal(msg.type, 'tool_use');
  assert.equal(msg.toolName, 'mcp:cat-cafe/post_message');
  assert.equal(msg.toolUseId, 'item_42', 'item.id is the lifecycle anchor (砚砚 R1 P2-2 finding)');
});

test('F153 Phase J AC-J2 Codex: item.completed mcp_tool_call completed → toolUseId + status=ok', () => {
  const msg = transformCodexEvent(
    {
      type: 'item.completed',
      item: { id: 'item_42', type: 'mcp_tool_call', server: 'cat-cafe', tool: 'post_message', status: 'completed' },
    },
    'codex',
  );
  assert.equal(msg.type, 'tool_result');
  assert.equal(msg.toolUseId, 'item_42');
  assert.equal(msg.toolResultStatus, 'ok', 'completed → ok');
});

test('F153 Phase J AC-J2 Codex: item.completed mcp_tool_call failed → status=error', () => {
  const msg = transformCodexEvent(
    {
      type: 'item.completed',
      item: { id: 'item_42', type: 'mcp_tool_call', server: 'cat-cafe', tool: 'post_message', status: 'failed' },
    },
    'codex',
  );
  assert.equal(msg.toolResultStatus, 'error', 'failed → error');
});

test('F153 Phase J AC-J2 Codex: item.completed mcp_tool_call unknown status → status=unknown', () => {
  const msg = transformCodexEvent(
    {
      type: 'item.completed',
      item: { id: 'item_42', type: 'mcp_tool_call', server: 'cat-cafe', tool: 'post_message', status: 'pending' },
    },
    'codex',
  );
  assert.equal(msg.toolResultStatus, 'unknown', "unrecognized status → 'unknown' (per KD-38 honesty)");
});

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
