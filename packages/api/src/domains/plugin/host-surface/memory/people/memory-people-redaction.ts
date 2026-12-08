import { isDeepStrictEqual } from 'node:util';
import {
  type MemoryPeopleRedactionStore,
  peopleRedactionCommitSchema,
  peopleRedactionKeySchema,
  peopleRedactionScopeSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { Redis } from 'ioredis';
import { PersonMemoryKeys } from '../../../../memory/people/person-memory-keys.js';
import { REDACT_ITEM_LUA } from '../../../../memory/people/person-memory-lifecycle-lua.js';
import {
  personClaimOwnerRevision,
  personInteractionOwnerRevision,
} from '../../../../memory/people/person-memory-owner-revision.js';
import { parseClaim, parseEvent, parseRelationship } from '../../../../memory/people/person-memory-records.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';

export function createMemoryPeopleRedactionStore(options: {
  pluginInstanceId: string;
  ownerUserId: string;
  redis: Pick<Redis, 'get' | 'eval'>;
  assertActivation(): void;
}): MemoryPeopleRedactionStore {
  const { redis } = options;

  async function authorize() {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const grant = caller?.memoryPeopleRedaction;
    if (
      !caller ||
      !grant ||
      (grant.scope.operation === 'people.owner.action'
        ? caller.catId !== 'user' || caller.userId !== options.ownerUserId || !caller.memoryPrivateOwnerAccess
        : caller.catId === 'user')
    ) {
      throw new Error('memory_people_redaction_access_denied');
    }
    const assertCurrent = async () => {
      await caller.assertCurrent();
      options.assertActivation();
    };
    await assertCurrent();
    return { caller, owner: caller.userId, grant, assertCurrent };
  }

  async function ownedClaim(owner: string, personId: string, id: string) {
    const raw = await redis.get(PersonMemoryKeys.claim(owner, id));
    const claim = parseClaim(raw);
    return raw && claim?.ownerUserId === owner && claim.personId === personId && claim.claimId === id ? raw : null;
  }

  async function ownedEvent(owner: string, personId: string, id: string) {
    const eventRaw = await redis.get(PersonMemoryKeys.event(owner, id));
    const event = parseEvent(eventRaw);
    if (!eventRaw || event?.ownerUserId !== owner || event.eventId !== id) return null;
    const relationshipRaw = await redis.get(PersonMemoryKeys.relationship(owner, event.relationshipId));
    const relationship = parseRelationship(relationshipRaw);
    if (
      !relationshipRaw ||
      relationship?.ownerUserId !== owner ||
      relationship.personId !== personId ||
      relationship.relationshipId !== event.relationshipId
    )
      return null;
    return { eventRaw, relationshipRaw, relationshipId: relationship.relationshipId };
  }

  return {
    async admitOwnerRedaction(input) {
      const scope = peopleRedactionScopeSchema.parse(input);
      const { grant } = await authorize();
      return isDeepStrictEqual(scope, grant.scope) ? { at: grant.at } : null;
    },

    async readOwnerRedactionValue(input) {
      const key = peopleRedactionKeySchema.parse(input);
      const {
        owner,
        grant: { scope },
        assertCurrent,
      } = await authorize();
      const { item, personId, requestId } = scope.input;
      if (
        key.family === 'redaction'
          ? key.id !== requestId
          : key.family === 'relationship'
            ? item.kind !== 'event'
            : key.family !== item.kind || key.id !== item.id
      )
        return null;

      let value: string | null = null;
      if (item.kind === 'claim') {
        value = await ownedClaim(owner, personId, item.id);
      } else {
        const current = await ownedEvent(owner, personId, item.id);
        if (current)
          value =
            key.family === 'relationship'
              ? current.relationshipId === key.id
                ? current.relationshipRaw
                : null
              : current.eventRaw;
      }
      if (value && key.family === 'redaction') value = await redis.get(PersonMemoryKeys.redaction(owner, requestId));
      await assertCurrent();
      return value;
    },

    async commitOwnerRedaction(input) {
      const { scope, target } = peopleRedactionCommitSchema.parse(input);
      const { caller, owner, grant, assertCurrent } = await authorize();
      if (!isDeepStrictEqual(scope, grant.scope) || target.kind !== scope.input.item.kind) return 'NOT_AVAILABLE';
      const { item, personId, requestId } = scope.input;
      const revision = scope.operation === 'people.owner.action' ? scope.input.expectedRevision : undefined;

      let targetKey: string;
      let currentKey: string;
      let relationshipKey: string;
      let relationshipRaw: string;
      if (target.kind === 'claim') {
        const claim = parseClaim(target.expectedRaw);
        if (!claim || claim.ownerUserId !== owner || claim.personId !== personId || claim.claimId !== item.id)
          return 'NOT_AVAILABLE';
        if (revision && personClaimOwnerRevision(claim) !== revision) return 'CONFLICT';
        const { typedProvenance: _typedProvenance, ...base } = claim;
        const predicate =
          claim.payload.kind === 'reported_fact' ? claim.payload.predicate : 'assessment:' + claim.claimId;
        if (
          target.predicate !== predicate ||
          !isDeepStrictEqual(target.redacted, {
            ...base,
            payload: { kind: 'redacted' },
            status: 'redacted',
            validTo: grant.at,
            sourceRefs: [],
          })
        )
          return 'CONFLICT';

        targetKey = PersonMemoryKeys.claim(owner, item.id);
        currentKey = PersonMemoryKeys.currentClaim(owner, personId, predicate);
        relationshipKey = targetKey;
        relationshipRaw = '';
      } else {
        const event = parseEvent(target.expectedRaw);
        const relationship = parseRelationship(target.expectedRelationshipRaw);
        if (
          !event ||
          event.ownerUserId !== owner ||
          event.eventId !== item.id ||
          relationship?.ownerUserId !== owner ||
          relationship.personId !== personId ||
          relationship.relationshipId !== event.relationshipId
        )
          return 'NOT_AVAILABLE';
        if (revision && personInteractionOwnerRevision(event) !== revision) return 'CONFLICT';
        if (
          !isDeepStrictEqual(target.redacted, {
            eventId: event.eventId,
            relationshipId: event.relationshipId,
            ownerUserId: owner,
            recordedAt: event.recordedAt,
            eventKind: event.eventKind,
            headline: '[redacted]',
            sourceRefs: [],
            materializedBy: event.materializedBy,
            ...(event.amendsEventId ? { amendsEventId: event.amendsEventId } : {}),
            status: 'redacted',
          })
        )
          return 'CONFLICT';

        targetKey = PersonMemoryKeys.event(owner, item.id);
        currentKey = targetKey;
        relationshipKey = PersonMemoryKeys.relationship(owner, event.relationshipId);
        relationshipRaw = target.expectedRelationshipRaw;
      }

      await assertCurrent();
      caller.assertWriteCurrent?.();
      const raw = await redis.eval(
        REDACT_ITEM_LUA,
        6,
        targetKey,
        PersonMemoryKeys.redaction(owner, requestId),
        PersonMemoryKeys.personArtifacts(owner, personId),
        PersonMemoryKeys.forgetFence(owner, personId),
        currentKey,
        relationshipKey,
        JSON.stringify(target.redacted),
        JSON.stringify(item),
        target.kind === 'claim' ? 'clear_current' : 'keep_current',
        item.id,
        target.expectedRaw,
        relationshipRaw,
      );
      await assertCurrent();
      return String(raw);
    },
  };
}
