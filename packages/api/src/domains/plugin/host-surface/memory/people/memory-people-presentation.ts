import { randomUUID } from 'node:crypto';
import {
  type AsrPersonMemoryDynamicSceneEntryV1,
  asrPersonMemoryDynamicSceneEntryV1Schema,
  createCatId,
  projectDeliveredWriteOpportunityRecord,
} from '@cat-cafe/shared';
import { supportsWriteOpportunityPresentationHandshake } from '../../../../cats/services/agents/invocation/context-continuity.js';
import type { DeliveredLifecyclePresentation } from '../../../../cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js';
import type { BoundAsrPersonMemoryScene } from '../../../../cats/services/agents/invocation/lifecycle/turn-source-signals.js';
import type { AgentMessage, ContextContinuityHandshake } from '../../../../cats/services/types.js';
import {
  MemoryContractTrialTelemetrySink,
  type MemoryContractTrialTraceSink,
} from '../../../../memory/people/AsrPersonMemoryContractTrialTelemetry.js';
import type { WriteOpportunityDeliveryStore } from '../../../../memory/people/WriteOpportunityDeliveryStore.js';
import { holdWriteOpportunityDelivery } from '../../../../memory/people/WriteOpportunityDispositionBinding.js';
import type { WriteOpportunityTerminalLedger } from '../../../../memory/people/WriteOpportunityTerminalLedger.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';
import type {
  ProviderPresentationObservation,
  ProviderPresentationScope,
} from '../../../declared/lifecycle/lifecycle-provider-presentation.js';

type Slot = {
  readonly slotRef: string;
  readonly scene: AsrPersonMemoryDynamicSceneEntryV1;
  readonly source: BoundAsrPersonMemoryScene['source'];
};

class AsrPresentationAttempt {
  readonly slots: ReadonlyMap<string, Slot>;
  readonly now = Date.now();
  readonly presentationSupported: boolean;
  readonly continuityDispositionRef: string;
  contributor?: { readonly pluginInstanceId: string; readonly contributionId: string };

  constructor(
    readonly scope: ProviderPresentationScope,
    continuity: ContextContinuityHandshake,
    candidates: readonly BoundAsrPersonMemoryScene[],
  ) {
    this.presentationSupported = supportsWriteOpportunityPresentationHandshake(continuity);
    this.continuityDispositionRef = continuity.disposition.evidenceRef;
    this.slots = new Map(
      candidates.flatMap(({ scene, source }) => {
        if (
          source.authorUserId !== scope.ownerUserId ||
          (source.presentationThreadId ?? source.threadId) !== scope.threadId
        )
          return [];
        const parsed = asrPersonMemoryDynamicSceneEntryV1Schema.safeParse(scene);
        if (!parsed.success) return [];
        const { opportunity } = parsed.data;
        if (
          opportunity.scope.ownerUserId !== scope.ownerUserId ||
          opportunity.scope.threadId !== scope.threadId ||
          opportunity.consumer.catId !== scope.catId
        )
          return [];
        const slotRef = randomUUID();
        return [[slotRef, { slotRef, scene: parsed.data, source }]] as const;
      }),
    );
  }

  atTime(slotRef: string, occurredAt: number) {
    const slot = this.slots.get(slotRef);
    if (!slot) return;
    const { eligibleAt, expiresAt } = slot.scene.opportunity;
    return occurredAt >= eligibleAt && occurredAt < expiresAt ? slot : undefined;
  }
}

type PresentationAuthority = {
  readonly terminalLedger?: WriteOpportunityTerminalLedger;
  readonly deliveryStore?: WriteOpportunityDeliveryStore;
  readonly trace?: MemoryContractTrialTraceSink;
};

/** Invocation-local facts consumed by the installed Memory contributor and its exact native carrier. */
export function createMemoryAsrPersonMemoryPresentation(options: {
  readonly candidates: readonly BoundAsrPersonMemoryScene[];
  readonly trace?: MemoryContractTrialTraceSink;
}) {
  const issued = new WeakSet<AsrPresentationAttempt>();
  const trace = options.trace ?? new MemoryContractTrialTelemetrySink();
  const attemptFor = ({ prepared }: DeliveredLifecyclePresentation) => {
    const attempt = prepared.sourceFacts;
    if (
      attempt instanceof AsrPresentationAttempt &&
      issued.has(attempt) &&
      attempt.contributor?.pluginInstanceId === prepared.binding.pluginInstanceId &&
      attempt.contributor.contributionId === prepared.binding.contributionId
    )
      return attempt;
  };

  const slotForOffer = (receipt: DeliveredLifecyclePresentation) => {
    const { opaqueRef, prepared } = receipt;
    const slot = attemptFor(receipt)?.slots.get(opaqueRef);
    const offered = prepared.plan.offers.find((candidate) => candidate.opaqueRef === opaqueRef);
    if (!slot || !offered) return;
    const { opportunity } = slot.scene;
    if (
      offered.validFrom === opportunity.eligibleAt &&
      offered.expiresAt === opportunity.expiresAt &&
      offered.envelope.admission.opportunityId === opportunity.opportunityId &&
      offered.envelope.admission.dedupeKey === `${opportunity.dedupeLineage}:${opportunity.generation}`
    )
      return slot;
  };

  return {
    sourceFacts(scope: ProviderPresentationScope, continuity: ContextContinuityHandshake) {
      const attempt = new AsrPresentationAttempt(scope, continuity, options.candidates);
      issued.add(attempt);
      return attempt;
    },
    validateOffer(receipt: DeliveredLifecyclePresentation) {
      if (!attemptFor(receipt)) return true;
      return Boolean(slotForOffer(receipt));
    },
    describeOffer(receipt: DeliveredLifecyclePresentation) {
      const slot = slotForOffer(receipt);
      if (slot)
        return {
          kind: 'person_memory' as const,
          sourceRefs: [{ owner: 'message' as const, ref: `${slot.source.threadId}:${slot.source.sourceMessageId}` }],
        };
    },
    holdDelivery(receipts: readonly DeliveredLifecyclePresentation[], signal: AbortSignal) {
      const refs = receipts.flatMap((receipt) => {
        const slot = slotForOffer(receipt);
        if (!slot) return [];
        const { opportunityId, dedupeLineage, generation } = slot.scene.opportunity;
        return [{ opportunityId, dedupeLineage, generation }];
      });
      if (refs.length === 0) return;
      const { ownerUserId, invocationId } = receipts[0].prepared.scope;
      return holdWriteOpportunityDelivery({ ownerUserId, invocationId, refs, signal });
    },
    async onSettled(input: {
      readonly delivered: readonly DeliveredLifecyclePresentation[];
      readonly omitted: readonly DeliveredLifecyclePresentation[];
      readonly observation: ProviderPresentationObservation;
    }): Promise<AgentMessage[]> {
      return (['delivered', 'omitted'] as const).flatMap((outcome) => {
        const entries = input[outcome].flatMap((receipt) => {
          const slot = attemptFor(receipt)?.atTime(receipt.opaqueRef, input.observation.occurredAt);
          if (!slot) return [];
          const { opportunityId, dedupeLineage, generation } = slot.scene.opportunity;
          return [{ opportunityId, dedupeLineage, generation }];
        });
        if (entries.length === 0) return [];
        entries.forEach(() => {
          trace.record({ stage: outcome, outcome });
        });
        const { catId, invocationId } = input[outcome][0].prepared.scope;
        const { generationId, evidenceRef, continuityDispositionRef, occurredAt } = input.observation;
        return [
          {
            type: 'system_info',
            catId: createCatId(catId),
            content: JSON.stringify({
              type: 'write_opportunity_presentation_receipt',
              v: 1,
              outcome,
              invocationId,
              generationId,
              evidenceRef,
              continuityDispositionRef,
              opportunities: entries,
            }),
            timestamp: occurredAt,
          },
        ];
      });
    },
  };
}

/** The Worker selects slots. Host may write delivery only from the matching native ACK permit. */
export function createMemoryAsrPersonMemoryPresentationPort(
  options: PresentationAuthority & {
    readonly pluginInstanceId: string;
    readonly assertActivation: () => void;
  },
) {
  const trace = options.trace ?? new MemoryContractTrialTelemetrySink();
  const { terminalLedger, deliveryStore } = options;

  function authorize(attemptRef: string) {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const permit = caller?.lifecyclePresentationPermit;
    const attempt = permit?.sourceFacts;
    if (
      !caller ||
      !permit?.contributionId ||
      permit.attemptRef !== attemptRef ||
      !(attempt instanceof AsrPresentationAttempt)
    )
      return;
    const contribution = { pluginInstanceId: options.pluginInstanceId, contributionId: permit.contributionId };
    const bound = attempt.contributor;
    if (
      bound &&
      (bound.pluginInstanceId !== contribution.pluginInstanceId || bound.contributionId !== contribution.contributionId)
    )
      return;
    const { ownerUserId, threadId, catId, invocationId } = attempt.scope;
    if (
      caller.userId !== ownerUserId ||
      caller.threadId !== threadId ||
      caller.catId !== catId ||
      caller.invocationId !== invocationId
    )
      return;
    return { caller, permit, attempt, contribution };
  }

  function authorizeSettlement(attemptRef: string) {
    const grant = authorize(attemptRef);
    if (
      !grant ||
      grant.permit.phase !== 'settle_presentation' ||
      !grant.attempt.presentationSupported ||
      !grant.attempt.contributor
    )
      return;
    const { observation, deliveredRefs } = grant.permit;
    if (observation.continuityDispositionRef !== grant.attempt.continuityDispositionRef) return;
    if (deliveredRefs.some((ref) => !grant.attempt.atTime(ref, observation.occurredAt))) return;
    return { ...grant, observation, deliveredRefs };
  }

  return {
    async readPreparation({ attemptRef }: { readonly attemptRef: string }) {
      const grant = authorize(attemptRef);
      if (!grant || grant.permit.phase !== 'prepare_presentation') {
        throw new Error('memory_people_presentation_access_denied');
      }
      await grant.caller.assertCurrent();
      const { attempt } = grant;
      attempt.contributor ??= grant.contribution;
      const facts = {
        now: attempt.now,
        presentationSupported: attempt.presentationSupported,
        candidates: [...attempt.slots.values()],
      };
      if (!terminalLedger || !deliveryStore) {
        trace.record({ stage: 'error', outcome: 'disposition_authority_unavailable' });
        return { status: 'unavailable' as const, ...facts, terminalLineages: [] };
      }
      const lineages = [...new Set(facts.candidates.map(({ scene }) => scene.opportunity.dedupeLineage))];
      const states = await terminalLedger.readLineageStates(attempt.scope.ownerUserId, lineages).catch(() => undefined);
      await grant.caller.assertCurrent();
      if (!states) {
        trace.record({ stage: 'error', outcome: 'terminal_ledger_unavailable' });
        return { status: 'terminal_read_failed' as const };
      }
      return {
        status: 'ready' as const,
        ...facts,
        terminalLineages: [...states].map(([dedupeLineage, state]) => ({
          dedupeLineage,
          ...(state.invalidatedReason ? { invalidatedReason: state.invalidatedReason } : {}),
          terminalGenerations: [...state.terminalGenerations.keys()],
        })),
      };
    },
    async readSettlement({ attemptRef }: { readonly attemptRef: string }) {
      const grant = authorizeSettlement(attemptRef);
      if (!grant) return null;
      await grant.caller.assertCurrent();
      return { ...grant.observation, deliveredRefs: [...grant.deliveredRefs] };
    },
    async commitDelivered(input: {
      readonly attemptRef: string;
      readonly generationId: string;
      readonly slotRefs: readonly string[];
    }) {
      const grant = authorizeSettlement(input.attemptRef);
      if (
        !grant ||
        !deliveryStore ||
        !terminalLedger ||
        input.generationId !== grant.observation.generationId ||
        input.slotRefs.length === 0 ||
        new Set(input.slotRefs).size !== input.slotRefs.length ||
        input.slotRefs.some((slotRef) => !grant.deliveredRefs.includes(slotRef))
      )
        return { settledRefs: [] };
      const { attempt, caller, observation } = grant;
      await caller.assertCurrent();
      const slots = input.slotRefs.flatMap((slotRef) => {
        const slot = attempt.atTime(slotRef, observation.occurredAt);
        return slot ? [slot] : [];
      });
      const lineageStates = await terminalLedger.readLineageStates(caller.userId, [
        ...new Set(slots.map(({ scene }) => scene.opportunity.dedupeLineage)),
      ]);
      const settledRefs = [];
      for (const {
        slotRef,
        scene: { opportunity },
      } of slots) {
        const state = lineageStates.get(opportunity.dedupeLineage);
        if (state?.invalidatedReason || state?.terminalGenerations.has(opportunity.generation)) continue;
        await caller.assertCurrent();
        options.assertActivation();
        caller.assertWriteCurrent?.();
        await deliveryStore.recordDelivered(
          projectDeliveredWriteOpportunityRecord(opportunity, {
            ownerUserId: caller.userId,
            threadId: caller.threadId,
            consumerCatId: caller.catId,
            invocationId: caller.invocationId,
            presentedAt: observation.occurredAt,
            generationId: observation.generationId,
            evidenceRef: observation.evidenceRef,
            continuityDispositionRef: observation.continuityDispositionRef,
          }),
        );
        settledRefs.push(slotRef);
      }
      return { settledRefs };
    },
  };
}
