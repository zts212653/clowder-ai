import {
  type MemoryPeopleDecisionStore,
  type PeopleDecisionKey,
  peopleDecisionCommitSchema,
  peopleDecisionKeySchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { Redis } from 'ioredis';
import { DeferredPersonMemoryReceiptKeys } from '../../../../memory/deferred-person-memory-redis-contract.js';
import { PersonMemoryKeys } from '../../../../memory/people/person-memory-keys.js';
import { APPROVE_DRAFTS_LUA, UNDO_DECISION_LUA } from '../../../../memory/people/person-memory-lua.js';
import { parseStoredCandidate } from '../../../../memory/people/person-memory-records.js';
import type { CanonicalRedisValueType } from '../../../../memory/people/person-memory-redis-plan.js';
import type { PluginCallContext } from '../../../carrier/plugin-call-context.js';

const keyType = {
  candidate: 'string',
  person: 'string',
  alias: 'set',
  workspaceEntityPerson: 'string',
  claim: 'string',
  relationship: 'string',
  event: 'string',
  personClaims: 'zset',
  personRelationships: 'zset',
  personEvents: 'zset',
  relationshipEvents: 'zset',
  candidatePerson: 'string',
  candidateOwner: 'string',
  personCandidates: 'set',
  personArtifacts: 'set',
  primaryRelationship: 'string',
  forgetFence: 'string',
  deferredDedupe: 'string',
  decision: 'string',
  undo: 'string',
  currentClaim: 'string',
  pending: 'zset',
  settled: 'zset',
} as const satisfies Record<PeopleDecisionKey['family'], CanonicalRedisValueType>;

function decisionKey(owner: string, key: PeopleDecisionKey): string {
  if (key.family === 'candidateOwner' || key.family === 'deferredDedupe')
    throw new Error('artifact coordinate is not an executable key');
  if ('part' in key) return PersonMemoryKeys[key.family](owner, key.id, key.part);
  if ('id' in key) return PersonMemoryKeys[key.family](owner, key.id);
  return PersonMemoryKeys[key.family](owner);
}

/** Encode typed owner storage coordinates into the existing atomic journal mutations. */
export function createMemoryPeopleDecisionStore(options: {
  redis: Pick<Redis, 'get' | 'zrange' | 'eval'>;
  authorize(): Promise<{ caller: PluginCallContext; proposalId: string }>;
  assertActivation(): void;
}): MemoryPeopleDecisionStore {
  const { redis } = options;
  return {
    async getDecisionValue(input) {
      const key = peopleDecisionKeySchema.parse(input);
      if (keyType[key.family] !== 'string') throw new Error('expected a people record coordinate');
      const { caller, proposalId } = await options.authorize();
      if (
        (key.family === 'candidate' ||
          key.family === 'candidatePerson' ||
          key.family === 'decision' ||
          key.family === 'undo') &&
        key.id !== proposalId
      )
        throw new Error('people decision coordinate has another proposal');
      const value = await redis.get(decisionKey(caller.userId, key));
      await caller.assertCurrent();
      options.assertActivation();
      return value;
    },
    async listDecisionValues(input) {
      const key = peopleDecisionKeySchema.parse(input);
      if (keyType[key.family] !== 'zset') throw new Error('expected a people ordered index coordinate');
      const { caller } = await options.authorize();
      const value = await redis.zrange(decisionKey(caller.userId, key), 0, -1);
      await caller.assertCurrent();
      options.assertActivation();
      return value;
    },
    async commitDecision(input) {
      const request = peopleDecisionCommitSchema.parse(input);
      const { proposalId, receipt, expectedCandidateRaw, updatedCandidateRaw, plan } = request;
      const { caller, proposalId: admitted } = await options.authorize();
      if (proposalId !== admitted) return 'NOT_AVAILABLE';
      const owner = caller.userId;
      const current = parseStoredCandidate(expectedCandidateRaw);
      const updated = parseStoredCandidate(updatedCandidateRaw);
      if (
        !current ||
        !updated ||
        current.ownerUserId !== owner ||
        updated.ownerUserId !== owner ||
        current.candidateId !== proposalId ||
        updated.candidateId !== proposalId ||
        receipt.candidateId !== proposalId
      )
        return 'NOT_AVAILABLE';

      const candidate = PersonMemoryKeys.candidate(owner, proposalId);
      const pending = PersonMemoryKeys.pending(owner);
      const decision = PersonMemoryKeys.decision(owner, proposalId, receipt.decisionId);
      const fixed =
        request.kind === 'approve'
          ? [candidate, pending, decision]
          : [
              candidate,
              decision,
              PersonMemoryKeys.undo(owner, proposalId, request.receipt.requestId),
              pending,
              PersonMemoryKeys.forgetFence(owner, receipt.personId),
            ];
      const keys = request.keys.map((key) => {
        if (
          (key.family === 'candidate' ||
            key.family === 'candidatePerson' ||
            key.family === 'decision' ||
            key.family === 'undo') &&
          key.id !== proposalId
        )
          throw new Error('people decision coordinate has another proposal');
        return decisionKey(owner, key);
      });
      if (fixed.some((key, index) => key !== keys[index]) || new Set(keys).size !== keys.length) return 'CONFLICT';

      const familyAt = (index: number) => request.keys[index - 1].family;
      if (
        plan.fenceKeyIndexes.some((index) => familyAt(index) !== 'forgetFence') ||
        plan.expectedTypes.some(({ keyIndex, type }) => keyType[familyAt(keyIndex)] !== type) ||
        plan.preconditions.some(
          ({ keyIndex, kind }) => keyType[familyAt(keyIndex)] !== (kind === 'zrange' ? 'zset' : 'string'),
        )
      )
        return 'CONFLICT';

      const mutations = plan.mutations.map((mutation) => {
        const family = familyAt(mutation.keyIndex);
        if ('artifact' in mutation) {
          if (family !== 'personArtifacts') throw new Error('artifact member must belong to a people artifact set');
          const { artifact, ...fields } = mutation;
          if (artifact.family === 'candidateOwner') {
            if (artifact.id !== proposalId) throw new Error('artifact has another proposal');
            return { ...fields, member: PersonMemoryKeys.candidateOwner(proposalId) };
          }
          if (artifact.family === 'deferredDedupe') {
            if (artifact.id !== current.deltaFingerprint) throw new Error('artifact has another lineage');
            return { ...fields, member: DeferredPersonMemoryReceiptKeys.dedupe(owner, artifact.id) };
          }
          return { ...fields, member: decisionKey(owner, artifact) };
        }
        const type =
          mutation.op === 'set' ? 'string' : mutation.op === 'sadd' || mutation.op === 'srem' ? 'set' : 'zset';
        if (mutation.op !== 'del' && (keyType[family] !== type || family === 'personArtifacts'))
          throw new Error('people mutation does not match the owning key type');
        if (family === 'forgetFence' || family === 'decision' || family === 'undo')
          throw new Error('people mutation cannot change a fence or journal receipt');
        if (
          mutation.keyIndex === 1 &&
          (request.kind !== 'undo' || mutation.op !== 'set' || mutation.value !== updatedCandidateRaw)
        )
          throw new Error('candidate mutation must match the submitted candidate');
        return mutation;
      });
      const existingTypes = new Map(plan.expectedTypes.map(({ keyIndex, allowNone }) => [keyIndex, allowNone]));
      const expectedTypes = request.keys.map(({ family }, index) => ({
        keyIndex: index + 1,
        type: keyType[family],
        allowNone: existingTypes.get(index + 1) ?? true,
      }));
      const storedPlan = JSON.stringify({ ...plan, expectedTypes, mutations });
      const script = request.kind === 'approve' ? APPROVE_DRAFTS_LUA : UNDO_DECISION_LUA;
      const args =
        request.kind === 'approve'
          ? [
              JSON.stringify(request.receipt.selectedDraftIds),
              updatedCandidateRaw,
              JSON.stringify(request.receipt),
              request.receipt.state,
              proposalId,
              storedPlan,
              String(request.pendingScore),
              expectedCandidateRaw,
            ]
          : [
              proposalId,
              JSON.stringify(request.receipt),
              storedPlan,
              request.pendingAction,
              String(request.receipt.undoneAt),
              expectedCandidateRaw,
            ];
      await caller.assertCurrent();
      caller.assertWriteCurrent?.();
      options.assertActivation();
      return String(await redis.eval(script, keys.length, ...keys, ...args));
    },
  };
}
