import {
  cueInvocationDeliveryReceiptSchema,
  cueInvocationOutputSchemas,
  cueNativeProfileOpeningReceiptSchema,
} from '@clowder-ai/plugin-memory-contract/cue';
import { ContextSourceWorkBudget } from '../../../../memory/cue/ContextSourceWorkBudget.js';
import type {
  MemoryCueInvocationPromptResolution,
  MemoryCueInvocationPromptResolver,
} from '../../../../memory/cue/MemoryCueInvocationPromptService.js';
import type { MemoryCueDeliveryReceipt } from '../../../../memory/cue/MemoryCuePlaneService.js';
import { type MemoryPluginHost, MemoryProviderCallError } from '../memory-plugin-host.js';
import type { MemoryCueInvocationSources, NativeCueInvocationScope } from './memory-cue-invocation.js';

const EMPTY_RESOLUTION: MemoryCueInvocationPromptResolution = {
  promptSegment: '',
  admittedOpportunityIds: [],
  omittedOpportunityIds: [],
  deliveryReceipts: [],
  presentationEnvelopes: [],
};

export function createMemoryCueInvocationProvider(options: {
  provider: Pick<MemoryPluginHost, 'attempt'>;
  recordOmission: MemoryCueInvocationSources['recordOmission'];
}): MemoryCueInvocationPromptResolver {
  function dispatch(
    admission: NativeCueInvocationScope,
    identity: { userId: string; threadId: string; invocationId: string; catId: string },
  ) {
    return options.provider.attempt(
      { operation: `cue.invocation.${admission.phase}`, input: {} },
      {
        ...identity,
        memoryCueInvocation: admission,
        assertCurrent: async () => admission.signal?.throwIfAborted(),
      },
      admission.signal,
    );
  }

  return {
    async recordProfileOpeningObserved(delivery) {
      const receipt = cueNativeProfileOpeningReceiptSchema.parse(delivery);
      const { scope } = receipt;
      const outcome = await dispatch(
        { phase: 'presented', origin: 'profile_opening', receipt },
        {
          userId: scope.ownerUserId,
          threadId: scope.threadId,
          invocationId: scope.invocationId,
          catId: receipt.consumerCatId,
        },
      );
      if (outcome.status === 'failed') {
        if (outcome.effect === 'not_started') return;
        throw new MemoryProviderCallError(outcome.effect);
      }
      cueInvocationOutputSchemas['cue.invocation.presented'].parse(outcome.value);
    },
    async resolve(input): Promise<MemoryCueInvocationPromptResolution> {
      const { serverScope, consumerCatId, signal } = input;
      const identity = {
        userId: serverScope.ownerUserId,
        threadId: serverScope.threadId,
        invocationId: serverScope.invocationId,
        catId: consumerCatId,
      };
      const budget = input.contextSourceBudget ?? new ContextSourceWorkBudget();
      const outcome = await dispatch(
        { phase: 'resolve', now: input.now, seeds: input.seeds, budget, signal },
        identity,
      );
      if (outcome.status === 'failed') {
        if (outcome.effect === 'not_started') return EMPTY_RESOLUTION;
        throw new MemoryProviderCallError(outcome.effect);
      }
      const resolution = cueInvocationOutputSchemas['cue.invocation.resolve'].parse(outcome.value);

      return {
        ...resolution,
        presentationEnvelopes: resolution.presentationEnvelopes.map(({ validateSource, ...envelope }) => {
          if (!validateSource) return envelope;
          const { receipt } = envelope;
          let invalid = false;
          return {
            ...envelope,
            recordOmission: (reason) => options.recordOmission(receipt.event.opportunityId, reason),
            async validateCurrent() {
              if (invalid) return false;
              const result = await dispatch({ phase: 'validate', receipt, budget, signal }, identity);
              const parsed = cueInvocationOutputSchemas['cue.invocation.validate'].safeParse(
                result.status === 'failed' ? undefined : result.value,
              );
              invalid = !parsed.success || !parsed.data.current;
              return !invalid;
            },
          };
        }),
      };
    },
    async recordPresented(receipts, confirmation) {
      const first: MemoryCueDeliveryReceipt | undefined = receipts[0];
      const catId = first?.event.consumerCatId;
      if (!first || !catId) return;
      const { scope } = first.event;
      if (
        receipts.some(
          ({ event }) =>
            event.scope.ownerUserId !== scope.ownerUserId ||
            event.scope.threadId !== scope.threadId ||
            event.scope.invocationId !== scope.invocationId ||
            event.consumerCatId !== catId,
        )
      )
        throw new Error('memory_cue_delivery_scope_changed');
      const outcome = await dispatch(
        { phase: 'presented', receipts: cueInvocationDeliveryReceiptSchema.array().parse(receipts), confirmation },
        {
          userId: scope.ownerUserId,
          threadId: scope.threadId,
          invocationId: scope.invocationId,
          catId,
        },
      );
      if (outcome.status === 'failed') {
        if (outcome.effect === 'not_started') return false;
        throw new MemoryProviderCallError(outcome.effect);
      }
      cueInvocationOutputSchemas['cue.invocation.presented'].parse(outcome.value);
      return true;
    },
  };
}
