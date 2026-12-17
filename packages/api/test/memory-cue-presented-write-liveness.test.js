import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HostTurnLifecycleHooks } from '../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js';
import { LifecycleHookRegistry } from '../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';

test('a stalled private presentation writer neither blocks the Host timer nor keeps the old activation live', async () => {
  const registry = new LifecycleHookRegistry();
  const activation = new AbortController();
  const release = Promise.withResolvers();
  const running = Promise.withResolvers();
  const receipts = [];
  registry.register(
    { pluginId: 'fixture.presentation', pluginInstanceId: 'fixture-instance' },
    [{ type: 'lifecycle-hook', id: 'writer', hook: 'turn.init', method: 'fixture.settle', providerPresentation: true }],
    async (_id, _method, payload, signal) => {
      running.resolve(signal);
      await release.promise;
      signal.throwIfAborted();
      receipts.push(...payload.deliveredRefs);
      return { settledRefs: payload.deliveredRefs };
    },
    activation.signal,
  );
  const binding = registry.bindings('turn.init')[0];
  const hooks = new HostTurnLifecycleHooks(registry, () => true);
  const scope = {
    ownerUserId: 'owner',
    threadId: 'thread',
    catId: 'codex',
    invocationId: 'turn',
    sessionEpoch: 1,
    attemptRef: 'attempt',
  };
  const at = Date.now();
  let completed = false;
  const settling = hooks
    .settleProviderDelivery([{ binding, provider: { scope, ref: 'private-receipt', expiresAt: at + 10_000 } }], {
      generationId: 'exact-generation',
      occurredAt: at,
    })
    .then(() => {
      completed = true;
    });
  const signal = await running.promise;
  try {
    await delay(10);
    assert.equal(completed, false);
    assert.deepEqual(receipts, []);
    activation.abort();
    assert.equal(signal.aborted, true);
    await settling;
    assert.equal(completed, true);
  } finally {
    release.resolve();
  }
  await delay(0);
  assert.deepEqual(receipts, []);
});
