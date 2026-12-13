import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ApprovalProducerRegistry,
  bindLegacyApprovalProducer,
} from '../../src/domains/approval-hub/ApprovalProducerRegistry.js';
import { createMemoryApprovalAdapter } from '../../src/domains/approval-hub/adapters/memory-approval-adapter.js';
import { F246NeedsMeProducerAdapter } from '../../src/domains/growing/NeedsMeProducerAdapter.js';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('simultaneous inbox and needs-me projections share one pending read per memory producer and owner', async () => {
  const calls: string[] = [];
  const registry = new ApprovalProducerRegistry(
    Object.fromEntries(
      (['F231', 'F260', 'F221', 'F321', 'F276'] as const).map((id) => [
        id,
        bindLegacyApprovalProducer(
          createMemoryApprovalAdapter(id, {
            isReady: () => true,
            async attempt(_request, caller) {
              calls.push(`${caller.userId}:${id}`);
              return { status: 'returned', value: { records: [] } };
            },
          }),
        ),
      ]),
    ),
  );
  const needsMe = new F246NeedsMeProducerAdapter(registry);
  await Promise.all(
    Array.from({ length: 8 }, (_, i) => {
      const user = i === 7 ? 'second-owner' : 'owner';
      return Promise.all([registry.listPending(user), needsMe.listCurrentReceipts(user)]);
    }),
  );
  assert.equal(calls.length, 10);
  assert.equal(new Set(calls).size, 10);
});

test('reads arriving after dispatch join a fresh batch and observe a decision made during the first read', async () => {
  const started = gate();
  const release = gate();
  let decided = false;
  let calls = 0;
  const adapter = createMemoryApprovalAdapter('F221', {
    isReady: () => true,
    async attempt(_request, caller) {
      calls++;
      const records = decided
        ? []
        : [
            {
              proposalId: 'first',
              sourceFeatureId: 'F221',
              ownerUserId: caller.userId,
              requesterCatId: 'requester',
              createdAt: 1,
              status: 'pending',
              inlineApprovable: false,
              summary: 'pending',
              detail: {},
              navigation: { state: 'legacy_unanchored' },
            },
          ];
      started.resolve();
      await release.promise;
      return { status: 'returned', value: { records } };
    },
  });
  const before = adapter.listPending('owner');
  await started.promise;
  decided = true;
  const after = [adapter.listPending('owner'), adapter.listPending('owner')];
  await Promise.resolve();
  assert.equal(calls, 1);
  release.resolve();
  assert.equal((await before).length, 1);
  assert.deepEqual(await Promise.all(after), [[], []]);
  assert.equal(calls, 2);
  assert.deepEqual(await adapter.listPending('owner'), []);
  assert.equal(calls, 3);
});

test('a failed batch rejects all its callers and a queued read retries independently', async () => {
  const started = gate();
  const release = gate();
  let calls = 0;
  const adapter = createMemoryApprovalAdapter('F231', {
    isReady: () => true,
    async attempt() {
      if (++calls === 1) {
        started.resolve();
        await release.promise;
        return { status: 'failed', effect: 'unknown', error: new Error('unavailable') };
      }
      return { status: 'returned', value: { records: [] } };
    },
  });
  const first = Promise.allSettled([adapter.listPending('owner'), adapter.listPending('owner')]);
  await started.promise;
  const next = adapter.listPending('owner');
  release.resolve();
  for (const outcome of await first) {
    assert.equal(outcome.status, 'rejected');
    assert.equal(outcome.reason.statusCode, 503);
    assert.equal(outcome.reason.code, 'APPROVAL_HISTORY_UNAVAILABLE');
  }
  assert.deepEqual(await next, []);
  assert.equal(calls, 2);
});
