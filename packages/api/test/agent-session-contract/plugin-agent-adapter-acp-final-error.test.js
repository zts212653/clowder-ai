import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AcpProtocolError,
  AcpSessionCancelledError,
  AcpStreamIdleError,
  AcpTimeoutError,
} from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { AgentSessionBridgeService } from '../../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { createAgentAdapterSessionProvider } from '../../dist/domains/plugin/declared/agent-adapter-session-provider.js';

const nativeSessionId = 'native-prompt-fixture';
const scenarios = [
  {
    name: 'matched ACP error response',
    error: new AcpProtocolError(-32603, 'private failure'),
    settled: true,
  },
  { name: 'ACP error without a final response', error: new AcpProtocolError(-32603, 'local protocol error') },
  { name: 'local timeout alongside a late response', error: new AcpTimeoutError('session/prompt', 1) },
  { name: 'transport exit', error: new Error('ACP process exited') },
  { name: 'local abort', error: new AcpSessionCancelledError(nativeSessionId), abort: true },
  {
    name: 'idle on an adapter without owned idle settlement',
    error: new AcpStreamIdleError(nativeSessionId, 90_018, 0, 90_000),
  },
  {
    name: 'owned idle with confirmed exit',
    error: new AcpStreamIdleError(nativeSessionId, 90_018, 0, 90_000),
    owner: true,
    settled: true,
  },
  {
    name: 'owned idle without confirmed exit',
    error: new AcpStreamIdleError(nativeSessionId, 90_018, 0, 90_000),
    owner: true,
  },
];

for (const { name, error, abort, settled, owner } of scenarios) {
  test(`declared ACP bridge preserves the Worker settlement boundary: ${name}`, async () => {
    const activation = new AbortController();
    const controller = new AbortController();
    const provider = createAgentAdapterSessionProvider(async (action, input, signal, scope) => {
      if (action === 'openSession') return { ok: true, binding: { state: 'bound', nativeSessionId } };
      if (action === 'cancel') return { ok: true };
      assert.equal(action, 'startTurn');
      assert.equal(input.sessionId, 'host-prompt-fixture');
      assert.equal(input.prompt, 'prompt fixture');
      assert.equal(scope.nativeSessionId, nativeSessionId);
      return (async function* () {
        if (abort) {
          controller.abort();
          signal.throwIfAborted();
        }
        if (!settled) throw error;
        if (owner) scope.recordNativeExitDetail({ code: 'stream_idle_stall', message: error.message });
        yield { type: 'done', outcome: 'failed' };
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
      assert.doesNotMatch(JSON.stringify(messages), /private failure/);
      if (owner) {
        assert.equal(done.errorCode, 'stream_idle_stall');
        assert.equal(messages[0].errorCode, 'stream_idle_stall');
        assert.equal(messages[0].error, error.message);
      }
    } else {
      assert.equal(done.providerTeardown, 'unconfirmed');
      if (abort) assert.equal(done.providerOutcome, 'cancelled');
    }
  });
}
