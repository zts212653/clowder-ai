import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PersonMemoryKeys as keys } from '../../../dist/domains/memory/people/person-memory-keys.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createMemoryPeopleOwnerMutationPort } from '../../../dist/domains/plugin/host-surface/memory/people/memory-people-owner-mutation.js';
import { ownedRedisFixture } from '../../helpers/owned-redis-fixture.js';

const pluginInstanceId = 'memory-owner-mutation-fixture';
const owner = 'owner:other-profile';
const personId = 'person_fixture';
const claimId = 'person_claim_fixture:original';
const eventId = 'person_event_fixture:original';
const relationshipId = 'relationship_fixture';
const originalSource = { kind: 'message', threadId: 'thread', messageId: 'original' };
const sourceMessageRef = { kind: 'message', threadId: 'thread', messageId: 'correction' };
const at = 400;
const previousAt = 100;
const anchor = (existingTruthRef, source = sourceMessageRef, authorizedAt = at) => ({
  kind: 'anchored_correction',
  sourceMessageRef: source,
  existingTruthRef,
  authorizedAt,
});
const originalAuthority = anchor(claimId, originalSource, previousAt);
const originalClaim = {
  claimId,
  personId,
  ownerUserId: owner,
  status: 'current',
  recordedAt: previousAt,
  validFrom: previousAt,
  payload: { kind: 'reported_fact', predicate: 'organization_unit', value: 'Earlier', assertedBy: 'owner' },
  sourceRefs: [originalSource],
  materializedBy: originalAuthority,
};
const originalEvent = {
  eventId,
  relationshipId,
  ownerUserId: owner,
  eventKind: 'conversation',
  headline: 'Earlier conversation',
  status: 'active',
  recordedAt: previousAt,
  sourceRefs: [originalSource],
  materializedBy: originalAuthority,
};
const originalRelationship = {
  relationshipId,
  personId,
  ownerUserId: owner,
  status: 'current',
  createdAt: previousAt,
  sourceRefs: [originalSource],
  materializedBy: originalAuthority,
  transitions: [
    {
      status: 'current',
      recordedAt: previousAt,
      sourceRefs: [originalSource],
      materializedBy: originalAuthority,
    },
  ],
};
const rawEvent = JSON.stringify(originalEvent, null, 2);
const rawRelationship = JSON.stringify(originalRelationship, null, 2);
const claimScope = { operation: 'people.claim.correct', personId, expectedCurrentClaimId: claimId, requestId: 'fix-1' };
const eventScope = { operation: 'people.event.amend', personId, expectedEventId: eventId, requestId: 'amend-1' };

function caller(scope, work, changes = {}) {
  return withPluginCallContext(
    pluginInstanceId,
    {
      catId: 'codex',
      userId: owner,
      threadId: 'thread',
      invocationId: 'callback',
      a2aTriggerMessageId: sourceMessageRef.messageId,
      memoryPeopleOwnerMutation: { scope, sourceMessageRef, at },
      assertCurrent: async () => {},
      ...changes,
    },
    work,
  );
}

function correctCommit() {
  return {
    ...claimScope,
    predicate: originalClaim.payload.predicate,
    superseded: { ...originalClaim, status: 'superseded', validTo: at },
    successor: {
      claimId: 'person_claim_fixture:correction:fix-1',
      ownerUserId: owner,
      personId,
      status: 'current',
      recordedAt: at,
      payload: { ...originalClaim.payload, value: 'Changed' },
      sourceRefs: [sourceMessageRef],
      materializedBy: anchor(claimId),
      supersedesClaimId: claimId,
    },
  };
}

function eventCommit() {
  return {
    ...eventScope,
    expectedRelationshipRaw: rawRelationship,
    expectedEventRaw: rawEvent,
    superseded: { ...originalEvent, status: 'superseded' },
    successor: {
      ...originalEvent,
      eventId: 'person_event_fixture:amendment:amend-1',
      headline: 'Changed',
      recordedAt: at,
      sourceRefs: [sourceMessageRef],
      materializedBy: anchor(eventId),
      amendsEventId: eventId,
    },
  };
}

test('the port binds each method to the authenticated callback and exact source scope', async () => {
  let entered = 0;
  let revoked = false;
  const port = createMemoryPeopleOwnerMutationPort({
    pluginInstanceId,
    assertActivation() {
      if (revoked) throw new Error('activation revoked');
    },
    redis: {
      async get(key) {
        entered++;
        assert.equal(key, keys.claim(owner, claimId));
        return JSON.stringify(originalClaim);
      },
    },
  });
  await assert.rejects(port.admitOwnerMutation(claimScope), /access_denied/);
  await assert.rejects(
    caller(claimScope, () => port.admitOwnerMutation(claimScope), { originTriggerMessageId: 'different' }),
    /access_denied/,
  );
  await caller(claimScope, async () => {
    assert.equal(await port.admitOwnerMutation({ ...claimScope, requestId: 'other' }), null);
    assert.deepEqual(await port.admitOwnerMutation(claimScope), { sourceMessageRef, at });
    assert.equal(await port.readOwnerMutationValue({ family: 'claim', id: 'person_claim_other' }), null);
    assert.equal(await port.commitOwnerMutation({ ...correctCommit(), requestId: 'other' }), 'NOT_AVAILABLE');
    assert.equal(
      await port.commitOwnerMutation({
        ...correctCommit(),
        successor: { ...correctCommit().successor, sourceRefs: [originalSource] },
      }),
      'CONFLICT',
    );
    assert.equal(entered, 0);
    assert.equal(await port.readOwnerMutationValue({ family: 'claim', id: claimId }), JSON.stringify(originalClaim));
    assert.equal(entered, 1);
  });
  revoked = true;
  await assert.rejects(
    caller(claimScope, () => port.readOwnerMutationValue({ family: 'claim', id: claimId })),
    /activation revoked/,
  );
});

const ownedRedis = ownedRedisFixture('f276-owner-mutation', { windowsTcp: true });

async function isolatedPort(t) {
  const prefix = 'f276-owner-mutation:' + randomUUID() + ':';
  const redis = ownedRedis.client(prefix);
  await redis.connect();
  t.after(() => redis.quit());
  await redis.ping();
  return {
    redis,
    prefix,
    port: createMemoryPeopleOwnerMutationPort({ pluginInstanceId, redis, assertActivation() {} }),
  };
}

test('claim correction and retirement retain scoped concurrent receipts and original prefixed artifact keys', async (t) => {
  const { redis, prefix, port } = await isolatedPort(t);
  const predecessor = keys.claim(owner, claimId);
  const currentKey = keys.currentClaim(owner, personId, originalClaim.payload.predicate);
  const artifactKey = keys.personArtifacts(owner, personId);
  await redis.set(predecessor, JSON.stringify(originalClaim));
  await redis.set(currentKey, claimId);
  const request = correctCommit();
  const [first, retry] = await Promise.all([
    caller(claimScope, () => port.commitOwnerMutation(request)),
    caller(claimScope, () => port.commitOwnerMutation(request)),
  ]);
  const found = [first, retry].sort();
  assert.deepEqual(
    found.map((value) => value.slice(0, value.indexOf(':'))),
    ['APPLIED', 'REPLAYED'],
  );
  assert.deepEqual(
    found.map((value) => JSON.parse(value.slice(value.indexOf(':') + 1))),
    [request.successor, request.successor],
  );
  assert.equal(await redis.get(currentKey), request.successor.claimId);
  assert.deepEqual(JSON.parse(await redis.get(predecessor)), request.superseded);
  assert.deepEqual(await redis.zrange(keys.personClaims(owner, personId), 0, -1), [request.successor.claimId]);

  const retirement = {
    operation: 'people.claim.retire',
    personId,
    requestId: 'retire-1',
    expectedCurrentClaimId: request.successor.claimId,
  };
  const superseded = { ...request.successor, status: 'superseded', validTo: at };
  const retired = {
    ...request.successor,
    claimId: 'person_claim_fixture:retirement:retire-1',
    status: 'retired',
    materializedBy: anchor(request.successor.claimId),
    supersedesClaimId: request.successor.claimId,
  };
  const retiredResult = await caller(retirement, () =>
    port.commitOwnerMutation({
      ...retirement,
      predicate: originalClaim.payload.predicate,
      superseded,
      successor: retired,
    }),
  );
  assert.ok(retiredResult.startsWith('APPLIED:'));
  assert.deepEqual(JSON.parse(retiredResult.slice(8)), retired);
  assert.equal(await redis.get(currentKey), null);
  assert.deepEqual(
    new Set(await redis.smembers(artifactKey)),
    new Set(
      [
        keys.claim(owner, request.successor.claimId),
        keys.claim(owner, retired.claimId),
        keys.correction(owner, claimScope.requestId),
        keys.correction(owner, retirement.requestId),
        currentKey,
      ].map((key) => prefix + key),
    ),
  );
  assert.ok((await redis.keys(prefix + '*')).every((key) => key.startsWith(prefix)));
});

test('event amendment scopes indexed records and writes exact CAS receipts without partial writes', async (t) => {
  const { redis, port } = await isolatedPort(t);
  const originalKey = keys.event(owner, eventId);
  const eventIndex = keys.personEvents(owner, personId);
  const relationshipKey = keys.relationship(owner, relationshipId);
  await redis.set(originalKey, rawEvent);
  await redis.set(relationshipKey, rawRelationship);
  await redis.zadd(eventIndex, previousAt, eventId);
  const foreignEventId = 'person_event_other:original';
  const foreignRelationshipId = 'relationship_other';
  await redis.set(
    keys.event(owner, foreignEventId),
    JSON.stringify({
      ...originalEvent,
      eventId: foreignEventId,
      relationshipId: foreignRelationshipId,
    }),
  );
  await redis.set(
    keys.relationship(owner, foreignRelationshipId),
    JSON.stringify({
      ...originalRelationship,
      personId: 'person_other',
      relationshipId: foreignRelationshipId,
    }),
  );
  const request = eventCommit();
  await caller(eventScope, async () => {
    assert.equal(await port.readOwnerMutationValue({ family: 'event', id: foreignEventId }), null);
    assert.equal(await port.readOwnerMutationValue({ family: 'relationship', id: foreignRelationshipId }), null);
    assert.deepEqual(await port.listOwnerMutationEvents({ personId: 'person_other' }), []);
    assert.deepEqual(await port.listOwnerMutationEvents({ personId }), [eventId]);
    assert.equal(await port.readOwnerMutationValue({ family: 'relationship', id: relationshipId }), rawRelationship);
    assert.equal(
      await port.commitOwnerMutation({
        ...request,
        expectedRelationshipRaw: JSON.stringify(originalRelationship),
      }),
      'CONFLICT',
    );
    assert.equal(await redis.get(originalKey), rawEvent);

    const artifacts = keys.personArtifacts(owner, personId);
    await redis.set(artifacts, 'wrong collection type');
    assert.equal(await port.commitOwnerMutation(request), 'CONFLICT');
    assert.equal(await redis.get(originalKey), rawEvent);
    assert.equal(await redis.get(keys.event(owner, request.successor.eventId)), null);
    assert.equal(await redis.get(keys.amendment(owner, eventScope.requestId)), null);
    await redis.del(artifacts);

    const applied = await port.commitOwnerMutation(request);
    assert.ok(applied.startsWith('APPLIED:'));
    assert.equal(await port.commitOwnerMutation(request), applied.replace('APPLIED:', 'REPLAYED:'));
    assert.deepEqual(JSON.parse(await redis.get(originalKey)), request.superseded);
    assert.equal(await redis.get(keys.eventSuccessor(owner, eventId)), request.successor.eventId);
    assert.deepEqual(await redis.zrange(keys.relationshipEvents(owner, relationshipId), 0, -1), [
      request.successor.eventId,
    ]);
    assert.equal(
      await port.readOwnerMutationValue({ family: 'amendment', id: eventScope.requestId }),
      applied.slice(8),
    );
  });
});
