import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers';
import { AcpProtocolError } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { describeDshPromptFailure } from '../../dist/domains/cats/services/agents/providers/acp/dsh/dsh-resume-failure.js';
import { createAgentAdapterAcpRuntime } from '../../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-acp-runtime.js';

function fixture(signal, stream, rejected = false) {
  const nativeId = 'fixture-id';
  let listener;
  const emit = (type, detail = {}) => listener({ type, sessionId: nativeId, nativeTurnId: 7, ...detail });
  const client = {
    isSafeForSingleFlightReuse: true,
    hasPromptFinalResponse: () => true,
    cancelSession() {},
    async close() {},
    async newSession() {
      return { sessionId: nativeId };
    },
    async *promptStream() {
      return yield* stream(emit);
    },
  };
  const turnBridge = rejected
    ? undefined
    : {
        async probeTurnBridge() {
          return { steer: true, nativeTurns: true };
        },
        onTurnBridgeEvent(notify) {
          listener = notify;
          return () => {
            listener = undefined;
          };
        },
      };
  return createAgentAdapterAcpRuntime(
    async () => ({ client, cwd: process.cwd(), turnBridge }),
    signal,
    undefined,
    undefined,
    describeDshPromptFailure,
  );
}

test('host-backed DSH forwards late usage and delivery receipts before terminal', async (t) => {
  const runtime = fixture(t.signal, async function* (emit) {
    emit('turn_started');
    setImmediate(() => {
      emit('input_read', { deliveryId: 'consumed-input' });
      emit('usage', { usage: { inputTokens: 42 } });
      emit('turn_ended', { reason: 'completed' });
    });
    return 'end_turn';
  });
  const hostSessionId = 'host-fixture';
  assert.equal((await runtime.open({ hostSessionId }, t.signal)).ok, true);
  const frames = await Array.fromAsync(await runtime.prompt({ hostSessionId, prompt: 'fixture' }, t.signal));
  assert.deepEqual(
    frames.map((frame) => frame.event?.type ?? frame.kind),
    ['turn_started', 'input_read', 'usage', 'turn_ended', 'terminal'],
  );
  assert.deepEqual(frames[2].event.usage, { inputTokens: 42 });
});

test('host-backed DSH reports a fixed diagnosis for confirmed provider rejection', async (t) => {
  const runtime = fixture(
    t.signal,
    async function* () {
      throw new AcpProtocolError(-32603, 'sensitive sentinel', { details: '429 API key sensitive sentinel' });
    },
    true,
  );
  const hostSessionId = 'host-fixture';
  assert.equal((await runtime.open({ hostSessionId }, t.signal)).ok, true);
  const frames = await Array.fromAsync(await runtime.prompt({ hostSessionId, prompt: 'fixture' }, t.signal));
  assert.deepEqual(frames, [
    {
      kind: 'terminal',
      stopReason: 'refusal',
      finalResponse: true,
      errorCode: 'dsh_prompt_rate_limited',
      errorMessage: 'DeepSeek Harness provider rate limit reached',
    },
  ]);
});
