import { isDeepStrictEqual } from 'node:util';
import { createCatId } from '@cat-cafe/shared';
import {
  abortDeferredCaptureSchema,
  bindDeferredCaptureReentrySchema,
  type MemoryPeopleDeferredCapturePort,
  rearmDeferredCaptureSchema,
  stageDeferredCaptureResultSchema,
  stageDeferredCaptureSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { DeferredPersonMemoryReceiptStore } from '../../../../memory/DeferredPersonMemoryReceiptStore.js';
import { deferredPersonMemoryOwnerRevision } from '../../../../memory/deferred-person-memory-owner-read.js';
import { currentPluginCallContext, type PluginCallContext } from '../../../carrier/plugin-call-context.js';
import type { createMemoryPeopleOpportunity } from './memory-people-opportunity.js';

export function createMemoryPeopleDeferredCapture(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  store: Pick<
    DeferredPersonMemoryReceiptStore,
    'stage' | 'get' | 'bindProcessorInvocation' | 'rearmWriteOpportunity' | 'hardForget'
  >;
  opportunity: Pick<ReturnType<typeof createMemoryPeopleOpportunity>, 'allowsDeferredAbsent' | 'deferredProof'>;
}): MemoryPeopleDeferredCapturePort {
  const { store, opportunity } = options;
  const staged = new WeakMap<PluginCallContext, { revision: string; proofRef?: string }>();
  async function authorize() {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const scope = caller?.memoryPeopleOpportunity;
    const request = caller?.memoryPeopleDeferredCapture;
    if (!caller || caller.catId === 'user' || scope?.kind !== 'defer' || !request)
      throw new Error('memory_people_deferred_capture_access_denied');
    await caller.assertCurrent();
    caller.assertWriteCurrent?.();
    options.assertActivation();
    return { caller, scope, request };
  }

  return {
    async bindDeferredCaptureReentry(input) {
      const { receiptId, claimId } = bindDeferredCaptureReentrySchema.parse(input);
      const { caller, scope } = await authorize();
      if (scope.reentryReceipt?.receiptId !== receiptId || scope.reentryReceipt.claimId !== claimId) return false;
      const result = await store.bindProcessorInvocation({
        ownerUserId: caller.userId,
        receiptId,
        claimId,
        processorCatId: createCatId(caller.catId),
        processingThreadId: caller.threadId,
        processingMessageId: scope.sourceMessageId,
        processorInvocationId: caller.invocationId,
        now: Date.now(),
      });
      return result.outcome === 'bound' || result.outcome === 'replayed';
    },
    async stageDeferredCapture(input) {
      const { clientRequestId, receipt, proofRef } = stageDeferredCaptureSchema.parse(input);
      const { caller, scope, request } = await authorize();
      const { originMessageRef, normalizedSubject, registryBinding, sourceCoordinates, sourceBundleDigest } = receipt;
      if (
        scope.reentryReceipt ||
        clientRequestId !== scope.clientRequestId ||
        receipt.receiptId !== scope.receiptId ||
        receipt.ownerUserId !== caller.userId ||
        receipt.requesterCatId !== caller.catId ||
        receipt.invocationId !== caller.invocationId ||
        originMessageRef?.threadId !== caller.threadId ||
        originMessageRef.messageId !== scope.sourceMessageId ||
        receipt.subject !== request.subject ||
        !normalizedSubject ||
        !registryBinding ||
        !sourceCoordinates ||
        !sourceBundleDigest ||
        (receipt.state !== 'deferred' && receipt.state !== 'awaiting_confirmation')
      )
        return { outcome: 'conflict' };
      const coordinates = sourceCoordinates
        .map((source) =>
          JSON.stringify(
            source.kind === 'message'
              ? [source.kind, source.sourceRef.messageId]
              : [
                  source.kind,
                  source.sourceRef.messageId,
                  source.attachmentLocator,
                  source.confirmationSourceRef?.messageId,
                ],
          ),
        )
        .sort();
      const requested = request.sources
        .map((source) =>
          JSON.stringify(
            source.kind === 'message'
              ? [source.kind, source.messageId]
              : [source.kind, source.messageId, source.attachmentLocator, source.confirmationMessageId],
          ),
        )
        .sort();
      if (!isDeepStrictEqual(coordinates, requested)) return { outcome: 'conflict' };
      const grant = proofRef ? opportunity.deferredProof(caller, receipt.receiptId, proofRef) : undefined;
      if (
        grant
          ? grant.invalidated ||
            receipt.createdAt !== grant.recordedAt ||
            !isDeepStrictEqual(receipt.writeOpportunityLineage, grant.lineage) ||
            !isDeepStrictEqual(receipt.writeOpportunityReceipt, grant.receipt)
          : proofRef !== undefined ||
            !opportunity.allowsDeferredAbsent(caller) ||
            receipt.writeOpportunityLineage !== undefined ||
            receipt.writeOpportunityReceipt !== undefined
      )
        return { outcome: 'conflict' };

      const result = await store.stage({
        receiptId: receipt.receiptId,
        ownerUserId: caller.userId,
        requesterCatId: createCatId(caller.catId),
        invocationId: caller.invocationId,
        originMessageRef,
        subject: request.subject,
        normalizedSubject,
        registryBinding,
        sourceCoordinates,
        sourceBundleDigest,
        dedupeHash: receipt.dedupeHash,
        ready: receipt.state === 'deferred',
        createdAt: receipt.createdAt,
        ...(grant ? { writeOpportunityLineage: grant.lineage, writeOpportunityReceipt: grant.receipt } : {}),
      });
      if (result.outcome === 'created')
        staged.set(caller, { revision: deferredPersonMemoryOwnerRevision(result.receipt), proofRef });
      if (result.outcome === 'conflict' && grant) {
        const current = await store.get(caller.userId, receipt.receiptId);
        const prior = current?.writeOpportunityReceipt;
        if (
          current &&
          prior &&
          current.receiptId === receipt.receiptId &&
          current.ownerUserId === receipt.ownerUserId &&
          current.requesterCatId === receipt.requesterCatId &&
          current.invocationId === receipt.invocationId &&
          current.subject === receipt.subject &&
          current.dedupeHash === receipt.dedupeHash &&
          current.sourceBundleDigest === receipt.sourceBundleDigest &&
          isDeepStrictEqual(current.originMessageRef, originMessageRef) &&
          isDeepStrictEqual(current.registryBinding, registryBinding) &&
          isDeepStrictEqual(current.writeOpportunityLineage, grant.lineage) &&
          prior.eligibleAt === current.createdAt + 1 &&
          prior.eligibleAt <= grant.receipt.eligibleAt &&
          isDeepStrictEqual(prior, { ...grant.receipt, eligibleAt: prior.eligibleAt })
        ) {
          await caller.assertCurrent();
          options.assertActivation();
          return stageDeferredCaptureResultSchema.parse({ outcome: 'replayed', receipt: current });
        }
      }
      return stageDeferredCaptureResultSchema.parse(result);
    },
    async rearmDeferredCapture(input) {
      const command = rearmDeferredCaptureSchema.parse(input);
      const { caller, scope } = await authorize();
      if (scope.reentryReceipt?.receiptId !== command.receiptId || scope.reentryReceipt.claimId !== command.claimId)
        return { outcome: 'conflict' };
      const grant = opportunity.deferredProof(caller, command.receiptId, command.proofRef);
      if (
        !grant ||
        grant.invalidated ||
        !isDeepStrictEqual(command.writeOpportunityLineage, grant.lineage) ||
        !isDeepStrictEqual(command.writeOpportunityReceipt, grant.receipt)
      )
        return { outcome: 'conflict' };
      const result = await store.rearmWriteOpportunity({
        ownerUserId: caller.userId,
        receiptId: command.receiptId,
        claimId: command.claimId,
        processorCatId: createCatId(caller.catId),
        processingThreadId: caller.threadId,
        processorInvocationId: caller.invocationId,
        dedupeHash: command.dedupeHash,
        writeOpportunityLineage: grant.lineage,
        writeOpportunityReceipt: grant.receipt,
        now: grant.recordedAt,
      });
      if (result.outcome === 'rearmed')
        staged.set(caller, { revision: deferredPersonMemoryOwnerRevision(result.receipt), proofRef: command.proofRef });
      return stageDeferredCaptureResultSchema.parse(result);
    },
    async abortDeferredCapture(input) {
      const command = abortDeferredCaptureSchema.parse(input);
      const { caller, scope } = await authorize();
      const effect = staged.get(caller);
      if (
        !effect ||
        command.receiptId !== scope.receiptId ||
        command.clientRequestId !== scope.clientRequestId ||
        command.proofRef !== effect.proofRef ||
        command.expectedRevision !== effect.revision
      )
        return;
      await store.hardForget(caller.userId, command.receiptId, command.expectedRevision);
    },
  };
}
