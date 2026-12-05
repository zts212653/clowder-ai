import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { invokeKnownHostSession as invokeSingleCat } from './helpers/known-host-session-fixture.js';

async function collect(iterable) {
  const messages = [];
  for await (const msg of iterable) messages.push(msg);
  return messages;
}

function lifecycleStatus(catId, stage, lastActivityAt, flags = {}) {
  return {
    type: 'status',
    catId,
    content: `app-server ${stage}`,
    metadata: {
      provider: 'openai',
      model: 'gpt-test',
      diagnostics: {
        appServerLifecycle: {
          stage,
          lastActivityAt,
          recoveryAttempt: 0,
          turnStartSent: true,
          turnAccepted: stage !== 'child_spawned',
          itemObserved: false,
          toolSurfaceObserved: false,
          ...flags,
        },
      },
    },
    timestamp: lastActivityAt,
  };
}

test('repeated same-stage Codex lifecycle refreshes reach live consumers but are recorded once', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'codex-lifecycle-transcript-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const { TranscriptWriter } = await import('../dist/domains/cats/services/session/TranscriptWriter.js');
  const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
  const catId = 'codex';
  const threadId = 'thread-codex-lifecycle-refresh';
  const userId = 'user-lifecycle-refresh';
  const sessionChainStore = new SessionChainStore();
  const transcriptWriter = new TranscriptWriter({ dataDir });
  let counter = 0;
  const service = {
    async *invoke(prompt, options) {
      await options?.beforeProviderLaunch?.({
        v: 1,
        message: { accuracy: 'exact', body: prompt },
        nativeInstructions: [],
        runtime: { provider: 'openai', model: 'gpt-test', carrier: 'app_server' },
        tools: { finalSurface: 'unknown' },
        providerNativeVisibility: 'unknown',
      });
      yield { type: 'session_init', catId, sessionId: 'cli-lifecycle-refresh', timestamp: Date.now() };
      yield lifecycleStatus(catId, 'turn_accepted', 1_000);
      for (let n = 0; n < 40; n += 1) yield lifecycleStatus(catId, 'active', 2_000 + n, { itemObserved: true });
      // A silent stretch: the unchanged state is recorded again once per heartbeat.
      yield lifecycleStatus(catId, 'active', 32_000, { itemObserved: true });
      yield lifecycleStatus(catId, 'active', 32_001, { itemObserved: true });
      // A status without app-server lifecycle diagnostics is recorded every time, repeats included.
      for (let n = 0; n < 2; n += 1) yield { type: 'status', catId, content: 'compacting', timestamp: Date.now() };
      yield { type: 'text', catId, content: 'working', timestamp: Date.now() };
      for (let n = 0; n < 40; n += 1) {
        yield lifecycleStatus(catId, 'active', 40_000 + n, { itemObserved: true, toolSurfaceObserved: true });
      }
      yield lifecycleStatus(catId, 'completed', 50_000, { itemObserved: true, toolSurfaceObserved: true });
      yield { type: 'done', catId, timestamp: Date.now() };
    },
  };

  const messages = await collect(
    invokeSingleCat(
      {
        registry: {
          create: () => ({ invocationId: `inv-lifecycle-refresh-${++counter}`, callbackToken: `tok-${counter}` }),
          verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
        },
        sessionManager: {
          get: async () => undefined,
          getOrCreate: async () => ({}),
          store: async () => {},
          delete: async () => {},
          resolveWorkingDirectory: () => '/tmp/test',
        },
        threadStore: null,
        apiUrl: 'http://127.0.0.1:3004',
        sessionChainStore,
        transcriptWriter,
      },
      { catId, service, prompt: 'refresh', userId, threadId, isLastCat: true },
    ),
  );

  const streamed = messages.filter((msg) => msg.metadata?.diagnostics?.appServerLifecycle);
  assert.equal(streamed.length, 84, 'every refresh still reaches live consumers');
  const session = sessionChainStore.getActive(catId, threadId, userId);
  assert.ok(session, 'the invocation must have an active session');
  const active = await transcriptWriter.readActiveEvents({
    sessionId: session.id,
    threadId,
    catId: session.catId,
    seq: session.seq,
  });
  assert.deepEqual(
    active
      .filter((entry) => entry.event.type === 'status' && !entry.event.metadata?.diagnostics?.appServerLifecycle)
      .map((entry) => entry.event.content),
    ['compacting', 'compacting'],
  );
  const recorded = active
    .map((entry) => entry.event.metadata?.diagnostics?.appServerLifecycle)
    .filter(Boolean)
    .map((lifecycle) => [lifecycle.stage, lifecycle.toolSurfaceObserved, lifecycle.lastActivityAt]);
  assert.deepEqual(recorded, [
    ['turn_accepted', false, 1_000],
    ['active', false, 2_000],
    ['active', false, 32_000],
    ['active', true, 40_000],
    ['completed', true, 50_000],
  ]);
});
