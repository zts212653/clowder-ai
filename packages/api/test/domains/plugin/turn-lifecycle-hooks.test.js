import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { isTurnProviderSettlePayload } from '@clowder-ai/plugin-contract/lifecycle-hooks';
import {
  HostTurnLifecycleHooks,
  observeLifecyclePrompt,
} from '../../../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js';
import { DeclaredRuntimeContributions } from '../../../dist/domains/plugin/declared/declared-runtime-contributions.js';
import {
  admitLifecycleHooks,
  LifecycleHookRegistry,
} from '../../../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';

const turn = {
  invocationId: 'invocation-1',
  ownerUserId: 'owner',
  catId: 'cat',
  threadId: 'thread',
  sessionEpoch: 1,
  triggerMessage: { id: 'message-1', text: 'authorized input', origin: 'human' },
  recentMessageRefs: [],
  presentationBudget: { maxChars: 9, maxFragments: 3 },
};
const ended = {
  invocationId: turn.invocationId,
  ownerUserId: turn.ownerUserId,
  catId: turn.catId,
  threadId: turn.threadId,
  status: 'completed',
  userMessageRef: turn.triggerMessage.id,
  durationMs: 8,
};

function declaration(id, options = {}) {
  return { type: 'lifecycle-hook', hook: 'turn.init', id, method: id, ...options };
}

function binding(registry, pluginId, declarations, invoke) {
  const lifetime = new AbortController();
  const unregister = registry.register(
    { pluginId, pluginInstanceId: `${pluginId}:instance` },
    declarations,
    invoke,
    lifetime.signal,
  );
  return {
    stop() {
      lifetime.abort();
      unregister();
    },
  };
}

function contribution(id, text) {
  return {
    fragments: [{ id, tier: 'hint', text }],
    receipts: [{ hookId: id, opaqueRef: `${id}-receipt` }],
  };
}

test('declared hooks require an invoker and an exposed action before registration', async () => {
  const registry = new LifecycleHookRegistry();
  const hook = declaration('prompt');
  await assert.rejects(admitLifecycleHooks('instance', [hook], registry), { code: 'UNSUPPORTED_TRANSPORT' });
  const invokeLifecycleHook = async () => undefined;
  await assert.rejects(
    admitLifecycleHooks('instance', [hook], registry, { invokeLifecycleHook, exposes: async () => false }),
    { code: 'PROTOCOL_VIOLATION' },
  );
  assert.equal(
    await admitLifecycleHooks('instance', [hook], registry, { invokeLifecycleHook, exposes: async () => true }),
    invokeLifecycleHook,
  );
  assert.deepEqual(registry.bindings('turn.init'), []);
});

test('collects authorized contributions in a stable order within one presentation budget', async () => {
  const registry = new LifecycleHookRegistry();
  const seen = [];
  for (const [pluginId, priority, offered] of [
    ['z', 10, '6789'],
    ['a', 10, '123456'],
    ['denied', 1, 'private'],
    ['last', 100, 'xyz'],
  ]) {
    binding(registry, pluginId, [declaration(pluginId, { priority })], async (_instanceId, method) => {
      seen.push(method);
      return contribution(method, offered);
    });
  }
  const hooks = new HostTurnLifecycleHooks(registry, (_payload, candidate) => candidate.pluginId !== 'denied');
  const result = await hooks.collectTurnInit(turn);
  assert.deepEqual(seen, ['a', 'z', 'last']);
  assert.deepEqual(
    result.map(({ fragment }) => fragment.text),
    ['123456', 'xyz'],
  );
  assert.deepEqual(
    result.flatMap(({ receipts }) => receipts.map((receipt) => receipt.opaqueRef)),
    ['a-receipt', 'last-receipt'],
  );
});

test('session init applies each fragment limit and drops invalid output', async () => {
  const registry = new LifecycleHookRegistry();
  const session = {
    ownerUserId: turn.ownerUserId,
    catId: turn.catId,
    threadId: turn.threadId,
    sessionEpoch: 1,
    scope: 'thread',
    existingFingerprints: {},
  };
  binding(registry, 'invalid', [declaration('invalid', { hook: 'session.init' })], async () => ({
    fragments: 'invalid',
  }));
  binding(registry, 'valid', [declaration('valid', { hook: 'session.init' })], async () => ({
    fragments: [{ id: 'a', section: 'identity_context', text: 'capsule', fingerprint: 'v1', maxChars: 3 }],
  }));
  const hooks = new HostTurnLifecycleHooks(registry, () => true);
  assert.deepEqual(await hooks.collectSessionInit(session), [
    { id: 'a', section: 'identity_context', text: 'cap', fingerprint: 'v1', maxChars: 3 },
  ]);
});

test('deadline, failure and activation revocation fail open; late results are ignored', async () => {
  const registry = new LifecycleHookRegistry();
  binding(registry, 'time', [declaration('time', { timeoutMs: 5 })], async (_id, _method, _payload, signal) => {
    await delay(500, undefined, { signal });
    return contribution('time', 'late');
  });
  binding(registry, 'throws', [declaration('throws')], async () => {
    throw new Error('failure');
  });
  const { promise: started, resolve: markStarted } = Promise.withResolvers();
  const { promise: finished, resolve: finish } = Promise.withResolvers();
  const pending = binding(registry, 'pending', [declaration('pending')], async (_id, _method, _payload, signal) => {
    markStarted(signal);
    return finished;
  });
  const hooks = new HostTurnLifecycleHooks(registry, () => true);
  const collected = hooks.collectTurnInit(turn);
  const callSignal = await started;
  pending.stop();
  assert.equal(callSignal.aborted, true);
  assert.deepEqual(await collected, []);
  finish(contribution('pending', 'late'));
  assert.deepEqual(await hooks.collectTurnInit(turn), []);
});

test('turn ended is detached and receives only delivered receipts for the original active instance', async () => {
  const registry = new LifecycleHookRegistry();
  const delivered = {};
  for (const pluginId of ['first', 'second']) {
    binding(
      registry,
      pluginId,
      [declaration(pluginId), declaration('ended', { hook: 'turn.ended' })],
      async (_id, method, payload) => {
        if (method !== 'ended') return contribution(method, 'show');
        if ('deliveredReceipts' in payload)
          delivered[pluginId] = payload.deliveredReceipts?.map(({ opaqueRef }) => opaqueRef) ?? [];
        await delay(5);
      },
    );
  }
  const hooks = new HostTurnLifecycleHooks(registry, () => true);
  const entries = await hooks.collectTurnInit(turn);
  assert.equal(hooks.emitTurnEnded(ended, entries.slice(0, 1)), undefined);
  assert.deepEqual(delivered, {});
  await delay(10);
  assert.deepEqual(delivered, { first: ['first-receipt'], second: [] });
});

test('provider acceptance settles live references on their declaring lifecycle action', async () => {
  const registry = new LifecycleHookRegistry();
  const calls = [];
  const hook = declaration('opening', { providerPresentation: true });
  const plugin = binding(registry, 'first', [hook], async (_id, method, payload) => {
    calls.push({ method, payload });
    return { settledRefs: payload.deliveredRefs };
  });
  const [entry] = registry.bindings('turn.init');
  const hooks = new HostTurnLifecycleHooks(registry, () => true);
  const { ownerUserId, threadId, catId, invocationId, sessionEpoch } = turn;
  const scope = { ownerUserId, threadId, catId, invocationId, sessionEpoch, attemptRef: 'attempt' };
  const now = Date.now();
  const fragments = [
    { binding: entry, provider: { scope, ref: 'delivered', expiresAt: now + 10_000 } },
    { binding: entry, provider: { scope, ref: 'expired', expiresAt: now - 1 } },
    { binding: entry },
  ];
  const requestGenerationId = randomUUID();
  const body = 'accepted provider input';
  const submission = { requestGenerationId, body, needsTransportAck: true, fragments };
  assert.equal(observeLifecyclePrompt(submission, requestGenerationId), null);
  assert.equal(observeLifecyclePrompt(submission, requestGenerationId, 'different prompt'), null);
  assert.equal(observeLifecyclePrompt(submission, randomUUID(), body), null);
  const { delivery: accepted } = observeLifecyclePrompt(submission, requestGenerationId, body);
  assert.equal(accepted.generationId, 'sha256:' + createHash('sha256').update(body).digest('hex'));
  await hooks.settleProviderDelivery(fragments, accepted);
  assert.deepEqual(calls, [
    {
      method: 'opening',
      payload: { ...scope, phase: 'settle_presentation', deliveredRefs: ['delivered'], delivery: accepted },
    },
  ]);
  assert.equal(isTurnProviderSettlePayload(calls[0].payload), true);
  plugin.stop();
  await hooks.settleProviderDelivery(fragments, accepted);
  assert.equal(calls.length, 1);
});

test('one plugin cannot reset the session action budget with another declaration', async () => {
  const registry = new LifecycleHookRegistry();
  const seen = [];
  binding(
    registry,
    'first',
    [
      declaration('slow', { hook: 'session.init', timeoutMs: 10_000, priority: 1 }),
      declaration('again', { hook: 'session.init', priority: 2 }),
    ],
    async (_id, method, _payload, signal) => {
      seen.push(method);
      await delay(5_000, undefined, { signal });
    },
  );
  binding(registry, 'second', [declaration('next', { hook: 'session.init' })], async (_id, method) => {
    seen.push(method);
    return { fragments: [] };
  });
  const hooks = new HostTurnLifecycleHooks(registry, () => true);
  await hooks.collectSessionInit({
    ownerUserId: turn.ownerUserId,
    catId: turn.catId,
    threadId: turn.threadId,
    sessionEpoch: 1,
    scope: 'thread',
    existingFingerprints: {},
  });
  assert.deepEqual(seen, ['slow', 'next']);
});

test('runtime contribution revocation aborts an admitted hook before runtime shutdown', async () => {
  const registry = new LifecycleHookRegistry();
  const runtime = new DeclaredRuntimeContributions({ packages: {}, configuration: {}, lifecycleHooks: registry });
  const start = (pluginId) =>
    runtime.activate(
      {
        instance: { pluginInstanceId: pluginId },
        packageRecord: { pluginId, manifest: { contributions: [declaration('collect')] } },
      },
      async () => undefined,
      {
        exposes: async () => true,
        invokeLifecycleHook: async (_id, _method, _payload, signal) => {
          callStarted.resolve(signal);
          return new Promise(() => {});
        },
      },
    );
  const callStarted = Promise.withResolvers();
  await start('first');
  const hooks = new HostTurnLifecycleHooks(registry, () => true);
  const result = hooks.collectTurnInit(turn);
  const signal = await callStarted.promise;
  runtime.revokeLifecycleHooks('first');
  assert.equal(signal.aborted, true);
  assert.deepEqual(await result, []);
  assert.deepEqual(registry.bindings('turn.init'), []);
  await runtime.deactivate('first');
  await start('first');
  await start('second');
  runtime.revokeAllLifecycleHooks();
  assert.deepEqual(registry.bindings('turn.init'), []);
  await runtime.deactivateAll();
});
