import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  type MemoryPeoplePersonForgetStore,
  type PeoplePersonForgetInput,
  type PersonMemoryDeletionReceipt,
  peoplePersonForgetAbsenceSchema,
  peoplePersonForgetFinishSchema,
  peoplePersonForgetInputSchema,
  peoplePersonForgetRefSchema,
  personMemoryDeletionReceiptSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { Redis } from 'ioredis';
import { ownerActionRequestDigest } from '../../../../memory/people/OwnerMemoryActionEvidenceIssuer.js';
import { hardForgetKeys } from '../../../../memory/people/person-memory-forget-keys.js';
import { BEGIN_HARD_FORGET_LUA, FINISH_HARD_FORGET_LUA } from '../../../../memory/people/person-memory-forget-lua.js';
import { resolveOwnerActionReplay } from '../../../../memory/people/person-memory-owner-action.js';
import { personAggregateOwnerRevision } from '../../../../memory/people/person-memory-owner-revision.js';
import type { PluginCallContext } from '../../../carrier/plugin-call-context.js';
import { preparePersonForgetSnapshot } from './memory-people-person-forget-plan.js';

const ACCESS_DENIED = 'memory_people_person_forget_access_denied';
const FENCE_TTL_MS = 24 * 60 * 60 * 1000;
const RELEASE_PERSON_FORGET_LUA = [
  "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end",
  "return redis.call('DEL', KEYS[1])",
].join('\n');
const RECORD_PERSON_ABSENCE_LUA = [
  "local prior = redis.call('GET', KEYS[1])",
  "if prior then return 'RECEIPT:' .. prior end",
  "if redis.call('EXISTS', KEYS[2], KEYS[3], KEYS[4]) ~= 0 then return 'CONFLICT' end",
  "redis.call('SET', KEYS[1], ARGV[1])",
  "return 'PURGED:' .. ARGV[1]",
].join('\n');

type Grant = { caller: PluginCallContext; input: PeoplePersonForgetInput; requestedAt: number };
type Ref = Pick<PeoplePersonForgetInput, 'personId' | 'requestId'>;
type Snapshot = NonNullable<Awaited<ReturnType<typeof preparePersonForgetSnapshot>>>;
interface WorkState {
  input: PeoplePersonForgetInput;
  reservation?: 'fenced' | 'absent';
  snapshot?: Snapshot & { id: string };
}

function ownedReceipt(value: unknown, grant: Grant) {
  const receipt = personMemoryDeletionReceiptSchema.parse(value);
  if (receipt.ownerUserId !== grant.caller.userId || receipt.requestId !== grant.input.requestId)
    throw new Error('F276 whole-person forget receipt is cross-wired');
  return receipt;
}

function commitResult(value: unknown, grant: Grant) {
  const result = String(value);
  if (result.startsWith('RECEIPT:')) {
    return { status: 'replayed' as const, receipt: ownedReceipt(JSON.parse(result.slice(8)), grant) };
  }
  if (result.startsWith('PURGED:')) {
    return { status: 'purged' as const, receipt: ownedReceipt(JSON.parse(result.slice(7)), grant) };
  }
  if (result === 'CONFLICT' || result === 'TYPE_CONFLICT' || result === 'INVALID_PLAN')
    return { status: 'conflict' as const };
  throw new Error(`Unexpected F276 whole-person forget result: ${result}`);
}

function assertNewReceipt(
  receipt: PersonMemoryDeletionReceipt,
  grant: Grant,
  surfaceCounts?: Snapshot['surfaceCounts'],
) {
  if (
    !isDeepStrictEqual(receipt, {
      requestId: grant.input.requestId,
      ownerUserId: grant.caller.userId,
      completedAt: grant.requestedAt,
      purgedSurfaceCounts: surfaceCounts ?? {},
      verdict: surfaceCounts ? 'purged' : 'already_absent',
    })
  )
    throw new Error(ACCESS_DENIED);
}

/** Applies one exact scoped person purge with existing Redis fence and receipt format. */
export function createMemoryPeoplePersonForgetStore(options: {
  redis: Redis;
  authorize(): Promise<Grant>;
  assertActivation(): void;
}): MemoryPeoplePersonForgetStore {
  const { redis } = options;
  const states = new WeakMap<PluginCallContext, WorkState>();

  async function scoped<T>(
    ref: Ref,
    run: (grant: Grant, keys: ReturnType<typeof hardForgetKeys>, state: WorkState) => Promise<T>,
  ) {
    options.assertActivation();
    const grant = await options.authorize();
    const { input, caller, requestedAt } = grant;
    if (
      (input.kind === 'browser_person') !== (caller.catId === 'user') ||
      input.personId !== ref.personId ||
      input.requestId !== ref.requestId
    )
      throw new Error(ACCESS_DENIED);
    await caller.assertCurrent();
    options.assertActivation();
    const state = states.get(caller) ?? { input };
    if (!isDeepStrictEqual(state.input, input)) throw new Error(ACCESS_DENIED);
    states.set(caller, state);
    const keys = hardForgetKeys({
      ownerUserId: caller.userId,
      personId: input.personId,
      requestId: input.requestId,
      requestedAt,
    });
    const result = await run(grant, keys, state);
    await caller.assertCurrent();
    options.assertActivation();
    return result;
  }

  async function execute(grant: Grant, command: string, keys: string[], args: string[]) {
    await grant.caller.assertCurrent();
    grant.caller.assertWriteCurrent?.();
    options.assertActivation();
    return redis.eval(command, keys.length, ...keys, ...args);
  }

  return {
    async admitPersonForget(value) {
      const input = peoplePersonForgetInputSchema.parse(value);
      return scoped(input, async (grant) =>
        isDeepStrictEqual(input, grant.input) ? { requestedAt: grant.requestedAt } : null,
      );
    },
    async reservePersonForget(value) {
      return scoped(peoplePersonForgetRefSchema.parse(value), async (grant, keys, state) => {
        const { input, caller } = grant;
        if (input.kind === 'browser_person') {
          const command = {
            action: 'hard_forget_person' as const,
            personId: input.personId,
            requestId: input.requestId,
            expectedPersonRevision: input.expectedPersonRevision,
            confirmed: input.confirmed,
          };
          const replay = await resolveOwnerActionReplay(redis, {
            ownerUserId: caller.userId,
            command,
            requestDigest: ownerActionRequestDigest(caller.userId, command),
          });
          if (replay.outcome === 'idempotency_conflict') return { status: 'idempotency_conflict' };
          if (replay.outcome === 'replayed')
            return { status: 'replayed', receipt: ownedReceipt(replay.result.receipt, grant) };
        }
        const result = String(
          await execute(
            grant,
            BEGIN_HARD_FORGET_LUA,
            [keys.fenceKey, keys.receiptKey, keys.personKey, keys.artifactSet, keys.registeredPersonBindingKey],
            [input.requestId, String(FENCE_TTL_MS)],
          ),
        );
        if (result.startsWith('RECEIPT:'))
          return { status: 'replayed', receipt: ownedReceipt(JSON.parse(result.slice(8)), grant) };
        if (result === 'CONFLICT') return { status: 'conflict' };
        if (result !== 'FENCED' && result !== 'ABSENT')
          throw new Error(`Unexpected F276 whole-person forget reservation result: ${result}`);
        const status = result === 'FENCED' ? 'fenced' : 'absent';
        state.reservation = status;
        return { status };
      });
    },
    async readPersonForgetSnapshot(value) {
      return scoped(peoplePersonForgetRefSchema.parse(value), async (grant, keys, state) => {
        if (state.reservation !== 'fenced') throw new Error(ACCESS_DENIED);
        if (state.snapshot) return exposeSnapshot(state.snapshot);
        const { input, caller } = grant;
        const snapshot = await preparePersonForgetSnapshot({
          redis,
          owner: caller.userId,
          personId: input.personId,
          requestId: input.requestId,
          keys,
          browser: input.kind === 'browser_person',
        }).catch(() => 'conflict' as const);
        if (snapshot === 'conflict') return { status: 'conflict' };
        if (!snapshot) return { status: 'not_available' };
        state.snapshot = { ...snapshot, id: randomUUID() };
        return exposeSnapshot(state.snapshot);
      });
    },
    async finishPersonForget(value) {
      const parsed = peoplePersonForgetFinishSchema.parse(value);
      return scoped(parsed, async (grant, keys, state) => {
        const { reservation, snapshot } = state;
        if (reservation !== 'fenced' || snapshot?.id !== parsed.snapshotId) throw new Error(ACCESS_DENIED);
        const input = grant.input;
        if (
          input.kind === 'browser_person' &&
          (!snapshot.aggregate || personAggregateOwnerRevision(snapshot.aggregate) !== input.expectedPersonRevision)
        )
          return { status: 'conflict' };
        assertNewReceipt(parsed.receipt, grant, snapshot.surfaceCounts);
        const { plan } = snapshot;
        const result = commitResult(
          await execute(grant, FINISH_HARD_FORGET_LUA, plan.keys, [
            input.requestId,
            JSON.stringify(parsed.receipt),
            plan.serialize(),
          ]),
          grant,
        );
        if (result.status !== 'conflict') state.reservation = undefined;
        return result;
      });
    },
    async recordPersonForgetAbsence(value) {
      const parsed = peoplePersonForgetAbsenceSchema.parse(value);
      return scoped(parsed, async (grant, keys, state) => {
        if (grant.input.kind !== 'callback_person' || state.reservation !== 'absent') throw new Error(ACCESS_DENIED);
        assertNewReceipt(parsed.receipt, grant);
        return commitResult(
          await execute(
            grant,
            RECORD_PERSON_ABSENCE_LUA,
            [keys.receiptKey, keys.personKey, keys.artifactSet, keys.registeredPersonBindingKey],
            [JSON.stringify(parsed.receipt)],
          ),
          grant,
        );
      });
    },
    async releasePersonForget(value) {
      await scoped(peoplePersonForgetRefSchema.parse(value), async (grant, keys, state) => {
        if (state.reservation !== 'fenced') return;
        await execute(grant, RELEASE_PERSON_FORGET_LUA, [keys.fenceKey], [grant.input.requestId]);
        state.reservation = undefined;
        state.snapshot = undefined;
      });
    },
  };
}

function exposeSnapshot({ id, aggregate, surfaceCounts }: Snapshot & { id: string }) {
  return { status: 'ready' as const, snapshotId: id, aggregate, surfaceCounts };
}
