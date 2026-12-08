import { personMemorySuppressionTokenSchema } from '@cat-cafe/shared';
import type { Redis } from 'ioredis';
import {
  loadDeferredReceiptForgetClosure,
  planDeferredReceiptForgetClosure,
} from '../../../../memory/people/person-memory-deferred-forget.js';
import {
  type PersonMemoryCandidateSnapshot,
  planPersonMemoryDispositionPurge,
} from '../../../../memory/people/person-memory-disposition-forget.js';
import type { HardForgetKeys } from '../../../../memory/people/person-memory-forget-keys.js';
import { normalizePrivateAlias, PersonMemoryKeys } from '../../../../memory/people/person-memory-keys.js';
import { planPersonOwnerActionInvalidation } from '../../../../memory/people/person-memory-owner-action-invalidation.js';
import {
  parseClaim,
  parseEvent,
  parsePerson,
  parseRelationship,
  parseStoredCandidate,
} from '../../../../memory/people/person-memory-records.js';
import {
  type CanonicalRedisValueType,
  PersonMemoryRedisPlan,
} from '../../../../memory/people/person-memory-redis-plan.js';

const ARTIFACT_FAMILIES: Readonly<Record<CanonicalRedisValueType, readonly string[]>> = {
  string: [
    'candidate',
    'candidate-person',
    'decision',
    'undo',
    'person',
    'workspace-entity-person',
    'claim',
    'current-claim',
    'relationship',
    'primary-relationship',
    'event',
    'correction',
    'amendment',
    'owner-action-receipt',
    'owner-action-generation',
    'event-successor',
    'redaction',
    'suppression',
    'disposition-lineage',
    'disposition-lineage-handle',
    'disposition-receipt',
    'deferred-dedupe',
  ],
  set: ['person-candidates', 'target-candidates', 'person-artifacts', 'candidate-decisions'],
  zset: ['person-claims', 'person-relationships', 'person-events', 'relationship-events'],
  hash: [],
  list: [],
  stream: [],
};

const OWNED_ARTIFACT_TYPES = Object.entries(ARTIFACT_FAMILIES).flatMap(([type, families]) =>
  families.map((family) => [family, type as CanonicalRedisValueType] as const),
);

async function canonicalRows<T>(
  redis: Redis,
  plan: PersonMemoryRedisPlan,
  index: string,
  rowKey: (id: string) => string,
  parse: (raw: string | null) => T | null,
  belongs: (row: T, id: string) => boolean,
) {
  const ids = await redis.zrange(index, 0, -1);
  const keys = ids.map(rowKey);
  const raws = keys.length ? await redis.mget(...keys) : [];
  plan.expectZRange(index, ids);
  return ids.map((id, offset) => {
    const raw = raws[offset];
    const row = parse(raw);
    if (!raw || !row || !belongs(row, id)) throw new Error('F276 person forget canonical rows are unavailable');
    plan.expect(keys[offset], raw);
    return row;
  });
}

async function readAggregate(
  redis: Redis,
  plan: PersonMemoryRedisPlan,
  owner: string,
  personId: string,
  personKey: string,
) {
  const raw = await redis.get(personKey);
  plan.expect(personKey, raw ?? '');
  const person = parsePerson(raw);
  if (!person) return null;
  if (person.ownerUserId !== owner || person.personId !== personId)
    throw new Error('F276 person forget identity is outside the granted scope');
  const [claims, relationships] = await Promise.all([
    canonicalRows(
      redis,
      plan,
      PersonMemoryKeys.personClaims(owner, personId),
      (id) => PersonMemoryKeys.claim(owner, id),
      parseClaim,
      (claim, id) => claim.claimId === id && claim.ownerUserId === owner && claim.personId === personId,
    ),
    canonicalRows(
      redis,
      plan,
      PersonMemoryKeys.personRelationships(owner, personId),
      (id) => PersonMemoryKeys.relationship(owner, id),
      parseRelationship,
      (relationship, id) =>
        relationship.relationshipId === id && relationship.ownerUserId === owner && relationship.personId === personId,
    ),
  ]);
  const relationshipIds = new Set(relationships.map(({ relationshipId }) => relationshipId));
  const events = await canonicalRows(
    redis,
    plan,
    PersonMemoryKeys.personEvents(owner, personId),
    (id) => PersonMemoryKeys.event(owner, id),
    parseEvent,
    (event, id) => event.eventId === id && event.ownerUserId === owner && relationshipIds.has(event.relationshipId),
  );
  return { person, claims, relationships, events };
}

async function planArtifacts(
  redis: Redis,
  plan: PersonMemoryRedisPlan,
  owner: string,
  personId: string,
  artifacts: string[],
  reverseKey: string | undefined,
) {
  const prefix = redis.options.keyPrefix ?? '';
  const namespace = encodeURIComponent(owner);
  const ownPersonKeys = new Set([
    PersonMemoryKeys.person(owner, personId),
    PersonMemoryKeys.personArtifacts(owner, personId),
    PersonMemoryKeys.personCandidates(owner, personId),
    PersonMemoryKeys.targetCandidates(owner, personId),
    PersonMemoryKeys.personClaims(owner, personId),
    PersonMemoryKeys.personRelationships(owner, personId),
    PersonMemoryKeys.personEvents(owner, personId),
    PersonMemoryKeys.ownerActionGeneration(owner, personId),
  ]);
  const personKeyFamilies = new Set([
    'person',
    'person-artifacts',
    'person-candidates',
    'target-candidates',
    'person-claims',
    'person-relationships',
    'person-events',
    'owner-action-generation',
  ]);
  for (const artifact of artifacts) {
    const key = prefix && artifact.startsWith(prefix) ? artifact.slice(prefix.length) : artifact;
    if (key === reverseKey) continue;
    const locatorPrefix = 'person-memory:candidate-owner:';
    if (key.startsWith(locatorPrefix)) {
      const currentOwner = await redis.get(key);
      if (currentOwner !== null && currentOwner !== owner)
        throw new Error('F276 candidate owner is outside forget closure');
      plan.expect(key, currentOwner ?? '');
      plan.del(key, 'string');
      continue;
    }
    const [, family] = key.split(':', 3);
    const match = OWNED_ARTIFACT_TYPES.find(([candidateFamily]) => candidateFamily === family);
    if (
      !match ||
      !key.startsWith('person-memory:' + family + ':' + namespace + ':') ||
      (personKeyFamilies.has(family) && !ownPersonKeys.has(key)) ||
      family === 'workspace-entity-person'
    )
      throw new Error('F276 person forget artifact is outside the granted scope');
    plan.del(key, match[1]);
  }
}

async function planCandidates(redis: Redis, plan: PersonMemoryRedisPlan, owner: string, personId: string) {
  const materialized = PersonMemoryKeys.personCandidates(owner, personId);
  const targets = PersonMemoryKeys.targetCandidates(owner, personId);
  const [personIds, targetIds] = await Promise.all([redis.smembers(materialized), redis.smembers(targets)]);
  plan.expectSetMembers(materialized, personIds);
  plan.expectSetMembers(targets, targetIds);
  plan.del(materialized, 'set');
  plan.del(targets, 'set');
  const candidates = new Map<string, PersonMemoryCandidateSnapshot>();
  for (const candidateId of new Set([...personIds, ...targetIds])) {
    const candidateKey = PersonMemoryKeys.candidate(owner, candidateId);
    const ownerKey = PersonMemoryKeys.candidateOwner(candidateId);
    const personKey = PersonMemoryKeys.candidatePerson(owner, candidateId);
    const suppressionKey = PersonMemoryKeys.suppression(owner, candidateId);
    const [raw, locator, person, suppression] = await Promise.all([
      redis.get(candidateKey),
      redis.get(ownerKey),
      redis.get(personKey),
      redis.get(suppressionKey),
    ]);
    const candidate = parseStoredCandidate(raw);
    if (
      !raw ||
      !candidate ||
      candidate.ownerUserId !== owner ||
      candidate.candidateId !== candidateId ||
      (locator !== null && locator !== owner) ||
      (person !== null && person !== personId) ||
      (candidate.materializedPersonId && candidate.materializedPersonId !== personId) ||
      (candidate.targetPersonId && candidate.targetPersonId !== personId)
    )
      throw new Error('F276 person forget candidate closure is malformed');
    candidates.set(candidateId, { candidate, raw });
    plan.expect(candidateKey, raw);
    plan.expect(ownerKey, locator ?? '');
    plan.expect(personKey, person ?? '');
    plan.expect(suppressionKey, suppression ?? '');
    plan.zrem(PersonMemoryKeys.pending(owner), candidateId);
    plan.zrem(PersonMemoryKeys.settled(owner), candidateId);
    plan.del(candidateKey, 'string');
    plan.del(ownerKey, 'string');
    plan.del(personKey, 'string');
    plan.del(suppressionKey, 'string');
    if (!suppression) continue;
    const token = personMemorySuppressionTokenSchema.parse(JSON.parse(suppression));
    if (token.ownerUserId !== owner || token.candidateId !== candidateId)
      throw new Error('F276 person forget suppression closure is malformed');
    for (const subject of token.subjectRefs)
      plan.srem(PersonMemoryKeys.suppressionSubject(owner, subject), candidateId);
  }
  return candidates;
}

/** Build the fixed storage plan from the exact registered scope, never from caller-provided Redis keys. */
export async function preparePersonForgetSnapshot(args: {
  redis: Redis;
  owner: string;
  personId: string;
  requestId: string;
  keys: HardForgetKeys;
  browser: boolean;
}) {
  const { redis, owner, personId, requestId, keys, browser } = args;
  const plan = new PersonMemoryRedisPlan([keys.fenceKey, keys.receiptKey]);
  const aggregate = await readAggregate(redis, plan, owner, personId, keys.personKey);
  const person = aggregate?.person ?? null;
  if (browser && !person) return null;
  if (browser) plan.expect(PersonMemoryKeys.ownerActionReceipt(owner, requestId), '');
  const generationKey = PersonMemoryKeys.ownerActionGeneration(owner, personId);
  plan.expect(generationKey, (await redis.get(generationKey)) ?? '');

  const artifacts = await redis.smembers(keys.artifactSet);
  plan.expectSetMembers(keys.artifactSet, artifacts);
  const candidates = await planCandidates(redis, plan, owner, personId);
  const deferred = await loadDeferredReceiptForgetClosure(redis, owner, personId, person, candidates);
  const linked = person?.workspaceEntityLink;
  const reverseKey = linked ? PersonMemoryKeys.workspaceEntityPerson(owner, linked.entityRef) : undefined;
  if (reverseKey && (await redis.get(reverseKey)) === personId) {
    plan.expect(reverseKey, personId);
    plan.del(reverseKey, 'string');
  }
  await planPersonMemoryDispositionPurge({
    redis,
    plan,
    ownerUserId: owner,
    personId,
    artifactKeys: artifacts,
    candidates,
  });
  await planArtifacts(redis, plan, owner, personId, artifacts, reverseKey);
  plan.del(keys.personKey, 'string');
  plan.del(keys.artifactSet, 'set');
  for (const alias of person?.privateAliases ?? []) {
    plan.srem(PersonMemoryKeys.alias(owner, normalizePrivateAlias(alias)), personId);
  }
  planDeferredReceiptForgetClosure(plan, owner, deferred);
  await planPersonOwnerActionInvalidation({ redis, plan, ownerUserId: owner, personId, mode: { kind: 'purge' } });
  return {
    aggregate,
    plan,
    surfaceCounts: {
      artifacts: new Set([...artifacts, keys.personKey, keys.artifactSet]).size,
      aliases: person?.privateAliases.length ?? 0,
      candidates: candidates.size,
      deferredReceipts: deferred.snapshots.size,
    },
  };
}
