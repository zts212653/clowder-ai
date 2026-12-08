import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeferredPersonMemoryReceiptKeys } from '../../../dist/domains/memory/deferred-person-memory-redis-contract.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createMemoryPeopleDeferredReadPort } from '../../../dist/domains/plugin/host-surface/memory/people/memory-people-deferred-read.js';

const owner = 'private:owner';
const pluginInstanceId = 'deferred-list-fixture';
const prefix = 'isolated[*]?\\:';
const receiptId = (index) => `deferred_person_${index.toString(16).padStart(32, '0')}`;
const receipt = (index, ownerUserId = owner) =>
  JSON.stringify(
    {
      receiptId: receiptId(index),
      ownerUserId,
      requesterCatId: 'clerk',
      dedupeHash: 'a'.repeat(64),
      retention: 'owner_controlled_no_ttl',
      createdAt: 10,
      updatedAt: 20,
      state: 'withdrawn',
    },
    null,
    2,
  );
const key = (index, ownerUserId = owner) => DeferredPersonMemoryReceiptKeys.receipt(ownerUserId, receiptId(index));

function invoke(work, overrides = {}) {
  return withPluginCallContext(
    pluginInstanceId,
    {
      userId: owner,
      catId: 'user',
      threadId: 'default',
      invocationId: 'deferred-list',
      memoryPrivateOwnerAccess: true,
      memoryPeopleDeferredRead: true,
      assertCurrent: async () => {},
      ...overrides,
    },
    work,
  );
}

test('the deferred Owner port performs one canonical Redis window and returns every overshoot record', async () => {
  const valid = Array.from({ length: 205 }, (_, index) => index + 1);
  const values = new Map(valid.map((index) => [key(index), receipt(index)]));
  values.set(key(206), receipt(206, 'foreign'));
  values.set(key(207), receipt(208));
  values.set(key(209, 'foreign'), receipt(209, 'foreign'));
  let scanned = 0;
  const loaded = [];
  const port = createMemoryPeopleDeferredReadPort({
    pluginInstanceId,
    ownerUserId: owner,
    assertActivation() {},
    redis: {
      options: { keyPrefix: prefix },
      async scan(cursor, match, pattern, count, limit) {
        scanned++;
        assert.deepEqual(
          [match, pattern, count, limit],
          ['MATCH', 'isolated\\[\\*\\]\\?\\\\:person-memory:deferred-receipt:private%3Aowner:*', 'COUNT', 200],
        );
        assert.equal(cursor, scanned === 1 ? '0' : '81');
        return scanned === 1 ? ['81', [...values.keys()].map((logical) => prefix + logical)] : ['0', []];
      },
      async get(logical) {
        loaded.push(logical);
        return values.get(logical) ?? null;
      },
    },
  });

  await assert.rejects(port.scanOwnerDeferredReceipts({ cursor: '0' }), /access_denied/);
  for (const overrides of [
    { userId: 'foreign' },
    { catId: 'clerk' },
    { memoryPrivateOwnerAccess: false },
    { memoryPeopleDeferredRead: false },
  ]) {
    await assert.rejects(
      invoke(() => port.scanOwnerDeferredReceipts({ cursor: '0' }), overrides),
      /access_denied/,
    );
  }
  await assert.rejects(invoke(() => port.scanOwnerDeferredReceipts({ cursor: '0*' })));
  assert.equal(scanned, 0);

  await invoke(async () => {
    const first = await port.scanOwnerDeferredReceipts({ cursor: '0' });
    assert.deepEqual(first, { nextCursor: '81', records: valid.map((index) => receipt(index)) });
    assert.equal(scanned, 1);
    assert.ok(!loaded.includes(key(209, 'foreign')));
    assert.deepEqual(await port.scanOwnerDeferredReceipts({ cursor: '81' }), { nextCursor: null, records: [] });
    assert.equal(scanned, 2);
  });
});

test('deferred receipt data stays private when the caller expires during Redis hydration', async () => {
  let revoked = false;
  const port = createMemoryPeopleDeferredReadPort({
    pluginInstanceId,
    ownerUserId: owner,
    assertActivation() {},
    redis: {
      options: {},
      async scan() {
        return ['0', [key(1)]];
      },
      async get() {
        revoked = true;
        return receipt(1);
      },
    },
  });
  await assert.rejects(
    invoke(() => port.scanOwnerDeferredReceipts({ cursor: '0' }), {
      async assertCurrent() {
        if (revoked) throw new Error('browser request expired');
      },
    }),
    /browser request expired/,
  );
});
