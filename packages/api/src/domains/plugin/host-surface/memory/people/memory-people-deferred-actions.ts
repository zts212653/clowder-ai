import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { deferredPersonMemoryReceiptSchema } from '@cat-cafe/shared';
import {
  type MemoryPeopleDeferredActionsPort,
  ownerDeferredReceiptCommitSchema,
  ownerDeferredReceiptInvalidationSchema,
  ownerDeferredReceiptReadSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { Redis } from 'ioredis';
import { deferredPersonMemoryOwnerRevision } from '../../../../memory/deferred-person-memory-owner-read.js';
import {
  DEFERRED_RECEIPT_FORGET_LUA,
  DEFERRED_RECEIPT_OWNER_FORGET_PREPARE_LUA,
  DEFERRED_RECEIPT_WITHDRAW_LUA,
  DeferredPersonMemoryReceiptKeys as keys,
} from '../../../../memory/deferred-person-memory-redis-contract.js';
import { deferredReceiptLineageMarker } from '../../../../memory/people/person-memory-delta-lineage.js';
import type { WriteOpportunityDeliveryStore } from '../../../../memory/people/WriteOpportunityDeliveryStore.js';
import type { WriteOpportunityTerminalLedger } from '../../../../memory/people/WriteOpportunityTerminalLedger.js';
import { currentPluginCallContext, type PluginCallContext } from '../../../carrier/plugin-call-context.js';

export function deferredCallbackRequestId(
  caller: Pick<PluginCallContext, 'userId' | 'invocationId'>,
  action: 'withdraw' | 'forget',
  receiptId: string,
): string {
  const digest = createHash('sha256')
    .update([caller.userId, caller.invocationId, action, receiptId].join('\0'))
    .digest('hex');
  return `deferred_callback_${digest}`;
}

export function createMemoryPeopleDeferredActions(options: {
  pluginInstanceId: string;
  ownerUserId: string;
  redis: Pick<Redis, 'get' | 'eval'>;
  assertActivation(): void;
  terminalLedger?: Pick<WriteOpportunityTerminalLedger, 'recordInvalidated'>;
  deliveryStore?: Pick<WriteOpportunityDeliveryStore, 'purgeLineage'>;
}): MemoryPeopleDeferredActionsPort {
  const { redis, terminalLedger, deliveryStore } = options;
  const invalidated = new WeakMap<object, string>();

  async function authorize(receiptId: string, requestId?: string) {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const scope = caller?.memoryPeopleDeferredAction;
    if (
      !caller ||
      !scope ||
      scope.receiptId !== receiptId ||
      (requestId !== undefined && scope.requestId !== requestId)
    )
      throw new Error('memory_people_deferred_owner_access_denied');
    const owner = caller.userId;
    const authorized =
      caller.catId === 'user'
        ? owner === options.ownerUserId && caller.memoryPrivateOwnerAccess
        : scope.requestId === deferredCallbackRequestId(caller, scope.action, receiptId);
    if (!authorized) throw new Error('memory_people_deferred_owner_access_denied');
    await caller.assertCurrent();
    options.assertActivation();
    return { caller, scope, owner };
  }

  return {
    async readOwnerDeferredReceipt(input) {
      const { receiptId } = ownerDeferredReceiptReadSchema.parse(input);
      const { owner } = await authorize(receiptId);
      const raw = await redis.get(keys.receipt(owner, receiptId));
      await authorize(receiptId);
      return { raw, lineageInvalidationAvailable: Boolean(terminalLedger && deliveryStore) };
    },
    async invalidateOwnerDeferredReceipt(input) {
      const { receiptId, requestId, expectedRaw, reason } = ownerDeferredReceiptInvalidationSchema.parse(input);
      const { caller, scope, owner } = await authorize(receiptId, requestId);
      const raw = await redis.get(keys.receipt(owner, receiptId));
      if (raw !== expectedRaw) throw new Error('memory_people_deferred_receipt_changed');
      const record = deferredPersonMemoryReceiptSchema.parse(JSON.parse(expectedRaw));
      if (
        record.receiptId !== receiptId ||
        record.ownerUserId !== owner ||
        record.state !== 'withdrawn' ||
        (reason === 'source_forgotten'
          ? scope.action !== 'forget' || !record.ownerForget
          : scope.action !== 'withdraw' || record.ownerForget)
      )
        throw new Error('memory_people_deferred_receipt_scope_changed');
      if (record.writeOpportunityLineage) {
        if (!terminalLedger || !deliveryStore) throw new Error('memory_people_deferred_invalidation_unavailable');
        const { dedupeLineage } = record.writeOpportunityLineage;
        await authorize(receiptId, requestId);
        caller.assertWriteCurrent?.();
        await terminalLedger.recordInvalidated({ ownerUserId: owner, dedupeLineage, reason, recordedAt: Date.now() });
        await authorize(receiptId, requestId);
        caller.assertWriteCurrent?.();
        await deliveryStore.purgeLineage(owner, dedupeLineage);
      }
      invalidated.set(caller, expectedRaw);
    },
    async commitOwnerDeferredReceipt(input) {
      const request = ownerDeferredReceiptCommitSchema.parse(input);
      const { receiptId, requestId, expectedRaw, expectedRevision } = request;
      const { caller, scope, owner } = await authorize(receiptId, requestId);
      if (
        scope.expectedRevision !== expectedRevision ||
        (scope.action === 'withdraw') !== (request.kind === 'withdraw')
      )
        return 'CONFLICT';
      const current = deferredPersonMemoryReceiptSchema.parse(JSON.parse(expectedRaw));
      if (current.receiptId !== receiptId || current.ownerUserId !== owner) return 'NOT_AVAILABLE';
      if (current.state === 'proposed' && current.proposalId) return 'PROPOSAL_BOUND:' + current.proposalId;
      const receiptKey = keys.receipt(owner, receiptId);
      const ownerKey = keys.owner(receiptId);
      const readyKey = keys.ready(owner);
      const dedupeKey = keys.dedupe(owner, current.dedupeHash);
      const binding = current.registryBinding;
      const bindingKey = binding ? keys.binding(owner, binding.kind, binding.ref) : receiptKey;
      const hasBinding = binding ? '1' : '0';
      const marker = deferredReceiptLineageMarker(receiptId);

      let script: string;
      let redisKeys: string[];
      let args: string[];
      if (request.kind === 'finish_forget') {
        if (
          current.state !== 'withdrawn' ||
          current.ownerForget?.requestId !== request.ownerForgetRequestId ||
          (current.writeOpportunityLineage && invalidated.get(caller) !== expectedRaw)
        )
          return 'CONFLICT';
        script = DEFERRED_RECEIPT_FORGET_LUA;
        redisKeys = [receiptKey, ownerKey, readyKey, dedupeKey, receiptKey, bindingKey];
        args = [receiptId, hasBinding, '0', marker, expectedRaw, request.ownerForgetRequestId];
      } else {
        const priorOperation = current.ownerForget;
        const recoveringOwnRequest =
          priorOperation?.requestId === requestId && priorOperation.expectedRevision === expectedRevision;
        if (!recoveringOwnRequest && deferredPersonMemoryOwnerRevision(current) !== expectedRevision)
          return 'STALE_REVISION';
        if (request.kind === 'withdraw' && (priorOperation || current.state === 'not_actionable')) return 'CONFLICT';
        const next = request.updatedReceipt;
        const preparation = request.kind === 'prepare_forget';
        const expected = priorOperation
          ? current
          : {
              receiptId,
              ownerUserId: owner,
              requesterCatId: current.requesterCatId,
              dedupeHash: current.dedupeHash,
              state: 'withdrawn',
              retention: current.retention,
              createdAt: current.createdAt,
              updatedAt: next.updatedAt,
              ...(current.writeOpportunityLineage ? { writeOpportunityLineage: current.writeOpportunityLineage } : {}),
              ...(preparation ? { ownerForget: { requestId, expectedRevision } } : {}),
            };
        if (!isDeepStrictEqual(next, expected)) return 'CONFLICT';
        if (preparation) {
          if (!next.ownerForget || (current.writeOpportunityLineage && (!terminalLedger || !deliveryStore)))
            return 'CONFLICT';
          script = DEFERRED_RECEIPT_OWNER_FORGET_PREPARE_LUA;
          redisKeys = [receiptKey, ownerKey, readyKey, dedupeKey, bindingKey];
          args = [
            expectedRaw,
            JSON.stringify(next),
            receiptId,
            hasBinding,
            marker,
            next.ownerForget.requestId,
            next.ownerForget.expectedRevision,
            owner,
          ];
        } else {
          script = DEFERRED_RECEIPT_WITHDRAW_LUA;
          redisKeys = [receiptKey, readyKey, dedupeKey, bindingKey];
          args = [JSON.stringify(next), receiptId, hasBinding, marker, expectedRaw];
        }
      }

      await authorize(receiptId, requestId);
      caller.assertWriteCurrent?.();
      return String(await redis.eval(script, redisKeys.length, ...redisKeys, ...args));
    },
  };
}
