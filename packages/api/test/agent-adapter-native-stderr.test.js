import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAgentAdapterV2SessionProvider } from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-session-provider.js';
import { createAgentAdapterV1SessionProvider } from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-v1-session-provider.js';
import { createAgentAdapterNativeProcess } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-native-process.js';

test('surfaces sanitized native stderr detail when plugin fails without emitting an error event', async () => {
  const secretToken = 'sk-kimi-secret-1234567890abcdef1234567890';
  let failureCaptured;
  const run = createAgentAdapterNativeProcess(() => ({
    command: process.execPath,
    args: [
      '-e',
      `process.stderr.write("Authentication failed with token ${secretToken} at https://api.kimi.com/v1?key=abc\\n"); process.exit(1);`,
    ],
    cwd: process.cwd(),
    onFailure(detail) {
      failureCaptured = detail;
    },
  }));
  const stream = await run({ hostSessionId: 's1', args: [] }, new AbortController().signal);
  const frames = [];
  for await (const frame of stream) frames.push(frame);
  assert.equal(frames.at(-1)?.kind, 'exit');
  assert.equal(frames.at(-1)?.code, 1);
  assert.match(failureCaptured?.message ?? '', /authentication failed/i);
  assert.doesNotMatch(failureCaptured.message, /sk-kimi-secret/);
  assert.doesNotMatch(failureCaptured.message, /key=abc/);

  const provider = createAgentAdapterV1SessionProvider(async (action, _params, _signal, scope) => {
    if (action === 'openSession') return { ok: true, binding: { state: 'pending_first_input' } };
    if (action === 'startTurn') {
      scope?.recordNativeExitDetail?.(failureCaptured);
      return (async function* () {
        yield { type: 'done', outcome: 'failed', errorCode: 'kimi_failed' };
      })();
    }
    return { ok: true };
  }, new AbortController().signal);

  const opened = await provider.openSession(
    { sessionId: 's1', instructions: 'inst', cwd: process.cwd() },
    new AbortController().signal,
  );
  assert.equal(opened.ok, true);
  const turn = await provider.startTurn(
    's1',
    { invocation: { invocationId: 'inv-1' }, prompt: { kind: 'frozen', text: 'hi' } },
    new AbortController().signal,
  );
  assert.equal(turn.ok, true);
  const events = [];
  for await (const event of turn.events) events.push(event);
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'error');
  assert.equal(events[0].message, failureCaptured.message);
  assert.equal(events[1].type, 'done');
  assert.equal(events[1].outcome, 'failed');
});

test('does not duplicate error event when plugin already emitted a specific error before done', async () => {
  const provider = createAgentAdapterV1SessionProvider(async (action, _params, _signal, scope) => {
    if (action === 'openSession') return { ok: true, binding: { state: 'pending_first_input' } };
    if (action === 'startTurn') {
      scope?.recordNativeExitDetail?.({ code: 'cli_error', message: 'secondary stderr text' });
      return (async function* () {
        yield { type: 'error', code: 'explicit_error', disposition: 'terminal', message: 'Plugin explicit error' };
        yield { type: 'done', outcome: 'failed', errorCode: 'explicit_error' };
      })();
    }
    return { ok: true };
  }, new AbortController().signal);
  await provider.openSession(
    { sessionId: 's2', instructions: 'inst', cwd: process.cwd() },
    new AbortController().signal,
  );
  const turn = await provider.startTurn(
    's2',
    { invocation: { invocationId: 'inv-2' }, prompt: { kind: 'frozen', text: 'hi' } },
    new AbortController().signal,
  );
  const events = [];
  for await (const event of turn.events) events.push(event);
  assert.equal(events.length, 2);
  assert.equal(events[0].message, 'Plugin explicit error');
});

for (const [version, createProvider] of [
  ['V1', (invoke, signal) => createAgentAdapterV1SessionProvider(invoke, signal)],
  ['V2', (invoke, signal) => createAgentAdapterV2SessionProvider(invoke, signal, false, 'fixture')],
]) {
  test(`${version} preserves the native terminal diagnostic after an earlier transient event`, async () => {
    const { signal } = new AbortController();
    const provider = createProvider(async (action, _params, _signal, scope) => {
      if (action === 'describe') return { title: 'CLI diagnostic fixture' };
      if (action === 'openSession') return { ok: true, binding: { state: 'pending_first_input' } };
      assert.equal(action, 'startTurn');
      return (async function* () {
        yield { type: 'error', code: 'retrying', disposition: 'transient', message: 'Retrying connection' };
        scope.recordNativeExitDetail({ code: 'auth_failed', message: 'CLI credentials have expired' });
        yield { type: 'done', outcome: 'failed' };
      })();
    }, signal);
    const sessionId = `${version}-fixture-session`;
    const opened = await provider.openSession({ sessionId, instructions: 'inst', cwd: process.cwd() }, signal);
    assert.equal(opened.ok, true);
    const turn = await provider.startTurn(
      sessionId,
      { invocation: { invocationId: 'diagnostic-turn' }, prompt: { kind: 'frozen', text: 'hi' } },
      signal,
    );
    assert.equal(turn.ok, true);
    const events = await Array.fromAsync(turn.events);
    assert.deepEqual(
      events.map((event) => event.type),
      ['error', 'error', 'done'],
    );
    assert.equal(events[1].disposition, 'terminal');
    assert.equal(events[1].message, 'CLI credentials have expired');
  });
}
