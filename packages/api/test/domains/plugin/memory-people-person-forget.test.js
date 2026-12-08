import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createRedisClient } from '@cat-cafe/shared/utils';

import { DeferredPersonMemoryReceiptKeys as Deferred } from '../../../dist/domains/memory/deferred-person-memory-redis-contract.js';
import { deferredReceiptLineageMarker } from '../../../dist/domains/memory/people/person-memory-delta-lineage.js';
import { PersonMemoryKeys as Keys } from '../../../dist/domains/memory/people/person-memory-keys.js';
import { personAggregateOwnerRevision } from '../../../dist/domains/memory/people/person-memory-owner-revision.js';
import {
  WriteOpportunityDeliveryKeys as Delivery,
  RedisWriteOpportunityDeliveryStore,
} from '../../../dist/domains/memory/people/RedisWriteOpportunityDeliveryStore.js';
import { WriteOpportunityTerminalKeys as Terminal } from '../../../dist/domains/memory/people/write-opportunity-terminal-redis-contract.js';
import { createMemoryPeoplePersonForgetStore } from '../../../dist/domains/plugin/host-surface/memory/people/memory-people-person-forget.js';
import {
  assertRedisIsolationOrThrow,
  cleanupClientKeyspace,
  redisIsolationSkipReason,
} from '../../helpers/redis-test-helpers.js';

const owner = 'owner:fixture';
const personId = 'person_forget_fixture';
const claimId = 'person_claim_forget_fixture';
const relationshipId = 'relationship_forget_fixture';
const eventId = 'person_event_forget_fixture';
const candidateId = 'person_candidate_forget_fixture';
const requestId = 'person_forget_native_fixture_0123456789ab';
const ref = { personId, requestId };
const completedAt = 900;
const sharedEntity = 'person:shared-test-entity';
const source = { kind: 'message', threadId: 'fixture-thread', messageId: 'fixture-message' };
const materializedBy = {
  kind: 'anchored_correction',
  existingTruthRef: claimId,
  sourceMessageRef: source,
  authorizedAt: 100,
};
const skip = redisIsolationSkipReason(process.env.REDIS_URL);

async function fixture(t, details = false) {
  assertRedisIsolationOrThrow(process.env.REDIS_URL, 'F276 whole-person native purge');
  const redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: `native-person-forget-${randomUUID()}:` });
  await redis.ping();
  t.after(async () => {
    await cleanupClientKeyspace(redis);
    await redis.quit();
  });
  const person = {
    personId,
    ownerUserId: owner,
    displayName: 'Fixture private name',
    privateAliases: ['fixture'],
    workspaceEntityLink: { entityRef: sharedEntity, state: 'linked', checkedAt: 100 },
    status: 'active',
    materializedBy,
    createdAt: 100,
    sourceRefs: [source],
  };
  const claim = {
    claimId,
    personId,
    ownerUserId: owner,
    status: 'current',
    recordedAt: 100,
    payload: { kind: 'reported_fact', predicate: 'organization_unit', value: 'Private unit', assertedBy: 'owner' },
    sourceRefs: [source],
    materializedBy,
  };
  const relationship = {
    relationshipId,
    personId,
    ownerUserId: owner,
    status: 'current',
    createdAt: 100,
    sourceRefs: [source],
    materializedBy,
    transitions: [{ status: 'current', recordedAt: 100, sourceRefs: [source], materializedBy }],
  };
  const event = {
    eventId,
    relationshipId,
    ownerUserId: owner,
    eventKind: 'conversation',
    headline: 'Private event',
    status: 'active',
    recordedAt: 100,
    sourceRefs: [source],
    materializedBy,
  };
  const aggregate = { person, claims: [claim], relationships: [relationship], events: [event] };
  const records = new Map([
    [Keys.person(owner, personId), JSON.stringify(person)],
    [Keys.claim(owner, claimId), JSON.stringify(claim)],
    [Keys.relationship(owner, relationshipId), JSON.stringify(relationship)],
    [Keys.event(owner, eventId), JSON.stringify(event)],
    [Keys.workspaceEntityPerson(owner, sharedEntity), personId],
    [Keys.ownerActionGeneration(owner, personId), '4'],
  ]);
  const indexes = new Map([
    [Keys.personClaims(owner, personId), claimId],
    [Keys.personRelationships(owner, personId), relationshipId],
    [Keys.personEvents(owner, personId), eventId],
  ]);
  const artifactSet = Keys.personArtifacts(owner, personId);
  const surfaceKeys = [];
  if (details) {
    const opportunityId = `write_opp_${'8'.repeat(32)}`;
    const dedupeLineage = `write_lineage_${'9'.repeat(32)}`;
    const invocationId = 'seeded-delivery';
    const writeOpportunityLineage = {
      opportunityId,
      dedupeLineage,
      generation: 2,
      reflexId: 'asr-person-memory',
      reflexVersion: 1,
    };
    const candidate = {
      candidateId,
      ownerUserId: owner,
      state: 'approved',
      materializedPersonId: personId,
      writeOpportunityLineage,
    };
    records.set(Keys.candidate(owner, candidateId), JSON.stringify(candidate));
    records.set(Keys.candidateOwner(candidateId), owner);
    records.set(Keys.candidatePerson(owner, candidateId), personId);
    await redis.sadd(Keys.personCandidates(owner, personId), candidateId);
    await redis.zadd(Keys.settled(owner), 100, candidateId, 101, 'unrelated-candidate');
    const delivery = new RedisWriteOpportunityDeliveryStore(redis);
    await delivery.recordDelivered({
      v: 1,
      ...writeOpportunityLineage,
      ownerUserId: owner,
      threadId: source.threadId,
      consumerCatId: 'fixture-cat',
      invocationId,
      eligibleAt: 1,
      expiresAt: 10_000,
      rearmPredicate: 'next_eligible_owner_context_after_defer',
      destinationProposalContract: 'F276.CaptureCandidate.v1',
      sourceRefs: [
        {
          artifactId: 'fixture-meeting',
          sourceRevision: `sha256:${'1'.repeat(64)}`,
          attributionRevision: `sha256:${'2'.repeat(64)}`,
          segmentStart: 0,
          segmentEnd: 10,
        },
      ],
      presentedAt: 2,
      generationId: `sha256:${'3'.repeat(64)}`,
      evidenceRef: 'fixture-provider-evidence',
      continuityDispositionRef: 'fixture-disposition',
    });
    await redis.hset(Terminal.lineage(owner, dedupeLineage), 'fixture', 'private lineage');
    surfaceKeys.push(
      Delivery.delivered(owner, opportunityId),
      Delivery.lineage(owner, dedupeLineage),
      Delivery.invocation(owner, invocationId),
      Terminal.lineage(owner, dedupeLineage),
    );
    const receiptId = `deferred_person_${'6'.repeat(32)}`;
    const dedupeHash = '7'.repeat(64);
    const receiptRecord = {
      receiptId,
      ownerUserId: owner,
      requesterCatId: 'fixture-cat',
      dedupeHash,
      retention: 'owner_controlled_no_ttl',
      state: 'deferred',
      invocationId: 'fixture-deferred',
      originMessageRef: source,
      subject: 'Fixture',
      normalizedSubject: 'fixture',
      sourceCoordinates: [{ kind: 'message', sourceRef: source, resolvedDigest: '9'.repeat(64) }],
      sourceBundleDigest: '8'.repeat(64),
      createdAt: 100,
      updatedAt: 110,
      registryBinding: { kind: 'registered_person', ref: personId },
    };
    const deferredKey = Deferred.receipt(owner, receiptId);
    const ownerKey = Deferred.owner(receiptId);
    const dedupeKey = Deferred.dedupe(owner, dedupeHash);
    const bindingKey = Deferred.binding(owner, 'registered_person', personId);
    surfaceKeys.push(deferredKey, ownerKey, dedupeKey, bindingKey);
    await Promise.all([
      redis.mset(
        deferredKey,
        JSON.stringify(receiptRecord),
        ownerKey,
        owner,
        dedupeKey,
        deferredReceiptLineageMarker(receiptId),
      ),
      redis.sadd(bindingKey, receiptId),
      redis.set('message:fixture-message', 'original intact'),
      redis.set('entity-registry:person:shared-test-entity', 'Entity intact'),
    ]);
  }
  const artifacts = [...records.keys(), ...indexes.keys()];
  await redis.mset(...[...records].flat());
  await Promise.all([...indexes].map(([key, id]) => redis.zadd(key, 100, id)));
  await Promise.all([
    redis.sadd(artifactSet, ...artifacts.map((key) => redis.options.keyPrefix + key)),
    redis.sadd(Keys.alias(owner, 'fixture'), personId, 'person_unrelated'),
  ]);
  const expectedPersonRevision = personAggregateOwnerRevision(aggregate);
  const input = { kind: 'browser_person', ...ref, expectedPersonRevision, confirmed: true };
  function access(scope = input, timestamp = completedAt, overrides = {}) {
    const caller = {
      catId: scope.kind === 'browser_person' ? 'user' : 'fixture-cat',
      userId: owner,
      threadId: source.threadId,
      invocationId: 'fixture-request',
      async assertCurrent() {},
      ...overrides,
    };
    return createMemoryPeoplePersonForgetStore({
      redis,
      assertActivation() {},
      async authorize() {
        return { caller, input: scope, requestedAt: timestamp };
      },
    });
  }
  const receipt = (counts, id = requestId) => ({
    requestId: id,
    ownerUserId: owner,
    completedAt,
    purgedSurfaceCounts: counts ?? {},
    verdict: counts ? 'purged' : 'already_absent',
  });
  return { redis, input, aggregate, records, indexes, artifacts, surfaceKeys, access, receipt };
}

test(
  'whole-person Native consumes the exact canonical aggregate and purges owner actions, deferred and F296 data only',
  { skip },
  async (t) => {
    const f = await fixture(t, true);
    const store = f.access();
    assert.deepEqual(await store.admitPersonForget(f.input), { requestedAt: completedAt });
    assert.deepEqual(await store.reservePersonForget(ref), { status: 'fenced' });
    const snapshot = await store.readPersonForgetSnapshot(ref);
    assert.equal(snapshot.status, 'ready');
    assert.deepEqual(snapshot.aggregate, f.aggregate);
    assert.deepEqual(snapshot.surfaceCounts, {
      artifacts: f.artifacts.length + 2,
      aliases: 1,
      candidates: 1,
      deferredReceipts: 1,
    });
    const receipt = f.receipt(snapshot.surfaceCounts);
    assert.deepEqual(await store.finishPersonForget({ ...ref, snapshotId: snapshot.snapshotId, receipt }), {
      status: 'purged',
      receipt,
    });
    assert.equal(await f.redis.exists(...f.artifacts, ...f.surfaceKeys), 0);
    assert.deepEqual(await f.redis.smembers(Keys.alias(owner, 'fixture')), ['person_unrelated']);
    assert.deepEqual(await f.redis.zrange(Keys.settled(owner), 0, -1), ['unrelated-candidate']);
    assert.equal(await f.redis.get('message:fixture-message'), 'original intact');
    assert.equal(await f.redis.get('entity-registry:person:shared-test-entity'), 'Entity intact');
    const retry = f.access({ ...f.input, expectedPersonRevision: `sha256:${'0'.repeat(64)}` }, completedAt + 1);
    assert.deepEqual(await retry.reservePersonForget(ref), { status: 'replayed', receipt });
  },
);

test(
  'whole-person CAS refuses changed claim bytes and protects the generation and exact registered artifact closure',
  { skip },
  async (t) => {
    const f = await fixture(t);
    const store = f.access();
    assert.deepEqual(await store.reservePersonForget(ref), { status: 'fenced' });
    const snapshot = await store.readPersonForgetSnapshot(ref);
    assert.equal(snapshot.status, 'ready');
    const receipt = f.receipt(snapshot.surfaceCounts);
    const commit = { ...ref, snapshotId: snapshot.snapshotId, receipt };
    await assert.rejects(store.finishPersonForget({ ...commit, snapshotId: 'unrelated' }), /access_denied/);
    await f.redis.set(Keys.claim(owner, claimId), f.records.get(Keys.claim(owner, claimId)) + '\n');
    assert.deepEqual(await store.finishPersonForget(commit), { status: 'conflict' });
    await f.redis.set(Keys.claim(owner, claimId), f.records.get(Keys.claim(owner, claimId)));
    await f.redis.set(Keys.ownerActionGeneration(owner, personId), '5');
    assert.deepEqual(await store.finishPersonForget(commit), { status: 'conflict' });
    assert.equal(await f.redis.exists(...f.artifacts), f.artifacts.length);
    await store.releasePersonForget(ref);
    assert.equal(await f.redis.get(Keys.forgetFence(owner, personId)), null);
    await f.redis.sadd(Keys.personArtifacts(owner, personId), Keys.claim('another-owner', claimId));
    assert.deepEqual(await store.reservePersonForget(ref), { status: 'fenced' });
    assert.deepEqual(await store.readPersonForgetSnapshot(ref), { status: 'conflict' });
    await store.releasePersonForget(ref);
  },
);

test(
  'whole-person Native checks owner action collisions, browser revision and callback-only atomic absence',
  { skip },
  async (t) => {
    const f = await fixture(t);
    const stale = f.access({ ...f.input, expectedPersonRevision: `sha256:${'0'.repeat(64)}` });
    assert.deepEqual(await stale.reservePersonForget(ref), { status: 'fenced' });
    const snapshot = await stale.readPersonForgetSnapshot(ref);
    assert.equal(snapshot.status, 'ready');
    assert.deepEqual(
      await stale.finishPersonForget({
        ...ref,
        snapshotId: snapshot.snapshotId,
        receipt: f.receipt(snapshot.surfaceCounts),
      }),
      { status: 'conflict' },
    );
    await stale.releasePersonForget(ref);

    const actionReceipt = Keys.ownerActionReceipt(owner, requestId);
    await f.redis.set(
      actionReceipt,
      JSON.stringify({
        v: 1,
        ownerUserId: owner,
        requestId,
        requestDigest: `sha256:${'1'.repeat(64)}`,
        action: 'retire_claim',
        itemId: claimId,
        revision: `sha256:${'2'.repeat(64)}`,
        completedAt: 555,
      }),
    );
    assert.deepEqual(await f.access().reservePersonForget(ref), { status: 'idempotency_conflict' });
    await assert.rejects(f.access().reservePersonForget({ ...ref, personId: 'person_unrelated' }), /access_denied/);
    assert.equal(await f.redis.get(Keys.forgetFence(owner, personId)), null);

    const missing = { personId: 'person_unavailable', requestId: 'person_forget_native_missing_0123456789' };
    const browser = f.access({ ...f.input, ...missing });
    assert.deepEqual(await browser.reservePersonForget(missing), { status: 'absent' });
    const receipt = f.receipt(undefined, missing.requestId);
    await assert.rejects(browser.recordPersonForgetAbsence({ ...missing, receipt }), /access_denied/);
    const callback = f.access({ kind: 'callback_person', ...missing });
    assert.deepEqual(await callback.reservePersonForget(missing), { status: 'absent' });
    await f.redis.set(Keys.person(owner, missing.personId), 'concurrently appeared');
    assert.deepEqual(await callback.recordPersonForgetAbsence({ ...missing, receipt }), { status: 'conflict' });
    await f.redis.unlink(Keys.person(owner, missing.personId));
    assert.deepEqual(await callback.recordPersonForgetAbsence({ ...missing, receipt }), { status: 'purged', receipt });
    assert.deepEqual(await callback.reservePersonForget(missing), { status: 'replayed', receipt });
  },
);
