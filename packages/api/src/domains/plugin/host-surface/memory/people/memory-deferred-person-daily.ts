import { addAbortListener } from 'node:events';
import type { CatId, DeferredPersonMemoryReceipt, WriteOpportunityReentryCarrierV1 } from '@cat-cafe/shared';
import {
  DEFERRED_PERSON_DAILY_BATCH_LIMIT,
  DEFERRED_PERSON_DAILY_CLAIM_LEASE_MS,
  deferredPersonDailyBindSchema,
  deferredPersonDailyClaimRefSchema,
  deferredPersonDailyClaimSchema,
  deferredPersonDailyDeliverSchema,
  deferredPersonDailyListSchema,
  deferredPersonDailyOccurrenceSchema,
  deferredPersonDailyReceiptSchema,
  getDeferredPersonDailySlot,
  type MemoryDeferredPersonDailyPort,
} from '@clowder-ai/plugin-memory-contract/people';
import { createModuleLogger } from '../../../../../infrastructure/logger.js';
import type { ActorRole, CostTier, DeliverOpts } from '../../../../../infrastructure/scheduler/types.js';
import { messageFrom } from '../../../../cats/services/stores/message-from.js';
import type { DeferredPersonMemoryReceiptStore } from '../../../../memory/DeferredPersonMemoryReceiptStore.js';
import {
  type DeferredPersonMemoryReentryDeps,
  prepareDeferredPersonMemoryWriteOpportunityReentry,
} from '../../../../memory/DeferredPersonMemoryReentryService.js';
import { memoryOperationsThreadId } from '../../../../memory/MemoryOperationsThread.js';
import { resolveHouseholdTimeZone } from '../../../../memory/SessionReflectionProducer.js';
import {
  preflightRoutingDispatch,
  type RoutingDispatchPreflightPort,
} from '../../../../routing-context/RoutingDispatchPreflightPort.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';
import { currentPluginScheduleContext } from '../../../carrier/plugin-schedule-context.js';
import {
  DEFERRED_PERSON_DAILY_CONTRIBUTION_ID,
  type DeferredPersonDailyDay,
} from './memory-deferred-person-daily-clock.js';

const log = createModuleLogger('memory-deferred-person-daily');

type Schedule = NonNullable<ReturnType<typeof currentPluginScheduleContext>>;
type Claim = Parameters<MemoryDeferredPersonDailyPort['releaseClaim']>[0];
type Pending = { claim: Claim; reentry?: WriteOpportunityReentryCarrierV1; releasing?: Promise<boolean> };
type Processor = { catId: CatId; threadId: string };
type Delivery = {
  signature: string;
  result: Promise<{ messageId: string }>;
  boundByReceiptId: ReadonlyMap<string, string>;
};
type Occurrence = {
  scope: Schedule;
  at: number;
  opened?: Promise<boolean>;
  ready?: Promise<readonly DeferredPersonMemoryReceipt[]>;
  candidates: Map<string, DeferredPersonMemoryReceipt>;
  processor?: Processor;
  pending: Map<string, Pending>;
  delivery?: Delivery;
};

export function createMemoryDeferredPersonDailyPort(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  ownerUserId: string;
  householdTimeZone?: string;
  receiptStore: Pick<
    DeferredPersonMemoryReceiptStore,
    'get' | 'listReady' | 'claim' | 'release' | 'bindProcessingMessage' | 'expireClaim' | 'hardForget'
  >;
  messageStore: DeferredPersonMemoryReentryDeps['messageStore'];
  writeOpportunityTerminalLedger?: DeferredPersonMemoryReentryDeps['writeOpportunityTerminalLedger'];
  writeOpportunityDeliveryStore?: DeferredPersonMemoryReentryDeps['writeOpportunityDeliveryStore'];
  resolveActor(role: ActorRole, costTier: CostTier, eligible: (catId: string) => boolean): string | null;
  isActorEligible(catId: string): boolean;
  ensureSystemThread(): Promise<string>;
  routingDispatchPreflight: RoutingDispatchPreflightPort;
  deliver(options: DeliverOpts): Promise<string>;
  claimLocalDay(day: DeferredPersonDailyDay): Promise<boolean>;
  now?: () => number;
}): MemoryDeferredPersonDailyPort {
  const { ownerUserId, messageStore, receiptStore } = options;
  const timeZone = resolveHouseholdTimeZone(options.householdTimeZone);
  const now = options.now ?? Date.now;
  const occurrences = new WeakMap<Schedule, Occurrence>();

  function assertActive(scope: Schedule) {
    options.assertActivation();
    scope.signal.throwIfAborted();
  }

  async function release(state: Occurrence, claim: Claim) {
    const pending = state.pending.get(claim.receiptId);
    if (pending?.claim.claimId !== claim.claimId) return;
    pending.releasing ??= receiptStore.release(ownerUserId, claim.receiptId, claim.claimId, now());
    await pending.releasing;
    state.pending.delete(claim.receiptId);
  }

  function occurrence(cleanup = false) {
    const scope = currentPluginScheduleContext(options.pluginInstanceId);
    if (
      !scope ||
      scope.contributionId !== DEFERRED_PERSON_DAILY_CONTRIBUTION_ID ||
      currentPluginCallContext(options.pluginInstanceId)
    ) {
      throw new Error('memory_deferred_person_daily_access_denied');
    }
    if (!cleanup) assertActive(scope);
    let state = occurrences.get(scope);
    if (!state) {
      const scheduled =
        scope.scheduledAt ?? (scope.occurrenceId.startsWith('cron:') ? scope.occurrenceId.slice('cron:'.length) : '');
      const scheduledAt = Date.parse(scheduled);
      state = {
        scope,
        at: Number.isFinite(scheduledAt) ? scheduledAt : now(),
        pending: new Map(),
        candidates: new Map(),
      };
      occurrences.set(scope, state);
      const tracked = state;
      addAbortListener(scope.signal, () => {
        // An already-admitted scheduler envelope must keep its exact claim binding.
        void Promise.resolve(tracked.delivery?.result)
          .catch(() => undefined)
          .then(() => releasePending(tracked));
      });
    }
    return state;
  }

  async function releasePending(state: Occurrence) {
    const settled = await Promise.allSettled([...state.pending.values()].map(({ claim }) => release(state, claim)));
    if (settled.some(({ status }) => status === 'rejected')) log.warn('Failed to release a deferred daily claim');
  }

  async function opened() {
    const state = occurrence();
    if (!(await state.opened)) throw new Error('memory_deferred_person_daily_not_open');
    assertActive(state.scope);
    return state;
  }

  async function currentClaim(state: Occurrence, claim: Claim) {
    const processor = state.processor;
    if (!processor || state.pending.get(claim.receiptId)?.claim.claimId !== claim.claimId) return null;
    const receipt = await receiptStore.get(ownerUserId, claim.receiptId);
    if (
      receipt?.ownerUserId !== ownerUserId ||
      receipt.state !== 'claimed' ||
      receipt.claimId !== claim.claimId ||
      receipt.processorCatId !== processor.catId ||
      receipt.processingThreadId !== processor.threadId ||
      (receipt.claimUntil ?? 0) <= now()
    )
      return null;
    return receipt;
  }

  async function assertSchedulerDelivery(messageId: string, threadId: string, content: string) {
    const message = await messageStore.getById(messageId);
    const author = message && messageFrom(message);
    if (
      !message ||
      message.id !== messageId ||
      message.userId !== ownerUserId ||
      message.threadId !== threadId ||
      message.content !== content ||
      author?.kind !== 'system' ||
      author.service !== 'scheduler' ||
      message.source?.connector !== 'scheduler' ||
      message.deletedAt ||
      message._tombstone
    )
      throw new Error('memory_deferred_person_daily_delivery_unconfirmed');
  }

  async function deliverAndBind(
    state: Occurrence,
    processor: Processor,
    input: Parameters<MemoryDeferredPersonDailyPort['deliver']>[0],
    boundByReceiptId: Map<string, string>,
  ) {
    const { claims, content } = input;
    const receipts = await Promise.all(claims.map((claim) => currentClaim(state, claim)));
    if (
      receipts.some(
        (receipt, index) =>
          !receipt || (receipt.writeOpportunityLineage && !state.pending.get(claims[index]?.receiptId)?.reentry),
      )
    )
      throw new Error('memory_deferred_person_daily_binding_changed');
    const writeOpportunityReentries = claims.flatMap(({ receiptId }) => state.pending.get(receiptId)?.reentry ?? []);
    assertActive(state.scope);
    if (!options.isActorEligible(processor.catId)) throw new Error('memory_deferred_person_daily_processor_changed');
    const messageId = await options.deliver({
      threadId: processor.threadId,
      content,
      userId: ownerUserId,
      targetCatId: processor.catId,
      sourceCategory: 'scheduled',
      idempotencyKey: `deferred-person-memory:${claims.map(({ claimId }) => claimId).join(',')}`,
      ...(writeOpportunityReentries.length ? { extra: { writeOpportunityReentries } } : {}),
    });
    await assertSchedulerDelivery(messageId, processor.threadId, content);

    for (const claim of claims) {
      const bound = await receiptStore.bindProcessingMessage({
        ...claim,
        ownerUserId,
        processorCatId: processor.catId,
        processingThreadId: processor.threadId,
        processingMessageId: messageId,
        now: now(),
      });
      if (bound.outcome !== 'bound' && bound.outcome !== 'replayed') {
        throw new Error('memory_deferred_person_daily_receipt_binding_failed');
      }
    }
    for (const claim of claims) {
      boundByReceiptId.set(claim.receiptId, claim.claimId);
      state.pending.delete(claim.receiptId);
    }
    return { messageId };
  }

  return {
    async scheduleScope() {
      const { at } = occurrence();
      const current = now();
      return { ownerUserId, timeZone, now: current, ...(at !== current ? { scheduledAt: at } : {}) };
    },

    async openDailyOccurrence(input) {
      const { localDay } = deferredPersonDailyOccurrenceSchema.parse(input);
      const state = occurrence();
      if (getDeferredPersonDailySlot(state.at, timeZone) !== localDay) return false;
      state.opened ??= options.claimLocalDay({
        ownerUserId,
        localDay,
        windowStartMs: Math.floor(state.at / 60_000) * 60_000,
        occurrenceId: state.scope.occurrenceId,
      });
      const acquired = await state.opened;
      assertActive(state.scope);
      return acquired;
    },

    async listReady(input) {
      deferredPersonDailyListSchema.parse(input);
      const state = await opened();
      state.ready ??= receiptStore.listReady(ownerUserId, DEFERRED_PERSON_DAILY_BATCH_LIMIT, now()).then((rows) => {
        const eligible = rows
          .filter((receipt) => receipt.ownerUserId === ownerUserId)
          .slice(0, DEFERRED_PERSON_DAILY_BATCH_LIMIT);
        eligible.forEach((receipt) => {
          state.candidates.set(receipt.receiptId, receipt);
        });
        return eligible;
      });
      const result = await state.ready;
      assertActive(state.scope);
      return result;
    },

    async expireClaim(input) {
      const claim = deferredPersonDailyClaimRefSchema.parse(input);
      const state = await opened();
      const candidate = state.candidates.get(claim.receiptId);
      const at = now();
      if (
        candidate?.state !== 'claimed' ||
        candidate.claimId !== claim.claimId ||
        (candidate.claimUntil ?? Number.POSITIVE_INFINITY) > at
      )
        return;
      await receiptStore.expireClaim({ ...claim, ownerUserId, now: at });
    },

    async admitProcessor() {
      const state = await opened();
      if (state.processor) return state.processor;
      const assigned = state.scope.assignedCatId;
      const catId = (
        assigned === undefined ? options.resolveActor('memory-curator', 'cheap', options.isActorEligible) : assigned
      ) as CatId | null;
      if (!catId || !options.isActorEligible(catId)) return null;
      const routing = await preflightRoutingDispatch(options.routingDispatchPreflight, {
        ownerId: ownerUserId,
        targetCatIds: [catId],
      });
      const route = routing.targets[0];
      if (route?.targetCatId !== catId || route.disposition !== 'allowed') return null;
      assertActive(state.scope);
      const threadId = await options.ensureSystemThread();
      assertActive(state.scope);
      if (!options.isActorEligible(catId) || threadId !== memoryOperationsThreadId(ownerUserId)) return null;
      state.processor = { catId, threadId };
      return state.processor;
    },

    async readReceipt(input) {
      const { receiptId } = deferredPersonDailyReceiptSchema.parse(input);
      const state = await opened();
      if (!state.processor || !state.candidates.has(receiptId)) return null;
      const receipt = await receiptStore.get(ownerUserId, receiptId);
      assertActive(state.scope);
      return receipt?.ownerUserId === ownerUserId ? receipt : null;
    },

    async claimReceipt(input) {
      const { receiptId, claimId } = deferredPersonDailyClaimSchema.parse(input);
      const state = await opened();
      const processor = state.processor;
      if (
        !processor ||
        state.candidates.get(receiptId)?.state !== 'deferred' ||
        state.pending.has(receiptId) ||
        !options.isActorEligible(processor.catId)
      )
        return null;
      const receipt = await receiptStore.get(ownerUserId, receiptId);
      if (receipt?.ownerUserId !== ownerUserId || receipt.state !== 'deferred') return null;
      assertActive(state.scope);
      const result = await receiptStore.claim({
        ownerUserId,
        receiptId,
        claimId,
        leaseMs: DEFERRED_PERSON_DAILY_CLAIM_LEASE_MS,
        now: now(),
        processorCatId: processor.catId,
        processingThreadId: processor.threadId,
      });
      if (result.outcome !== 'claimed') return null;
      state.pending.set(receiptId, { claim: { receiptId, claimId } });
      try {
        assertActive(state.scope);
      } catch (error) {
        await release(state, { receiptId, claimId });
        throw error;
      }
      return result.receipt;
    },

    async prepareReentry(input) {
      const claim = deferredPersonDailyClaimRefSchema.parse(input);
      const state = await opened();
      const processor = state.processor;
      const receipt = await currentClaim(state, claim);
      if (!processor || !receipt) return 'retry_later';
      if (!receipt.writeOpportunityLineage) return 'prepared';
      assertActive(state.scope);
      const result = await prepareDeferredPersonMemoryWriteOpportunityReentry(
        receipt,
        options,
        now(),
        processor.catId,
        processor.threadId,
      );
      if (result === 'terminal') state.pending.delete(claim.receiptId);
      if (typeof result === 'string') return result;
      const pending = state.pending.get(claim.receiptId);
      if (!pending) return 'retry_later';
      pending.reentry = result;
      return 'prepared';
    },

    async releaseClaim(input) {
      const claim = deferredPersonDailyClaimRefSchema.parse(input);
      const state = occurrence(true);
      await state.delivery?.result.catch(() => undefined);
      await release(state, claim);
    },

    async deliver(input) {
      const batch = deferredPersonDailyDeliverSchema.parse(input);
      const state = await opened();
      const processor = state.processor;
      if (
        !processor ||
        new Set(batch.claims.map(({ receiptId }) => receiptId)).size !== batch.claims.length ||
        new Set(batch.claims.map(({ claimId }) => claimId)).size !== batch.claims.length
      ) {
        throw new Error('memory_deferred_person_daily_batch_invalid');
      }
      const signature = JSON.stringify(batch);
      if (state.delivery) {
        if (state.delivery.signature !== signature) throw new Error('memory_deferred_person_daily_batch_changed');
        return state.delivery.result;
      }
      const boundByReceiptId = new Map<string, string>();
      const result = deliverAndBind(state, processor, batch, boundByReceiptId);
      state.delivery = { signature, result, boundByReceiptId };
      return result;
    },

    async bindProcessingMessage(input) {
      const { receiptId, claimId, messageId } = deferredPersonDailyBindSchema.parse(input);
      const state = await opened();
      const delivery = state.delivery;
      return Boolean(
        delivery &&
          (await delivery.result).messageId === messageId &&
          delivery.boundByReceiptId.get(receiptId) === claimId,
      );
    },
  };
}
