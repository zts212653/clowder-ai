import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AcpProtocolError,
  AcpSessionCancelledError,
  AcpTimeoutError,
} from '../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { AgentSessionBridgeService } from '../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { createAgentAdapterAcpRuntime } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-acp-runtime.js';
import { createAgentAdapterSessionProvider } from '../dist/domains/plugin/declared/agent-adapter-session-provider.js';

const nativeSessionId = 'native-prompt-fixture';
const scenarios = [
  {
    name: 'matched ACP error response',
    error: new AcpProtocolError(-32603, 'private failure'),
    final: true,
    settled: true,
  },
  { name: 'ACP error without a final response', error: new AcpProtocolError(-32603, 'local protocol error') },
  { name: 'local timeout alongside a late response', error: new AcpTimeoutError('session/prompt', 1), final: true },
  { name: 'transport exit', error: new Error('ACP process exited') },
  { name: 'local abort', error: new AcpSessionCancelledError(nativeSessionId), abort: true },
];

for (const { name, error, final, abort, settled } of scenarios) {
  test(`native ACP bridge settles only an actual final prompt error: ${name}`, async () => {
    const activation = new AbortController();
    const controller = new AbortController();
    const frames = [];
    const runtime = createAgentAdapterAcpRuntime(
      async () => ({
        cwd: 'workspace',
        client: {
          isSafeForSingleFlightReuse: true,
          async newSession() {
            return { sessionId: nativeSessionId };
          },
          promptStream(sessionId, text) {
            assert.equal(sessionId, nativeSessionId);
            assert.equal(text, 'prompt fixture');
            return {
              async next() {
                if (abort) controller.abort();
                throw error;
              },
              async return() {
                return { done: true, value: 'cancelled' };
              },
            };
          },
          hasPromptFinalResponse: (id) => id === nativeSessionId && Boolean(final),
          cancelSession: () => true,
        },
      }),
      activation.signal,
    );

    const provider = createAgentAdapterSessionProvider(async (action, input, signal) => {
      if (action === 'openSession') {
        const opened = await runtime.open({ hostSessionId: input.sessionId }, signal);
        assert.equal(opened.ok, true);
        return { ok: true, binding: { state: 'bound', nativeSessionId: opened.nativeSessionId } };
      }
      if (action === 'cancel') return { ok: true };
      assert.equal(action, 'startTurn');
      return (async function* () {
        for await (const frame of await runtime.prompt(
          { hostSessionId: input.sessionId, prompt: input.prompt },
          signal,
        )) {
          frames.push(frame);
          assert.equal(frame.kind, 'terminal');
          // Kimi/OpenCode's shipped worker uses this terminal outcome mapping.
          const outcome = signal.aborted || frame.stopReason === 'cancelled' ? 'cancelled' : 'failed';
          yield { type: 'done', outcome };
        }
      })();
    }, activation.signal);
    const bridge = new AgentSessionBridgeService({
      catId: 'acp-fixture',
      provider,
      resolveHostSession: () => ({ sessionId: 'host-prompt-fixture' }),
    });
    const messages = await Array.fromAsync(
      bridge.invoke('prompt fixture', {
        invocationId: 'invocation-prompt-fixture',
        signal: controller.signal,
      }),
    );
    const done = messages.at(-1);
    assert.equal(done?.type, 'done');
    if (settled) {
      assert.equal(done.providerOutcome, 'failed');
      assert.equal(done.providerTeardown, undefined);
      assert.deepEqual(frames, [{ kind: 'terminal', stopReason: 'refusal', finalResponse: true }]);
      assert.doesNotMatch(JSON.stringify(messages), /private failure/);
    } else {
      assert.equal(done.providerTeardown, 'unconfirmed');
      assert.deepEqual(frames, []);
      if (abort) assert.equal(done.providerOutcome, 'cancelled');
    }
  });
}
