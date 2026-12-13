import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import { createAgentAdapterSessionProvider } from '../../src/domains/plugin/declared/agent-adapter-session-provider.js';

const CAT = createCatId('runtime-model-fixture');
const NATIVE = 'native-session-1';
const RUNTIME_MODEL = 'dsh-runtime-model';

async function runTurn(
  events: readonly unknown[],
  options: { acceptsNativeTurnEvidence?: boolean; signal?: AbortSignal; abortOnStart?: () => void } = {},
) {
  const lifetime = new AbortController();
  const signal = options.signal ?? lifetime.signal;
  const provider = createAgentAdapterSessionProvider(
    {
      catId: CAT,
      invoke: async (action: string) => {
        if (action === 'describe') return { title: 'Fixture' };
        if (action === 'openSession') return { ok: true, binding: { state: 'bound', nativeSessionId: NATIVE } };
        assert.equal(action, 'startTurn');
        return (async function* () {
          options.abortOnStart?.();
          yield* events;
        })();
      },
    },
    lifetime.signal,
    options.acceptsNativeTurnEvidence === false ? {} : { acceptsNativeTurnEvidence: true },
  );
  const opened = await provider.openSession(
    { sessionId: 'host-session', instructions: 'Fixture', cwd: process.cwd() },
    lifetime.signal,
  );
  assert.equal(opened.ok, true);
  const started = await provider.startTurn(
    'host-session',
    {
      invocation: { invocationId: 'invocation-1', callbackEnv: {}, mcpServers: [] },
      prompt: { kind: 'frozen', text: 'use a tool' },
    },
    signal,
  );
  assert.equal(started.ok, true);
  if (!started.ok) throw new Error('turn not started');
  return Array.fromAsync(started.events);
}

const completedWith = (evidence: unknown, extra: Record<string, unknown> = {}) => ({
  type: 'done',
  outcome: 'completed',
  nativeTurnEvidence: evidence,
  ...extra,
});

test('tool-only completed turns project the confirmed native session runtime model', async () => {
  const events = await runTurn([
    { type: 'tool_call', callId: 'call-1', name: 'Skill' },
    { type: 'tool_result', callId: 'call-1', status: 'ok' },
    completedWith({ nativeSessionId: NATIVE, runtimeModel: RUNTIME_MODEL }),
  ]);
  assert.equal(
    events.some((event) => event.type === 'output'),
    false,
  );
  const contexts = events.flatMap((event) =>
    event.type === 'context' ? [{ model: event.model, scope: event.scope, sessionId: event.sessionId }] : [],
  );
  assert.deepEqual(contexts, [{ model: RUNTIME_MODEL, scope: 'session', sessionId: 'host-session' }]);
  const done = events.at(-1);
  assert.equal(done?.type, 'done');
  assert.equal(done && 'nativeTurnEvidence' in done, false);
  const seqs = events.map((event) => event.seq);
  assert.deepEqual(
    seqs,
    [...seqs].sort((left, right) => left - right),
  );
  assert.equal(new Set(seqs).size, seqs.length);
});

test('adapters that do not accept native turn evidence never project a runtime model', async () => {
  const events = await runTurn([completedWith({ nativeSessionId: NATIVE, runtimeModel: RUNTIME_MODEL })], {
    acceptsNativeTurnEvidence: false,
  });
  assert.equal(
    events.some((event) => event.type === 'context'),
    false,
  );
});

test('a runtime model for another native session is ignored', async () => {
  const events = await runTurn([
    completedWith({ nativeSessionId: 'other-native-session', runtimeModel: RUNTIME_MODEL }),
  ]);
  assert.equal(
    events.some((event) => event.type === 'context'),
    false,
  );
});

test('a cancelled turn does not project its runtime model', async () => {
  const controller = new AbortController();
  const events = await runTurn([completedWith({ nativeSessionId: NATIVE, runtimeModel: RUNTIME_MODEL })], {
    signal: controller.signal,
    abortOnStart: () => controller.abort(),
  });
  assert.equal(
    events.some((event) => event.type === 'context'),
    false,
  );
});

test('failed and incomplete turns do not project a runtime model', async () => {
  for (const outcome of ['failed', 'cancelled']) {
    const events = await runTurn([
      { type: 'done', outcome, nativeTurnEvidence: { nativeSessionId: NATIVE, runtimeModel: RUNTIME_MODEL } },
    ]);
    assert.equal(
      events.some((event) => event.type === 'context'),
      false,
      outcome,
    );
  }
});

test('old done events without evidence remain compatible and project no model', async () => {
  const events = await runTurn([{ type: 'done', outcome: 'completed' }]);
  assert.equal(
    events.some((event) => event.type === 'context'),
    false,
  );
  assert.equal(events.at(-1)?.type, 'done');
});

test('the independent upstream served-model evidence still projects on its own', async () => {
  const events = await runTurn([
    completedWith({
      nativeSessionId: NATIVE,
      servedModel: {
        provider: 'acp',
        carrier: 'exec',
        eventType: 'response.completed',
        servedModel: 'upstream-served-model',
        servedResponseId: 'response-1',
        servedModelSource: 'sse_response_object',
      },
    }),
  ]);
  assert.equal(
    events.some((event) => event.type === 'context'),
    false,
  );
  const done = events.at(-1);
  assert.equal(done?.type, 'done');
  assert.equal(done?.nativeServedModel?.servedModel, 'upstream-served-model');
});
