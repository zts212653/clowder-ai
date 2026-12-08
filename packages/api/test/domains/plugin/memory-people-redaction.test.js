import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PersonMemoryKeys } from '../../../dist/domains/memory/people/person-memory-keys.js';
import { REDACT_ITEM_LUA } from '../../../dist/domains/memory/people/person-memory-lifecycle-lua.js';
import { personClaimOwnerRevision } from '../../../dist/domains/memory/people/person-memory-owner-revision.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createMemoryPeopleRedactionStore } from '../../../dist/domains/plugin/host-surface/memory/people/memory-people-redaction.js';

const ownerUserId = 'configured-owner';
const callbackOwner = 'callback:owner';
const pluginInstanceId = 'redaction-fixture';
const personId = 'person_fixture';
const claimId = 'person_claim_fixture';
const eventId = 'person_event_fixture';
const relationshipId = 'relationship_fixture';
const at = 200;
const originalSource = { kind: 'message', threadId: 'thread', messageId: 'source' };
const materializedBy = {
  kind: 'anchored_correction',
  existingTruthRef: claimId,
  sourceMessageRef: originalSource,
  authorizedAt: 100,
};
const claim = {
  claimId,
  personId,
  ownerUserId,
  payload: {
    kind: 'reported_fact',
    predicate: 'organization_unit',
    value: 'private fact',
    assertedBy: 'owner',
  },
  status: 'current',
  recordedAt: 100,
  materializedBy,
  sourceRefs: [originalSource],
};
const event = {
  eventId,
  relationshipId,
  ownerUserId: callbackOwner,
  eventKind: 'meeting',
  headline: 'private topic',
  importanceOrTopic: 'private details',
  recordedAt: 100,
  materializedBy,
  sourceRefs: [originalSource],
  status: 'active',
};
const relationship = {
  relationshipId,
  personId,
  ownerUserId: callbackOwner,
  status: 'current',
  createdAt: 100,
  materializedBy,
  sourceRefs: [originalSource],
  transitions: [
    {
      status: 'current',
      recordedAt: 100,
      materializedBy,
      sourceRefs: [originalSource],
    },
  ],
};
const claimItem = { kind: 'claim', id: claimId };
const eventItem = { kind: 'event', id: eventId };
const ownerScope = {
  operation: 'people.owner.action',
  input: {
    action: 'redact_item',
    personId,
    item: claimItem,
    requestId: 'browser_redaction_fixture_123456789',
    expectedRevision: personClaimOwnerRevision(claim),
    confirmed: true,
  },
};
const callbackScope = {
  operation: 'people.redact',
  input: { personId, item: eventItem, requestId: 'callback_redaction_fixture' },
};

function fixture() {
  const values = new Map([
    [PersonMemoryKeys.claim(ownerUserId, claimId), JSON.stringify(claim, null, 2)],
    [PersonMemoryKeys.event(callbackOwner, eventId), JSON.stringify(event, null, 2)],
    [PersonMemoryKeys.relationship(callbackOwner, relationshipId), JSON.stringify(relationship, null, 2)],
  ]);
  const reads = [];
  const commits = [];
  let active = true;
  let revokeAfterRead = false;
  const port = createMemoryPeopleRedactionStore({
    pluginInstanceId,
    ownerUserId,
    assertActivation() {
      if (!active) throw new Error('activation revoked');
    },
    redis: {
      async get(key) {
        reads.push(key);
        if (revokeAfterRead) active = false;
        return values.get(key) ?? null;
      },
      async eval(script, count, ...args) {
        commits.push([script, count, ...args]);
        return 'APPLIED:' + args[count + 1];
      },
    },
  });

  return {
    port,
    reads,
    commits,
    values,
    revokeAfterRead() {
      revokeAfterRead = true;
    },
    call(scope, run, override = {}) {
      const browser = scope.operation === 'people.owner.action';
      return withPluginCallContext(
        pluginInstanceId,
        {
          catId: browser ? 'user' : 'codex',
          userId: browser ? ownerUserId : callbackOwner,
          threadId: 'thread',
          invocationId: browser ? 'browser-request' : 'callback',
          memoryPrivateOwnerAccess: browser,
          memoryPeopleRedaction: { scope, at },
          assertCurrent: async () => {},
          ...override,
        },
        () => run(port),
      );
    },
  };
}

test('redaction requires the exact granted browser action or authenticated callback scope', async () => {
  const f = fixture();
  await assert.rejects(f.port.admitOwnerRedaction(ownerScope), /memory_people_redaction_access_denied/);
  await assert.rejects(
    f.call(ownerScope, (port) => port.admitOwnerRedaction(ownerScope), {
      memoryPrivateOwnerAccess: false,
    }),
    /memory_people_redaction_access_denied/,
  );
  await assert.rejects(
    f.call(ownerScope, (port) => port.admitOwnerRedaction(ownerScope), {
      userId: callbackOwner,
    }),
    /memory_people_redaction_access_denied/,
  );
  await assert.rejects(
    f.call(callbackScope, (port) => port.admitOwnerRedaction(callbackScope), {
      catId: 'user',
    }),
    /memory_people_redaction_access_denied/,
  );
  assert.equal(
    await f.call(ownerScope, (port) =>
      port.admitOwnerRedaction({
        ...ownerScope,
        input: { ...ownerScope.input, requestId: 'different_redaction_fixture_123456' },
      }),
    ),
    null,
  );
  assert.deepEqual(await f.call(callbackScope, (port) => port.admitOwnerRedaction(callbackScope)), { at });
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.commits, []);
});

test('claim redaction uses the browser revision, derived pointer and atomic legacy receipt', async () => {
  const f = fixture();
  const redacted = {
    ...claim,
    payload: { kind: 'redacted' },
    status: 'redacted',
    validTo: at,
    sourceRefs: [],
  };
  const itemKey = PersonMemoryKeys.claim(ownerUserId, claimId);
  const expectedRaw = f.values.get(itemKey);
  const request = {
    scope: ownerScope,
    target: { kind: 'claim', expectedRaw, predicate: 'organization_unit', redacted },
  };
  await f.call(ownerScope, async (port) => {
    assert.equal(await port.readOwnerRedactionValue({ family: 'claim', id: 'person_claim_other' }), null);
    assert.equal(await port.readOwnerRedactionValue({ family: 'claim', id: claimId }), expectedRaw);
    assert.equal(
      await port.commitOwnerRedaction({
        ...request,
        target: { ...request.target, predicate: 'different_pointer' },
      }),
      'CONFLICT',
    );
    assert.equal(
      await port.commitOwnerRedaction({
        ...request,
        target: { ...request.target, redacted: { ...redacted, validTo: at + 1 } },
      }),
      'CONFLICT',
    );
    assert.equal(await port.commitOwnerRedaction(request), 'APPLIED:' + JSON.stringify(claimItem));
  });
  assert.equal(f.commits.length, 1);
  const [script, count, ...args] = f.commits[0];
  assert.equal(script, REDACT_ITEM_LUA);
  assert.equal(count, 6);
  assert.deepEqual(args.slice(0, count), [
    itemKey,
    PersonMemoryKeys.redaction(ownerUserId, ownerScope.input.requestId),
    PersonMemoryKeys.personArtifacts(ownerUserId, personId),
    PersonMemoryKeys.forgetFence(ownerUserId, personId),
    PersonMemoryKeys.currentClaim(ownerUserId, personId, 'organization_unit'),
    itemKey,
  ]);
  assert.deepEqual(JSON.parse(args[count]), redacted);
  assert.deepEqual(args.slice(count + 1), [JSON.stringify(claimItem), 'clear_current', claimId, expectedRaw, '']);
});

test('event redaction only exposes the exact related record and uses both raw CAS witnesses', async () => {
  const f = fixture();
  const eventKey = PersonMemoryKeys.event(callbackOwner, eventId);
  const relationshipKey = PersonMemoryKeys.relationship(callbackOwner, relationshipId);
  const expectedRaw = f.values.get(eventKey);
  const expectedRelationshipRaw = f.values.get(relationshipKey);
  const redacted = {
    eventId,
    relationshipId,
    ownerUserId: callbackOwner,
    eventKind: event.eventKind,
    recordedAt: event.recordedAt,
    headline: '[redacted]',
    sourceRefs: [],
    materializedBy,
    status: 'redacted',
  };
  const request = {
    scope: callbackScope,
    target: { kind: 'event', expectedRaw, expectedRelationshipRaw, redacted },
  };
  await f.call(callbackScope, async (port) => {
    assert.equal(await port.readOwnerRedactionValue({ family: 'relationship', id: 'relationship_other' }), null);
    assert.equal(
      await port.readOwnerRedactionValue({ family: 'relationship', id: relationshipId }),
      expectedRelationshipRaw,
    );
    assert.equal(await port.readOwnerRedactionValue({ family: 'event', id: eventId }), expectedRaw);
    assert.equal(
      await port.commitOwnerRedaction({
        ...request,
        target: {
          ...request.target,
          expectedRelationshipRaw: JSON.stringify({ ...relationship, personId: 'person_other' }),
        },
      }),
      'NOT_AVAILABLE',
    );
    assert.equal(
      await port.commitOwnerRedaction({
        ...request,
        target: { ...request.target, redacted: { ...redacted, importanceOrTopic: event.importanceOrTopic } },
      }),
      'CONFLICT',
    );
    assert.equal(await port.commitOwnerRedaction(request), 'APPLIED:' + JSON.stringify(eventItem));
  });
  assert.equal(f.reads.includes(PersonMemoryKeys.relationship(callbackOwner, 'relationship_other')), false);
  assert.equal(f.commits.length, 1);
  const [script, count, ...args] = f.commits[0];
  assert.equal(script, REDACT_ITEM_LUA);
  assert.deepEqual(args.slice(0, count), [
    eventKey,
    PersonMemoryKeys.redaction(callbackOwner, callbackScope.input.requestId),
    PersonMemoryKeys.personArtifacts(callbackOwner, personId),
    PersonMemoryKeys.forgetFence(callbackOwner, personId),
    eventKey,
    relationshipKey,
  ]);
  assert.deepEqual(JSON.parse(args[count]), redacted);
  assert.deepEqual(args.slice(count + 1), [
    JSON.stringify(eventItem),
    'keep_current',
    eventId,
    expectedRaw,
    expectedRelationshipRaw,
  ]);
});

test('redaction rechecks activation after reads and honors the request write fence', async () => {
  const readRevoked = fixture();
  readRevoked.revokeAfterRead();
  await assert.rejects(
    readRevoked.call(ownerScope, (port) => port.readOwnerRedactionValue({ family: 'claim', id: claimId })),
    /activation revoked/,
  );

  const denied = fixture();
  await assert.rejects(
    denied.call(
      ownerScope,
      (port) =>
        port.commitOwnerRedaction({
          scope: ownerScope,
          target: {
            kind: 'claim',
            predicate: claim.payload.predicate,
            expectedRaw: denied.values.get(PersonMemoryKeys.claim(ownerUserId, claimId)),
            redacted: { ...claim, payload: { kind: 'redacted' }, status: 'redacted', validTo: at, sourceRefs: [] },
          },
        }),
      {
        assertWriteCurrent() {
          throw new Error('request ended');
        },
      },
    ),
    /request ended/,
  );
  assert.deepEqual(denied.commits, []);
});
