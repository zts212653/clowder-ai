import { ASR_PERSON_MEMORY_REFLEX_ENTRY_V1 as reflex } from '@cat-cafe/shared';
import { HostTurnLifecycleHooks } from '../../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js';
import { withPluginCallContext } from '../../dist/domains/plugin/carrier/plugin-call-context.js';
import { LifecycleHookRegistry } from '../../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';
import {
  createMemoryAsrPersonMemoryPresentation,
  createMemoryAsrPersonMemoryPresentationPort,
} from '../../dist/domains/plugin/host-surface/memory/people/memory-people-presentation.js';

function fixtureOffer(slot, opportunity) {
  const { opportunityId, dedupeLineage, generation, expiresAt } = opportunity;
  const subjectKey = `fixture:${dedupeLineage}`;
  const asOf = { kind: 'version', value: String(generation) };
  return {
    ...slot,
    envelope: {
      candidate: {
        subjectKey,
        asOf,
        sourceTier: 'T0',
        requested: 'state',
        epistemicCeiling: 'mechanical_observation',
      },
      admission: {
        opportunityId,
        opportunityKind: 'write',
        producerOwner: reflex.ownerCell,
        consumerScope: { kind: 'cat', ...opportunity.scope, consumerCatId: opportunity.consumer.catId },
        entryVersion: 'fixture:1',
        subjectKey,
        asOf,
        sourceRefs: ['fixture-source'],
        eligibleSurfaces: reflex.eligibleSurfaces,
        presentationPolicyRef: reflex.presentationPolicyRef,
        tokenBudget: reflex.tokenBudget,
        dedupeKey: `${dedupeLineage}:${generation}`,
        expiresAt,
        invalidators: [{ owner: reflex.ownerCell, ref: 'fixture-source' }],
        epistemicCeiling: opportunity.epistemicCeiling,
      },
      segments: {
        state:
          '<person-memory-write-opportunity v="1">proactive-memory-judgment writeOpportunityRef: fixture</person-memory-write-opportunity>',
      },
    },
  };
}

async function handleFixturePresentation(input, port) {
  const attemptRef = input.attemptRef ?? input.presentation?.attemptRef;
  if (!attemptRef) return { fragments: [] };
  if (input.phase === 'settle_presentation') {
    const observed = await port.readSettlement({ attemptRef });
    return observed
      ? port.commitDelivered({
          attemptRef,
          generationId: observed.generationId,
          slotRefs: observed.deliveredRefs,
        })
      : { settledRefs: [] };
  }
  const facts = await port.readPreparation({ attemptRef });
  const presentationPlan = { attemptRef, offers: [], omitted: [] };
  if (facts.status === 'terminal_read_failed') return { fragments: [], presentationPlan };
  const slots = facts.candidates.map(({ slotRef, scene: { opportunity } }) => ({
    slot: { opaqueRef: slotRef, validFrom: opportunity.eligibleAt, expiresAt: opportunity.expiresAt },
    opportunity,
  }));
  if (facts.status === 'unavailable' || !facts.presentationSupported) {
    return { fragments: [], presentationPlan: { ...presentationPlan, omitted: slots.map(({ slot }) => slot) } };
  }
  return {
    fragments: [],
    presentationPlan: {
      ...presentationPlan,
      offers: slots.map(({ slot, opportunity }) => fixtureOffer(slot, opportunity)),
    },
  };
}

/** Stand-in static contributor for Host transport and ledger tests. The bundled Worker owns formatting tests. */
export function asrPersonMemoryPresentationFixture({ writeOpportunityTerminalLedger, writeOpportunityDeliveryStore }) {
  const pluginInstanceId = 'asr-presentation-fixture';
  const registry = new LifecycleHookRegistry();
  const port = createMemoryAsrPersonMemoryPresentationPort({
    pluginInstanceId,
    assertActivation() {},
    terminalLedger: writeOpportunityTerminalLedger,
    deliveryStore: writeOpportunityDeliveryStore,
  });
  registry.register(
    { pluginId: 'fixture-asr', pluginInstanceId },
    [
      {
        type: 'lifecycle-hook',
        id: 'fixture-opening',
        hook: 'turn.init',
        method: 'fixture.opening',
        providerPresentation: true,
      },
    ],
    (_instance, _method, input, signal, _hook, permit) =>
      withPluginCallContext(
        pluginInstanceId,
        {
          userId: input.ownerUserId,
          catId: input.catId,
          threadId: input.threadId,
          invocationId: input.invocationId,
          lifecyclePresentationPermit: permit,
          assertCurrent: async () => signal.throwIfAborted(),
          assertWriteCurrent: () => signal.throwIfAborted(),
        },
        () => handleFixturePresentation(input, port),
      ),
    new AbortController().signal,
  );
  return {
    createAsrPersonMemoryPresentation: createMemoryAsrPersonMemoryPresentation,
    turnLifecycleHooks: new HostTurnLifecycleHooks(registry, async () => true),
  };
}
