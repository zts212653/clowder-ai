import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AuthInvocationKeys } from '../dist/domains/cats/services/agents/invocation/auth-invocation-keys.js';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import {
  bindQueueInvocationSource,
  readInvocationTriggerSource,
} from '../dist/domains/cats/services/agents/invocation/invocation-trigger-source.js';
import { InMemoryQueueLedgerStore } from '../dist/domains/cats/services/agents/invocation/queue-ledger/InMemoryQueueLedgerStore.js';
import { createQueueLedgerAdmission } from '../dist/domains/cats/services/agents/invocation/queue-ledger/QueueLedgerAdmission.js';
import { RedisQueueLedgerStore } from '../dist/domains/cats/services/agents/invocation/queue-ledger/RedisQueueLedgerStore.js';
import { RedisAuthInvocationBackend } from '../dist/domains/cats/services/agents/invocation/RedisAuthInvocationBackend.js';
import { authRecordFromRedisHash } from '../dist/domains/cats/services/agents/invocation/RedisAuthInvocationRecord.js';
import { ownedRedisFixture } from './helpers/owned-redis-fixture.js';
import { CAT, OWNER, schedulerReadFixture } from './helpers/scheduler-read-fixture.js';

const owned = ownedRedisFixture('invocation-source');

test('private receipt storage failure remains a server failure instead of masquerading as a revoked source', async (t) => {
  const f = await schedulerReadFixture(t);
  const admission = await f.queue.enqueueDurable({
    threadId: f.thread.id,
    userId: OWNER,
    kind: 'private_input',
    from: { kind: 'system', service: 'scheduler' },
    sourceId: 'storage-failure-wake',
    targetCats: [CAT],
    sourceCategory: 'scheduled',
    ownerAuthProvenance: 'strict',
    content: 'Continue accepted work',
    intent: 'execute',
    autoExecute: true,
  });
  const source = bindQueueInvocationSource(admission.entry);
  const auth = await f.registry.create(
    OWNER,
    CAT,
    f.thread.id,
    undefined,
    undefined,
    undefined,
    undefined,
    'strict',
    undefined,
    undefined,
    source,
  );
  f.queue.readPrivateAdmissionFingerprint = async () => {
    throw new Error('receipt storage unavailable');
  };
  const response = await f.search({ 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken });
  assert.equal(response.statusCode, 503, response.body);
  assert.equal(response.json().degradeReason, 'message_search_error');
  assert.equal(f.stats.reads, 0);
});

function row() {
  return createQueueLedgerAdmission({
    sourceId: 'original-private-source',
    kind: 'private_input',
    threadId: 'home',
    owner: { kind: 'user', userId: 'owner' },
    from: { kind: 'system', service: 'scheduler' },
    targetCatIds: ['codex'],
    content: 'Continue the accepted work',
    intent: 'execute',
    ownerAuthProvenance: 'strict',
    enqueuedAt: 1,
    sourceCategory: 'scheduled',
  })[0];
}

for (const backend of ['memory', 'redis']) {
  test(`${backend}: source coordinates preserve previously retired private admission receipts`, async () => {
    const redis = backend === 'redis' ? owned.client(`${randomUUID()}:`) : undefined;
    const store = redis ? new RedisQueueLedgerStore(redis) : new InMemoryQueueLedgerStore();
    const entry = row();
    assert.equal((await store.enqueue([entry])).outcome, 'enqueued');
    assert.equal((await store.claim(entry.threadId, entry.id, 'claim', 2)).outcome, 'claimed');
    assert.equal((await store.commit(entry.threadId, entry.id, 'claim', 'processing', 3)).outcome, 'updated');
    assert.equal(await store.get(entry.threadId, entry.id), null);
    const annotated = {
      ...entry,
      execution: {
        ...entry.execution,
        failureReturnSourceMessageIdsByCat: { codex: ['input'] },
        persistentSourceCoords: {
          sourceThreadId: 'home',
          sourceMessageId: 'input',
          failureMessageId: 'failure',
        },
      },
    };
    assert.equal((await store.replayPrivateAdmission(annotated)).outcome, 'replayed');
    const changed = { ...annotated, payload: { ...annotated.payload, content: 'Different work' } };
    assert.equal((await store.replayPrivateAdmission(changed)).outcome, 'conflict');
  });
}

test('Redis restart retains the typed control source; missing or mismatched typed payload fails closed and legacy Messages remain readable', async () => {
  const redis = owned.client(`${randomUUID()}:`);
  const source = bindQueueInvocationSource(row());
  const registry = new InvocationRegistry({ backend: new RedisAuthInvocationBackend(redis) });
  const auth = await registry.create(
    'owner',
    'codex',
    'home',
    undefined,
    'legacy-control-display-id',
    undefined,
    'legacy-control-display-id',
    'strict',
    undefined,
    undefined,
    source,
  );
  const restarted = new InvocationRegistry({ backend: new RedisAuthInvocationBackend(redis) });
  const verified = await restarted.verify(auth.invocationId, auth.callbackToken);
  assert.equal(verified.ok, true);
  assert.deepEqual(readInvocationTriggerSource(verified.record), source);
  assert.equal(verified.record.originTriggerMessageId, undefined);
  const fields = await redis.hgetall(AuthInvocationKeys.record(auth.invocationId));
  const missing = { ...fields };
  delete missing.triggerSource;
  assert.equal(authRecordFromRedisHash(missing, new Set()), null);
  assert.equal(authRecordFromRedisHash({ ...fields, triggerSourceKind: 'message' }, new Set()), null);
  const legacy = { ...fields, originTriggerMessageId: 'real-persisted-message' };
  delete legacy.triggerSourceKind;
  delete legacy.triggerSource;
  assert.deepEqual(readInvocationTriggerSource(authRecordFromRedisHash(legacy, new Set())), {
    kind: 'message',
    threadId: 'home',
    messageId: 'real-persisted-message',
  });
});
