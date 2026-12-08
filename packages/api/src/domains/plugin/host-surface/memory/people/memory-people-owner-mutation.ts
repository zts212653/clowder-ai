import { isDeepStrictEqual } from 'node:util';
import {
  interactionEventIdSchema,
  type MemoryPeopleOwnerMutationStore,
  type PeopleOwnerMutationScope,
  peopleOwnerMutationCommitSchema,
  peopleOwnerMutationKeySchema,
  peopleOwnerMutationScopeSchema,
  personIdSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { Redis } from 'ioredis';
import { PersonMemoryKeys } from '../../../../memory/people/person-memory-keys.js';
import {
  AMEND_EVENT_LUA,
  CORRECT_CLAIM_LUA,
  RETIRE_CLAIM_LUA,
} from '../../../../memory/people/person-memory-lifecycle-lua.js';
import {
  amendmentEventId,
  correctionClaimId,
  parseClaim,
  parseEvent,
  parseRelationship,
  retirementClaimId,
} from '../../../../memory/people/person-memory-records.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';

const receiptAndTypes = `
local function allowed_type(index, expected)
  local actual = redis.call('TYPE', KEYS[index]).ok
  return actual == 'none' or actual == expected
end

local function receipt(owner, id, id_field, previous, previous_field, scope, scope_field)
  if not allowed_type(5, 'string') then return 'CONFLICT' end
  local prior = redis.call('GET', KEYS[5])
  if not prior then return nil end
  local decoded, record = pcall(cjson.decode, prior)
  if not decoded or type(record) ~= 'table' or record.ownerUserId ~= owner
    or record[id_field] ~= id or record[previous_field] ~= previous
    or record[scope_field] ~= scope then return 'CONFLICT' end
  return 'REPLAYED:' .. prior
end
`;

const claimAdmission =
  receiptAndTypes +
  `
local prior = receipt(ARGV[7], ARGV[4], 'claimId', ARGV[1], 'supersedesClaimId', ARGV[8], 'personId')
if prior then return prior end
if redis.call('EXISTS', KEYS[7]) == 1 then return 'NOT_AVAILABLE' end
if not allowed_type(1, 'string') or not allowed_type(2, 'string') or not allowed_type(3, 'string')
  or not allowed_type(4, 'zset') or not allowed_type(6, 'set') then return 'CONFLICT' end
if ARGV[9] ~= '1' then return 'NOT_AVAILABLE' end
local current_record = redis.call('GET', KEYS[2])
if not current_record then return 'NOT_AVAILABLE' end
if current_record ~= ARGV[6] then return 'CONFLICT' end
if redis.call('EXISTS', KEYS[3]) == 1 then return 'CONFLICT' end
`;

const eventAdmission =
  receiptAndTypes +
  `
local prior = receipt(ARGV[7], ARGV[6], 'eventId', ARGV[8], 'amendsEventId', ARGV[9], 'relationshipId')
if prior then return prior end
if redis.call('EXISTS', KEYS[7]) == 1 then return 'NOT_AVAILABLE' end
if not allowed_type(1, 'string') or not allowed_type(2, 'string') or not allowed_type(3, 'zset')
  or not allowed_type(4, 'zset') or not allowed_type(6, 'set') or not allowed_type(8, 'string')
  or not allowed_type(9, 'string') then return 'CONFLICT' end
`;

const correctClaim = claimAdmission + CORRECT_CLAIM_LUA;
const retireClaim = claimAdmission + RETIRE_CLAIM_LUA;
const amendEvent = eventAdmission + AMEND_EVENT_LUA;

function matchesScope(grant: PeopleOwnerMutationScope, scope: PeopleOwnerMutationScope) {
  if (
    grant.operation !== scope.operation ||
    grant.personId !== scope.personId ||
    grant.requestId !== scope.requestId ||
    grant.sourceMessageId !== scope.sourceMessageId
  )
    return false;
  return grant.operation === 'people.event.amend'
    ? 'expectedEventId' in scope && scope.expectedEventId === grant.expectedEventId
    : 'expectedCurrentClaimId' in scope && scope.expectedCurrentClaimId === grant.expectedCurrentClaimId;
}

/** Restrict the existing atomic journal scripts to the authenticated callback's exact business coordinates. */
export function createMemoryPeopleOwnerMutationPort(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  redis: Pick<Redis, 'get' | 'zrange' | 'zscore' | 'eval'>;
}): MemoryPeopleOwnerMutationStore {
  const { redis } = options;

  async function authorize() {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const grant = caller?.memoryPeopleOwnerMutation;
    const origin = caller?.originTriggerMessageId ?? caller?.a2aTriggerMessageId;
    if (
      !caller ||
      caller.catId === 'user' ||
      !grant ||
      !origin ||
      grant.sourceMessageRef.kind !== 'message' ||
      grant.sourceMessageRef.threadId !== caller.threadId ||
      grant.sourceMessageRef.messageId !== origin ||
      (grant.scope.sourceMessageId && grant.scope.sourceMessageId !== origin)
    )
      throw new Error('memory_people_owner_mutation_access_denied');
    const assertCurrent = async () => {
      await caller.assertCurrent();
      options.assertActivation();
    };
    await assertCurrent();
    return { caller, owner: caller.userId, grant, assertCurrent };
  }

  async function eventRecord(owner: string, personId: string, eventId: string) {
    const raw = await redis.get(PersonMemoryKeys.event(owner, eventId));
    const event = parseEvent(raw);
    if (!raw || !event || event.ownerUserId !== owner || event.eventId !== eventId) return null;
    const relationshipRaw = await redis.get(PersonMemoryKeys.relationship(owner, event.relationshipId));
    const relationship = parseRelationship(relationshipRaw);
    if (
      !relationshipRaw ||
      !relationship ||
      relationship.ownerUserId !== owner ||
      relationship.personId !== personId ||
      relationship.relationshipId !== event.relationshipId
    )
      return null;
    return { raw, relationshipRaw, event };
  }

  return {
    async admitOwnerMutation(input) {
      const scope = peopleOwnerMutationScopeSchema.parse(input);
      const { grant } = await authorize();
      return matchesScope(grant.scope, scope) ? { sourceMessageRef: grant.sourceMessageRef, at: grant.at } : null;
    },
    async readOwnerMutationValue(input) {
      const key = peopleOwnerMutationKeySchema.parse(input);
      const {
        owner,
        grant: { scope },
        assertCurrent,
      } = await authorize();
      let value: string | null = null;
      if (scope.operation !== 'people.event.amend') {
        if (key.family !== 'claim' || key.id !== scope.expectedCurrentClaimId) return null;
        const raw = await redis.get(PersonMemoryKeys.claim(owner, key.id));
        const claim = parseClaim(raw);
        if (claim?.ownerUserId === owner && claim.personId === scope.personId && claim.claimId === key.id) value = raw;
      } else {
        const { expectedEventId, personId, requestId } = scope;
        switch (key.family) {
          case 'event': {
            if (
              key.id === expectedEventId ||
              (await redis.zscore(PersonMemoryKeys.personEvents(owner, personId), key.id)) !== null
            ) {
              value = (await eventRecord(owner, personId, key.id))?.raw ?? null;
            }
            break;
          }
          case 'relationship': {
            const source = await eventRecord(owner, personId, expectedEventId);
            if (source?.event.relationshipId === key.id) value = source.relationshipRaw;
            break;
          }
          case 'eventSuccessor': {
            if (key.id === expectedEventId && (await eventRecord(owner, personId, key.id))) {
              value = await redis.get(PersonMemoryKeys.eventSuccessor(owner, key.id));
            }
            break;
          }
          case 'amendment': {
            if (key.id !== requestId) break;
            const raw = await redis.get(PersonMemoryKeys.amendment(owner, requestId));
            const prior = parseEvent(raw);
            if (
              prior?.ownerUserId === owner &&
              prior.amendsEventId === expectedEventId &&
              prior.eventId === amendmentEventId(personId, requestId)
            ) {
              const relationship = parseRelationship(
                await redis.get(PersonMemoryKeys.relationship(owner, prior.relationshipId)),
              );
              if (
                relationship?.ownerUserId === owner &&
                relationship.personId === personId &&
                relationship.relationshipId === prior.relationshipId
              )
                value = raw;
            }
            break;
          }
        }
      }
      await assertCurrent();
      return value;
    },
    async listOwnerMutationEvents({ personId: input }) {
      const personId = personIdSchema.parse(input);
      const {
        owner,
        grant: { scope },
        assertCurrent,
      } = await authorize();
      if (
        scope.operation !== 'people.event.amend' ||
        scope.personId !== personId ||
        !(await eventRecord(owner, personId, scope.expectedEventId))
      )
        return [];
      const ids = interactionEventIdSchema
        .array()
        .parse(await redis.zrange(PersonMemoryKeys.personEvents(owner, personId), 0, -1));
      await assertCurrent();
      return ids;
    },
    async commitOwnerMutation(input) {
      const request = peopleOwnerMutationCommitSchema.parse(input);
      const { caller, owner, grant, assertCurrent } = await authorize();
      if (!matchesScope(grant.scope, request)) return 'NOT_AVAILABLE';
      const { sourceMessageRef, at } = grant;
      const { successor, superseded, personId, requestId } = request;
      const previousId =
        request.operation === 'people.event.amend' ? request.expectedEventId : request.expectedCurrentClaimId;
      if (
        successor.ownerUserId !== owner ||
        successor.recordedAt !== at ||
        !isDeepStrictEqual(successor.sourceRefs, [sourceMessageRef]) ||
        !isDeepStrictEqual(successor.materializedBy, {
          kind: 'anchored_correction',
          sourceMessageRef,
          existingTruthRef: previousId,
          authorizedAt: at,
        })
      )
        return 'CONFLICT';

      const artifacts = PersonMemoryKeys.personArtifacts(owner, personId);
      const fence = PersonMemoryKeys.forgetFence(owner, personId);
      let keys: string[];
      let args: string[];
      let script: string;
      if (request.operation === 'people.event.amend') {
        const original = parseEvent(request.expectedEventRaw);
        const relationship = parseRelationship(request.expectedRelationshipRaw);
        if (
          !original ||
          !relationship ||
          original.ownerUserId !== owner ||
          original.eventId !== request.expectedEventId ||
          original.status !== 'active' ||
          relationship.ownerUserId !== owner ||
          relationship.personId !== personId ||
          original.relationshipId !== relationship.relationshipId
        )
          return 'NOT_AVAILABLE';
        const eventId = amendmentEventId(personId, requestId);
        if (
          request.successor.eventId !== eventId ||
          request.successor.status !== 'active' ||
          request.successor.relationshipId !== original.relationshipId ||
          request.successor.amendsEventId !== original.eventId ||
          !isDeepStrictEqual(request.superseded, { ...original, status: 'superseded' })
        )
          return 'CONFLICT';
        keys = [
          PersonMemoryKeys.event(owner, original.eventId),
          PersonMemoryKeys.event(owner, eventId),
          PersonMemoryKeys.personEvents(owner, personId),
          PersonMemoryKeys.relationshipEvents(owner, original.relationshipId),
          PersonMemoryKeys.amendment(owner, requestId),
          artifacts,
          fence,
          PersonMemoryKeys.eventSuccessor(owner, original.eventId),
          PersonMemoryKeys.relationship(owner, original.relationshipId),
        ];
        args = [
          request.expectedEventRaw,
          request.expectedRelationshipRaw,
          JSON.stringify(superseded),
          JSON.stringify(successor),
          String(at),
          eventId,
          owner,
          original.eventId,
          original.relationshipId,
        ];
        script = amendEvent;
      } else {
        const correct = request.operation === 'people.claim.correct';
        const originalKey = PersonMemoryKeys.claim(owner, request.expectedCurrentClaimId);
        const raw = await redis.get(originalKey);
        const original = parseClaim(raw);
        if (
          original &&
          (original.ownerUserId !== owner ||
            original.personId !== personId ||
            original.claimId !== request.expectedCurrentClaimId)
        )
          return 'NOT_AVAILABLE';
        const claimId = correct ? correctionClaimId(personId, requestId) : retirementClaimId(personId, requestId);
        const prior = original ?? request.superseded;
        const predicate =
          prior.payload.kind === 'reported_fact' ? prior.payload.predicate : 'assessment:' + prior.claimId;
        if (
          request.predicate !== predicate ||
          request.successor.claimId !== claimId ||
          request.successor.personId !== personId ||
          request.successor.supersedesClaimId !== request.expectedCurrentClaimId ||
          request.successor.status !== (correct ? 'current' : 'retired') ||
          (original?.status === 'current' &&
            !isDeepStrictEqual(request.superseded, { ...original, status: 'superseded', validTo: at })) ||
          (!correct && !isDeepStrictEqual(request.successor.payload, prior.payload))
        )
          return 'CONFLICT';
        keys = [
          PersonMemoryKeys.currentClaim(owner, personId, predicate),
          originalKey,
          PersonMemoryKeys.claim(owner, claimId),
          PersonMemoryKeys.personClaims(owner, personId),
          PersonMemoryKeys.correction(owner, requestId),
          artifacts,
          fence,
        ];
        args = [
          request.expectedCurrentClaimId,
          JSON.stringify(superseded),
          JSON.stringify(successor),
          claimId,
          String(at),
          raw ?? '',
          owner,
          personId,
          original?.status === 'current' ? '1' : '0',
        ];
        script = correct ? correctClaim : retireClaim;
      }

      await assertCurrent();
      caller.assertWriteCurrent?.();
      return String(await redis.eval(script, keys.length, ...keys, ...args));
    },
  };
}
