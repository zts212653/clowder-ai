import {
  type MemoryPeopleLegacyWritePort,
  memoryPeopleLegacyTransitionRequestSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { Redis } from 'ioredis';
import { DeferredPersonMemoryReceiptKeys } from '../../../../memory/deferred-person-memory-redis-contract.js';
import { personMemoryProposalLineageMarker } from '../../../../memory/people/person-memory-delta-lineage.js';
import { PersonMemoryKeys } from '../../../../memory/people/person-memory-keys.js';
import { UPDATE_CANDIDATE_STATE_LUA, WITHDRAW_CANDIDATE_LUA } from '../../../../memory/people/person-memory-lua.js';
import { parseStoredCandidate } from '../../../../memory/people/person-memory-records.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';
import { createMemoryPeopleDecisionStore } from './memory-people-decision-store.js';
import { createMemoryPeopleDispositionPort } from './memory-people-disposition.js';

/** Fixed storage operations over the owner-prefixed legacy proposal journal. */
const verifyTransitionInputs = `
local candidateType = redis.call('TYPE', KEYS[1]).ok
if candidateType == 'none' then return 'NOT_AVAILABLE' end
if candidateType ~= 'string' then return 'CONFLICT' end
local pendingType = redis.call('TYPE', KEYS[2]).ok
if pendingType ~= 'none' and pendingType ~= 'zset' then return 'CONFLICT' end
`;
const notNowScript =
  verifyTransitionInputs +
  `
if redis.call('GET', KEYS[1]) ~= ARGV[10] then return 'CONFLICT' end
` +
  UPDATE_CANDIDATE_STATE_LUA;
const withdrawScript =
  verifyTransitionInputs +
  `
if redis.call('GET', KEYS[1]) ~= ARGV[7] then return 'CONFLICT' end
if ARGV[4] == '1' then
  local lineageType = redis.call('TYPE', KEYS[4]).ok
  if lineageType ~= 'none' and lineageType ~= 'string' then return 'CONFLICT' end
end
` +
  WITHDRAW_CANDIDATE_LUA;

export function createMemoryPeopleWritePort(options: {
  pluginInstanceId: string;
  redis: Pick<Redis, 'get' | 'zrange' | 'eval' | 'sismember' | 'options'>;
  assertActivation(): void;
}): MemoryPeopleLegacyWritePort {
  async function authorize() {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    if (!caller || caller.catId !== 'user' || !caller.memoryPeopleDecision)
      throw new Error('memory_people_write_access_denied');
    await caller.assertCurrent();
    options.assertActivation();
    return { caller, proposalId: caller.memoryPeopleDecision.proposalId };
  }
  return {
    ...createMemoryPeopleDecisionStore({ ...options, authorize }),
    ...createMemoryPeopleDispositionPort({ ...options, authorize }),
    async transition(input) {
      const { action, proposalId, expectedRaw, nextRaw, now } = memoryPeopleLegacyTransitionRequestSchema.parse(input);
      const { caller, proposalId: admitted } = await authorize();
      if (proposalId !== admitted) return 'not_available';
      const owner = caller.userId;
      const current = parseStoredCandidate(expectedRaw);
      const next = parseStoredCandidate(nextRaw);
      if (
        !current ||
        !next ||
        current.ownerUserId !== owner ||
        next.ownerUserId !== owner ||
        current.candidateId !== proposalId ||
        next.candidateId !== proposalId
      )
        return 'not_available';

      const personId = current.materializedPersonId ?? current.targetPersonId;
      const candidateKey = PersonMemoryKeys.candidate(owner, proposalId);
      const fence = personId ? PersonMemoryKeys.forgetFence(owner, personId) : undefined;
      const keys = [candidateKey, PersonMemoryKeys.pending(owner)];
      let args: string[];
      let script: string;
      if (action === 'not_now') {
        if (next.state !== 'not_now' || next.notNowAt !== now) return 'conflict';
        script = notNowScript;
        if (fence) keys.push(fence);
        args = [nextRaw, 'keep_pending', String(now), proposalId, '', fence ? '3' : '0', '0', '0', '0', expectedRaw];
      } else {
        if (next.state !== 'withdrawn' || next.closedAt !== now) return 'conflict';
        script = withdrawScript;
        const lineage = current.deltaFingerprint
          ? DeferredPersonMemoryReceiptKeys.dedupe(owner, current.deltaFingerprint)
          : undefined;
        keys.push(fence ?? candidateKey, lineage ?? candidateKey, PersonMemoryKeys.settled(owner));
        args = [
          nextRaw,
          proposalId,
          personMemoryProposalLineageMarker(proposalId),
          lineage ? '1' : '0',
          fence ? '1' : '0',
          String(now),
          expectedRaw,
        ];
      }
      await caller.assertCurrent();
      caller.assertWriteCurrent?.();
      options.assertActivation();
      const result = await options.redis.eval(script, keys.length, ...keys, ...args);
      return result === 'UPDATED' ? 'applied' : result === 'NOT_AVAILABLE' ? 'not_available' : 'conflict';
    },
  };
}
