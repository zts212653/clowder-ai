import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentSessionBridgeService } from '../../../src/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { createAgentAdapterSessionProvider } from '../../../src/domains/plugin/declared/agent-adapter-session-provider.js';

test('generic Worker projection binds message evidence to the Host session and preserves native completion', async (t) => {
  const provider = createAgentAdapterSessionProvider(
    {
      catId: 'fixture',
      async invoke(action) {
        if (action === 'describe') return { title: 'Fixture' };
        if (action === 'openSession')
          return { ok: true, binding: { state: 'bound', nativeSessionId: 'native-thread' } };
        assert.equal(action, 'startTurn');
        return (async function* () {
          yield { type: 'native_bound', nativeSessionId: 'native-thread' };
          yield {
            type: 'output',
            text: 'Final result.',
            message: {
              nativeId: 'native-item',
              nativeTurnId: 'native-turn',
              channel: 'final',
              complete: true,
              textMode: 'replace',
            },
          };
          yield { type: 'done', outcome: 'completed' };
        })();
      },
    },
    t.signal,
  );
  const bridge = new AgentSessionBridgeService({
    catId: 'fixture',
    provider,
    resolveHostSession: () => ({ sessionId: 'host-session' }),
  });
  const messages = await Array.fromAsync(bridge.invoke('Work.', { invocationId: 'invocation' }));
  const [output] = messages.filter(({ type }) => type === 'text');
  assert.equal(output?.textMode, 'append');
  assert.deepEqual(output?.outputMessage, {
    provider: output?.metadata?.provider,
    runtimeSessionId: 'native-thread',
    turnId: 'native-turn',
    nativeId: 'native-item',
    channel: 'final',
    complete: true,
    textMode: 'replace',
  });
});
