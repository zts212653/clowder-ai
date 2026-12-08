import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeSignatureRemoval } from '../../../src/domains/cats/services/agents/message-output-native-finalization.js';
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

test('only an admitted role projects successful Worker finalization as Host layout evidence', async (t) => {
  const suffix = '\n\n[Fixture/GPT-X🐾]';
  for (const admitted of [false, true]) {
    const provider = createAgentAdapterSessionProvider(
      {
        catId: 'codex',
        async invoke(action) {
          if (action === 'describe') return { title: 'Fixture' };
          if (action === 'openSession')
            return { ok: true, binding: { state: 'bound', nativeSessionId: 'native-thread' } };
          assert.equal(action, 'startTurn');
          return (async function* () {
            yield {
              type: 'output',
              text: 'Final result.',
              message: {
                nativeId: 'native-item',
                nativeTurnId: 'native-turn',
                channel: 'final',
                complete: true,
                textMode: 'replace',
                removedSignatureSuffix: suffix,
              },
            };
            yield { type: 'done', outcome: 'completed', signature: { text: suffix, basis: 'runtime_canonical' } };
          })();
        },
      },
      t.signal,
      admitted ? { nativeOutputSignatureRole: 'codex' } : {},
    );
    const bridge = new AgentSessionBridgeService({
      catId: 'codex',
      provider,
      resolveHostSession: () => ({ sessionId: 'host-session' }),
    });
    const messages = await Array.fromAsync(bridge.invoke('Work.', { invocationId: 'invocation' }));
    const text = messages.filter(({ type }) => type === 'text');
    assert.equal(text.length, admitted ? 2 : 1);
    assert.equal(nativeSignatureRemoval(text[0]), admitted ? suffix : undefined);
    assert.equal(nativeSignatureRemoval(JSON.parse(JSON.stringify(text[0]))), undefined);
    if (admitted) {
      assert.equal(text[1].content, suffix);
      assert.deepEqual(text[1].hostOutput, {
        v: 1,
        kind: 'cat_signature',
        producer: 'codex_stream_finalizer',
        role: 'answer_suffix',
        basis: 'runtime_canonical',
      });
    }
  }
});
