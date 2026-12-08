import { isDeepStrictEqual } from 'node:util';
import { buildHumanDispositionLedgerReceipt } from '@cat-cafe/shared';
import {
  type MemoryPeopleProposalForgetReadStore,
  type MemoryPeopleProposalForgetWriteStore,
  type PeopleProposalForgetFinish,
  type PeopleProposalForgetWriteInput,
  peopleProposalForgetBeginSchema,
  peopleProposalForgetDispositionSchema,
  peopleProposalForgetFinishSchema,
  peopleProposalForgetInspectSchema,
  peopleProposalForgetKeySchema,
  peopleProposalForgetWriteInputSchema,
  peopleProposalForgetWriteRefSchema,
  personMemoryDeletionReceiptSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { Redis } from 'ioredis';
import { HumanDispositionKeys } from '../../../../human-disposition/human-disposition-keys.js';
import { DeferredPersonMemoryReceiptKeys } from '../../../../memory/deferred-person-memory-redis-contract.js';
import { parseProposalDispositionLineageBinding } from '../../../../memory/people/person-memory-disposition-records.js';
import {
  BEGIN_EXACT_PROPOSAL_FORGET_LUA,
  FINISH_HARD_FORGET_LUA,
} from '../../../../memory/people/person-memory-forget-lua.js';
import { PersonMemoryKeys } from '../../../../memory/people/person-memory-keys.js';
import {
  loadProposalForgetLineage,
  proposalForgetRevision,
  readProposalForgetCandidate,
} from '../../../../memory/people/person-memory-proposal-forget-scope.js';
import type { PluginCallContext } from '../../../carrier/plugin-call-context.js';
import { buildProposalForgetPlan } from './memory-people-proposal-forget-plan.js';

const FENCE_TTL_MS = 24 * 60 * 60 * 1000;
const ACCESS_DENIED = 'memory_people_proposal_forget_access_denied';
const RECORD_ABSENCE_LUA = [
  "local prior = redis.call('GET', KEYS[2])",
  "if prior then return 'RECEIPT:' .. prior end",
  "if redis.call('EXISTS', KEYS[1]) ~= 0 then return 'CONFLICT' end",
  "redis.call('SET', KEYS[2], ARGV[1])",
  "return 'RECEIPT:' .. ARGV[1]",
].join('\n');
const RELEASE_FENCE_LUA =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

type ScopeInput = { kind: 'inspect'; proposalId: string } | PeopleProposalForgetWriteInput;
type Grant = { caller: PluginCallContext; input: ScopeInput; requestedAt: number };
type Snapshot = NonNullable<Awaited<ReturnType<typeof readProposalForgetCandidate>>>;
interface RequestState {
  input: ScopeInput;
  allowedCandidates: Set<string>;
  candidates: Map<string, Snapshot>;
  allowedReceipts: Set<string>;
  disposition?: { lineageRef: string; receiptRef: string; subjectRef: string };
  reservationRoot?: string;
}

function requestedReceipt(raw: string, owner: string, requestId: string) {
  const receipt = personMemoryDeletionReceiptSchema.parse(JSON.parse(raw));
  if (receipt.ownerUserId !== owner || receipt.requestId !== requestId)
    throw new Error('F276 proposal forget receipt is cross-wired');
  return receipt;
}

function parseFinish(result: unknown, owner: string, requestId: string) {
  const value = String(result);
  if (value === 'CONFLICT') return { outcome: 'conflict' as const };
  const prefix = value.startsWith('RECEIPT:') ? 'RECEIPT:' : value.startsWith('PURGED:') ? 'PURGED:' : null;
  if (!prefix) throw new Error('Unexpected F276 proposal forget result: ' + value);
  const receipt = requestedReceipt(value.slice(prefix.length), owner, requestId);
  return { outcome: receipt.verdict, receipt };
}

/** Existing Redis storage and exact purge scripts, admitted by the owner or callback route. */
export function createMemoryPeopleProposalForgetStore(options: {
  redis: Redis;
  authorize(): Promise<Grant>;
  assertActivation(): void;
}): MemoryPeopleProposalForgetReadStore & MemoryPeopleProposalForgetWriteStore {
  const { redis } = options;
  const requests = new WeakMap<PluginCallContext, RequestState>();

  async function authorized() {
    options.assertActivation();
    const grant = await options.authorize();
    await grant.caller.assertCurrent();
    options.assertActivation();
    if (grant.input.kind === 'callback_proposal' ? grant.caller.catId === 'user' : grant.caller.catId !== 'user')
      throw new Error(ACCESS_DENIED);
    return grant;
  }

  function requestState({ caller, input }: Grant) {
    const existing = requests.get(caller);
    if (existing) {
      if (!isDeepStrictEqual(existing.input, input)) throw new Error(ACCESS_DENIED);
      return existing;
    }
    const state: RequestState = {
      input,
      allowedCandidates: new Set([input.proposalId]),
      candidates: new Map<string, Snapshot>(),
      allowedReceipts: new Set<string>(),
    };
    requests.set(caller, state);
    return state;
  }

  async function scoped<T>(read: (grant: Grant) => Promise<T>) {
    const grant = await authorized();
    const result = await read(grant);
    await grant.caller.assertCurrent();
    options.assertActivation();
    return result;
  }

  function exactRequest(grant: Grant, request: { proposalId: string; requestId: string }) {
    const { input, caller } = grant;
    if (input.kind === 'inspect' || input.proposalId !== request.proposalId || input.requestId !== request.requestId)
      throw new Error(ACCESS_DENIED);
    const owner = caller.userId;
    return { owner, receiptKey: PersonMemoryKeys.proposalForgetReceipt(owner, request.proposalId, request.requestId) };
  }

  async function write(grant: Grant, script: string, keys: string[], args: string[]) {
    await grant.caller.assertCurrent();
    grant.caller.assertWriteCurrent?.();
    options.assertActivation();
    return redis.eval(script, keys.length, ...keys, ...args);
  }

  async function existingReceipt(key: string, owner: string, requestId: string) {
    const raw = await redis.get(key);
    return raw ? requestedReceipt(raw, owner, requestId) : null;
  }

  function authorizeNewReceipt(
    grant: Grant,
    receipt: PeopleProposalForgetFinish['receipt'],
    counts: Record<string, number>,
  ) {
    if (
      !('requestId' in grant.input) ||
      !isDeepStrictEqual(receipt, {
        requestId: grant.input.requestId,
        ownerUserId: grant.caller.userId,
        completedAt: grant.requestedAt,
        purgedSurfaceCounts: counts,
        verdict: Object.keys(counts).length === 0 ? 'already_absent' : 'purged',
      })
    )
      throw new Error(ACCESS_DENIED);
  }

  return {
    async admitProposalForgetInspect(value) {
      const { proposalId } = peopleProposalForgetInspectSchema.shape.input.pick({ proposalId: true }).parse(value);
      return scoped(async ({ input }) => input.kind === 'inspect' && proposalId === input.proposalId);
    },

    async admitProposalForget(value) {
      const input = peopleProposalForgetWriteInputSchema.parse(value);
      return scoped(async (grant) =>
        isDeepStrictEqual(input, grant.input) ? { requestedAt: grant.requestedAt } : null,
      );
    },

    async readProposalForgetValue(input) {
      const key = peopleProposalForgetKeySchema.parse(input);
      return scoped(async (grant) => {
        const {
          caller: { userId: owner },
        } = grant;
        const state = requestState(grant);
        const { id } = key;
        switch (key.family) {
          case 'candidate': {
            if (!state.allowedCandidates.has(id)) return null;
            const existing = state.candidates.get(id);
            if (existing) return existing.raw;
            if (state.candidates.size >= 32) return null;
            const snapshot = await readProposalForgetCandidate(redis, owner, id);
            if (!snapshot) return null;
            const { replacesProposalId, replacedByProposalId, deferredReceiptId } = snapshot.candidate;
            state.candidates.set(id, snapshot);
            if (replacesProposalId) state.allowedCandidates.add(replacesProposalId);
            if (replacedByProposalId) state.allowedCandidates.add(replacedByProposalId);
            if (deferredReceiptId) state.allowedReceipts.add(deferredReceiptId);
            return snapshot.raw;
          }
          case 'deferredReceipt':
            return state.allowedReceipts.has(id) ? redis.get(DeferredPersonMemoryReceiptKeys.receipt(owner, id)) : null;
          case 'candidateOwner':
            return state.candidates.has(id) ? redis.get(PersonMemoryKeys.candidateOwner(id)) : null;
          case 'candidatePerson':
            return state.candidates.has(id) ? redis.get(PersonMemoryKeys.candidatePerson(owner, id)) : null;
          case 'suppression':
            return state.candidates.has(id) ? redis.get(PersonMemoryKeys.suppression(owner, id)) : null;
          case 'dispositionBinding': {
            const root = state.candidates.get(id)?.candidate;
            if (!root || root.replacesProposalId) return null;
            const bindingKey = PersonMemoryKeys.dispositionLineageBinding(owner, id);
            const raw = await redis.get(bindingKey);
            const binding = parseProposalDispositionLineageBinding(raw);
            if (!binding || binding.ownerUserId !== owner || binding.rootCandidateId !== id) return null;
            const candidate = state.candidates.get(binding.currentCandidateId)?.candidate;
            if (!candidate?.humanDispositionLedgerEntry || candidate.dispositionLineageBindingKey !== bindingKey)
              return null;
            const receipt = buildHumanDispositionLedgerReceipt(candidate.humanDispositionLedgerEntry);
            if (receipt.sourceRef !== binding.latestDecisionReceiptHandle) return null;
            state.disposition = {
              lineageRef: binding.opaqueLineageHandle,
              receiptRef: receipt.sourceRef,
              subjectRef: receipt.subjectRef,
            };
            return raw;
          }
          case 'dispositionLineageLocator':
            return state.disposition?.lineageRef === id
              ? redis.get(PersonMemoryKeys.dispositionLineageHandleLocator(owner, id))
              : null;
          case 'dispositionDecisionLocator':
            return state.disposition?.receiptRef === id
              ? redis.get(PersonMemoryKeys.dispositionDecisionReceiptLocator(owner, id))
              : null;
        }
      });
    },

    async readProposalForgetDisposition(value) {
      const input = peopleProposalForgetDispositionSchema.parse(value);
      return scoped(async (grant) => {
        const { disposition } = requestState(grant);
        const { receiptRef, subjectRef } = input;
        if (disposition?.receiptRef !== receiptRef || disposition.subjectRef !== subjectRef)
          throw new Error(ACCESS_DENIED);
        const { userId: owner } = grant.caller;
        const [receiptRaw, ownerScore, subjectScore] = await Promise.all([
          redis.hget(HumanDispositionKeys.receipts(owner), receiptRef),
          redis.zscore(HumanDispositionKeys.episodes(owner), receiptRef),
          redis.zscore(HumanDispositionKeys.subject(owner, subjectRef), receiptRef),
        ]);
        return { receiptRaw, ownerScore, subjectScore };
      });
    },

    async readProposalForgetReceipt(value) {
      const input = peopleProposalForgetWriteRefSchema.parse(value);
      return scoped(async (grant) => {
        const { owner, receiptKey } = exactRequest(grant, input);
        return existingReceipt(receiptKey, owner, input.requestId);
      });
    },

    async reserveProposalForget(value) {
      const input = peopleProposalForgetBeginSchema.parse(value);
      return scoped(async (grant) => {
        const { owner, receiptKey } = exactRequest(grant, input);
        const receipt = await existingReceipt(receiptKey, owner, input.requestId);
        if (receipt) return { status: 'replayed', receipt };
        const exact = await readProposalForgetCandidate(redis, owner, input.proposalId);
        if (!exact) return { status: 'absent' };
        const closure = await loadProposalForgetLineage(redis, owner, exact);
        if (
          typeof closure === 'string' ||
          closure.keys().next().value !== input.rootProposalId ||
          (grant.input.kind === 'browser_proposal' && grant.input.expectedRevision !== proposalForgetRevision(closure))
        )
          return { status: 'conflict' };
        const result = String(
          await write(
            grant,
            BEGIN_EXACT_PROPOSAL_FORGET_LUA,
            [
              PersonMemoryKeys.proposalForgetFence(owner, input.rootProposalId),
              receiptKey,
              PersonMemoryKeys.candidate(owner, input.proposalId),
            ],
            [input.requestId, String(FENCE_TTL_MS)],
          ),
        );
        if (result.startsWith('RECEIPT:'))
          return { status: 'replayed', receipt: requestedReceipt(result.slice(8), owner, input.requestId) };
        if (result === 'FENCED') {
          requestState(grant).reservationRoot = input.rootProposalId;
          return { status: 'fenced' };
        }
        if (result === 'ABSENT') return { status: 'absent' };
        if (result === 'CONFLICT') return { status: 'conflict' };
        throw new Error('Unexpected F276 proposal forget reservation result: ' + result);
      });
    },

    async finishProposalForget(value) {
      const input = peopleProposalForgetFinishSchema.parse(value);
      return scoped(async (grant) => {
        const { owner, receiptKey } = exactRequest(grant, input);
        const existing = await existingReceipt(receiptKey, owner, input.requestId);
        if (existing) return { outcome: existing.verdict, receipt: existing };
        if (requestState(grant).reservationRoot !== input.rootProposalId) throw new Error(ACCESS_DENIED);
        const fenceKey = PersonMemoryKeys.proposalForgetFence(owner, input.rootProposalId);
        const plan = await buildProposalForgetPlan({
          redis,
          owner,
          input,
          fenceKey,
          receiptKey,
          expectedRevision: grant.input.kind === 'browser_proposal' ? grant.input.expectedRevision : undefined,
        });
        const release = () => write(grant, RELEASE_FENCE_LUA, [fenceKey], [input.requestId]);
        if (plan === null) {
          const replay = await existingReceipt(receiptKey, owner, input.requestId);
          if (replay) return { outcome: replay.verdict, receipt: replay };
          await release();
          return { outcome: 'conflict' };
        }
        authorizeNewReceipt(grant, input.receipt, {
          candidates: input.lineage.length,
          deferredReceipts: input.deferred.length,
          dispositionEntries: input.disposition ? 1 : 0,
        });
        const raw = await write(grant, FINISH_HARD_FORGET_LUA, plan.keys, [
          input.requestId,
          JSON.stringify(input.receipt),
          plan.serialize(),
        ]);
        if (raw === 'CONFLICT') await release();
        return parseFinish(raw, owner, input.requestId);
      });
    },

    async recordProposalForgetAbsence(value) {
      const input = peopleProposalForgetWriteRefSchema
        .extend({ receipt: personMemoryDeletionReceiptSchema })
        .parse(value);
      return scoped(async (grant) => {
        const { owner, receiptKey } = exactRequest(grant, input);
        authorizeNewReceipt(grant, input.receipt, {});
        const raw = await write(
          grant,
          RECORD_ABSENCE_LUA,
          [PersonMemoryKeys.candidate(owner, input.proposalId), receiptKey],
          [JSON.stringify(input.receipt)],
        );
        return parseFinish(raw, owner, input.requestId);
      });
    },
  };
}
