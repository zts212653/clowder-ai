import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createMemoryPeopleDeferredActions } from '../../../dist/domains/plugin/host-surface/memory/people/memory-people-deferred-actions.js';

const pluginInstanceId = 'fixture-deferred-actions';
const ownerUserId = 'fixture-callback-owner';
const browserOwnerId = 'fixture-browser-owner';
const invocationId = 'fixture-callback-invocation';
const receiptId = `deferred_person_${'a'.repeat(32)}`;
const otherReceipt = `deferred_person_${'b'.repeat(32)}`;
const expectedRevision = `sha256:${'c'.repeat(64)}`;
const requestId = `deferred_callback_${createHash('sha256').update([ownerUserId, invocationId, 'forget', receiptId].join('\0')).digest('hex')}`;

test('deferred terminal callback reads and finishes the recovery plan only for its exact authorized owner', async () => {
  const writeOpportunityLineage = {
    reflexId: 'asr-person-memory',
    reflexVersion: 1,
    opportunityId: `write_opp_${'d'.repeat(32)}`,
    dedupeLineage: `write_lineage_${'d'.repeat(32)}`,
    generation: 1,
  };
  const stored = {
    receiptId,
    ownerUserId,
    requesterCatId: 'fixture-cat',
    state: 'withdrawn',
    dedupeHash: 'e'.repeat(64),
    retention: 'owner_controlled_no_ttl',
    createdAt: 100,
    updatedAt: 200,
    ownerForget: { requestId, expectedRevision },
    writeOpportunityLineage,
  };
  const raw = JSON.stringify(stored);
  const operations = [];
  const port = createMemoryPeopleDeferredActions({
    pluginInstanceId,
    ownerUserId: browserOwnerId,
    assertActivation() {},
    redis: {
      async get(key) {
        assert.match(key, /fixture-callback-owner/);
        return raw;
      },
      async eval() {
        operations.push('finish');
        return '1';
      },
    },
    terminalLedger: {
      async recordInvalidated(input) {
        assert.equal(input.ownerUserId, ownerUserId);
        assert.equal(input.dedupeLineage, writeOpportunityLineage.dedupeLineage);
        operations.push(input.reason);
      },
    },
    deliveryStore: {
      async purgeLineage(owner, lineage) {
        assert.equal(owner, ownerUserId);
        assert.equal(lineage, writeOpportunityLineage.dedupeLineage);
        operations.push('purge');
      },
    },
  });
  const scope = { action: 'forget', receiptId, requestId, expectedRevision };
  const caller = {
    userId: ownerUserId,
    catId: 'fixture-cat',
    threadId: 'fixture-thread',
    invocationId,
    memoryPeopleDeferredAction: scope,
    async assertCurrent() {},
  };
  const run = (work, overrides) => withPluginCallContext(pluginInstanceId, { ...caller, ...overrides }, work);
  const finish = {
    kind: 'finish_forget',
    receiptId,
    requestId,
    expectedRevision,
    expectedRaw: raw,
    ownerForgetRequestId: requestId,
  };
  await run(async () => {
    await assert.rejects(port.readOwnerDeferredReceipt({ receiptId: otherReceipt }), /access_denied/);
    assert.deepEqual(await port.readOwnerDeferredReceipt({ receiptId }), { raw, lineageInvalidationAvailable: true });
    assert.equal(await port.commitOwnerDeferredReceipt(finish), 'CONFLICT');
    await assert.rejects(
      port.invalidateOwnerDeferredReceipt({ receiptId, requestId, expectedRaw: raw, reason: 'superseded' }),
      /scope_changed/,
    );
    await port.invalidateOwnerDeferredReceipt({ receiptId, requestId, expectedRaw: raw, reason: 'source_forgotten' });
    assert.equal(await port.commitOwnerDeferredReceipt(finish), '1');
  });
  assert.deepEqual(operations, ['source_forgotten', 'purge', 'finish']);
  await assert.rejects(
    run(() => port.readOwnerDeferredReceipt({ receiptId }), { invocationId: 'foreign-invocation' }),
    /access_denied/,
  );
  await assert.rejects(
    run(() => port.readOwnerDeferredReceipt({ receiptId }), { userId: 'foreign-owner' }),
    /access_denied/,
  );
  await assert.rejects(
    run(() => port.readOwnerDeferredReceipt({ receiptId }), { catId: 'user' }),
    /access_denied/,
  );
});
