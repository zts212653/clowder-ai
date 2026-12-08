import { isDeepStrictEqual } from 'node:util';
import { recallOpportunityV1Schema } from '@cat-cafe/shared';
import {
  type CueInvocationDeliveryReceipt,
  type CueInvocationOmission,
  type CueInvocationScope,
  cueInvocationDeliveryReceiptSchema,
  cueInvocationOmissions,
  type MemoryCueInvocationPort,
} from '@clowder-ai/plugin-memory-contract/cue';
import { z } from 'zod';
import { memoryCueOpportunityId } from '../../../../cats/services/session/context/recall-opportunity-seed.js';
import { ContextSourceTimeout, type ContextSourceWorkBudget } from '../../../../memory/cue/ContextSourceWorkBudget.js';
import type {
  CreateMemoryCueDrillHandleInput,
  MemoryCueResolverRegistry,
} from '../../../../memory/cue/MemoryCueResolverRegistry.js';
import type { MemoryCueSourceReader } from '../../../../memory/cue/MemoryCueSourceReader.js';
import { getRecallOpportunityCatalogEntry } from '../../../../memory/cue/RecallOpportunityCatalog.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';

const omissionReason = z.enum(cueInvocationOmissions);

export type NativeCueInvocationScope = CueInvocationScope & {
  readonly signal?: AbortSignal;
  readonly budget?: ContextSourceWorkBudget;
};

export interface MemoryCueInvocationSources {
  resolvers: Pick<MemoryCueResolverRegistry, 'get'>;
  createDrillHandle(input: CreateMemoryCueDrillHandleInput): string;
  readSource: MemoryCueSourceReader['read'];
  validateContextSource(
    opportunityId: string,
    scope: CueInvocationDeliveryReceipt['event']['scope'],
    catId: string,
    now: number,
  ): Promise<boolean>;
  recordOmission(opportunityId: string, reason: CueInvocationOmission): void;
  markProviderCommitted(opportunityId: string, generationId: string): void;
}

export function createMemoryCueInvocationPort(
  options: MemoryCueInvocationSources & {
    pluginInstanceId: string;
    assertActivation(): void;
  },
): MemoryCueInvocationPort {
  const denied = () => new Error('memory_cue_invocation_access_denied');

  async function authorize() {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const admission = caller?.memoryCueInvocation;
    if (!caller || caller.catId === 'user' || !admission) throw denied();
    await caller.assertCurrent();
    admission.signal?.throwIfAborted();
    options.assertActivation();
    const scope = { ownerUserId: caller.userId, threadId: caller.threadId, invocationId: caller.invocationId };
    return { caller, admission, scope };
  }

  return {
    async dispatchScope() {
      const { admission, caller, scope } = await authorize();
      if (admission.phase === 'resolve')
        return { phase: 'resolve', now: admission.now, seeds: structuredClone(admission.seeds) };
      if (admission.phase === 'validate') return { phase: 'validate', receipt: structuredClone(admission.receipt) };
      if (admission.origin === 'profile_opening') {
        if (!isDeepStrictEqual(admission.receipt.scope, scope) || admission.receipt.consumerCatId !== caller.catId)
          throw denied();
        return { phase: 'presented', origin: 'profile_opening', receipt: structuredClone(admission.receipt) };
      }
      return {
        phase: 'presented',
        receipts: structuredClone(admission.receipts),
        confirmation: { ...admission.confirmation },
      };
    },
    async projectCueFamily({ opportunity: value, family, expiresAt, now, contextReserveMs }) {
      const { caller, admission, scope } = await authorize();
      const opportunity = recallOpportunityV1Schema.parse(value);
      if (
        admission.phase !== 'resolve' ||
        admission.now !== now ||
        opportunity.consumer !== 'agent_route' ||
        !isDeepStrictEqual(opportunity.scope, scope)
      )
        throw denied();
      const seed = admission.seeds.find(
        (candidate) => memoryCueOpportunityId(candidate, scope, caller.catId) === opportunity.opportunityId,
      );
      if (
        !seed ||
        seed.kind !== opportunity.kind ||
        seed.producer !== opportunity.producer ||
        seed.occurredAt !== opportunity.occurredAt ||
        !isDeepStrictEqual(seed.payload, opportunity.payload)
      )
        throw denied();
      const entry = getRecallOpportunityCatalogEntry(opportunity);
      const contextSource = seed.kind === 'fresh_context_sources' || seed.kind === 'authorized_task_sources';
      const budget = contextSource ? admission.budget : undefined;
      if (
        !entry.resolverFamilies.includes(family) ||
        expiresAt !== opportunity.occurredAt + entry.expiresAfterMs ||
        now >= expiresAt ||
        (contextSource ? contextReserveMs !== 200 || !budget : contextReserveMs !== undefined)
      )
        throw denied();

      const omissions: CueInvocationOmission[] = [];
      const run = (signal?: AbortSignal) =>
        options.resolvers.get(family).resolve(opportunity, {
          now,
          expiresAt,
          consumerCatId: caller.catId,
          signal: signal ?? admission.signal,
          createDrillHandle: options.createDrillHandle,
          recordOmission: (reason) => omissions.push(reason),
        });
      const projected = await (budget ? budget.run(run, 200, admission.signal) : run()).catch((error: unknown) => {
        admission.signal?.throwIfAborted();
        omissions.push(error instanceof ContextSourceTimeout ? 'timeout' : 'source_unavailable');
        return [];
      });
      await caller.assertCurrent();
      options.assertActivation();
      return { cues: projected, omissions };
    },
    async validateCueSource({ receipt: value }) {
      const { caller, admission, scope } = await authorize();
      const { event } = cueInvocationDeliveryReceiptSchema.parse(value);
      if (admission.phase !== 'validate' || !admission.budget || !isDeepStrictEqual(value, admission.receipt))
        throw denied();
      const { opportunityId, resolverFamily, sourceAnchor, sourceRevision } = event;
      try {
        return await admission.budget.run(
          async (signal) => {
            if (!(await options.validateContextSource(opportunityId, scope, caller.catId, Date.now())))
              return { status: 'omitted', reason: 'scope_revoked' };
            signal.throwIfAborted();
            const source = await options.readSource({
              opportunityId,
              family: resolverFamily === 'profile' ? 'profile' : 'evidence',
              anchor: sourceAnchor,
              expectedRevision: sourceRevision,
              scope,
              consumerCatId: caller.catId,
            });
            signal.throwIfAborted();
            return source.status === 'ok'
              ? { status: 'ready' }
              : { status: 'omitted', reason: source.invalidationReason ?? 'source_unavailable' };
          },
          0,
          admission.signal,
        );
      } catch {
        return { status: 'omitted', reason: 'timeout' };
      }
    },
    async recordCueOmission({ opportunityId, reason }) {
      const { admission, scope, caller } = await authorize();
      const allowed =
        admission.phase === 'resolve'
          ? admission.seeds.some((seed) => memoryCueOpportunityId(seed, scope, caller.catId) === opportunityId)
          : admission.phase === 'validate' && admission.receipt.event.opportunityId === opportunityId;
      if (!allowed) throw denied();
      options.recordOmission(opportunityId, omissionReason.parse(reason));
    },
    async commitCueContexts({ opportunityIds, generationId }) {
      const { admission } = await authorize();
      if (
        admission.phase !== 'presented' ||
        admission.origin === 'profile_opening' ||
        admission.confirmation.generationId !== generationId ||
        !isDeepStrictEqual(opportunityIds, [
          ...new Set(admission.receipts.map((receipt) => receipt.event.opportunityId)),
        ])
      )
        throw denied();
      for (const opportunityId of opportunityIds) options.markProviderCommitted(opportunityId, generationId);
    },
  };
}
