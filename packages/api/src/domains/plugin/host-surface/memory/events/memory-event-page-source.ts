import {
  eventViewCorrectionCountsInputSchema,
  eventViewCorrectionListInputSchema,
  eventViewSourceCoordinateSchema,
  eventViewSourceResultSchema,
  type MemoryEventPageSourcePort,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { type EventMemorySourceReaders, readEventMemorySource } from '../../../../../routes/event-memory-source.js';
import { eventMemoryRevision } from '../../../../memory/EventMemoryStore.js';
import type { EventMemoryCorrectionProposalStore } from '../../../../memory/event/EventMemoryCorrectionProposalStore.js';
import { toEventMemoryCorrectionProposalView } from '../../../../memory/event/event-memory-correction-proposal-view.js';
import type { EventMemoryPort } from '../../../../memory/event/event-memory-port.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';

export type NativeEventPageSourceScope =
  | { operation: 'event.view.list' }
  | { operation: 'event.view.detail'; eventId: string }
  | { operation: 'event.view.source'; eventId: string; revision: string };

const unavailable = { status: 'unavailable', sources: [] } as const;

export function createMemoryEventPageSource(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  events: Pick<EventMemoryPort, 'getEvent'>;
  correctionProposalStore?: Pick<
    EventMemoryCorrectionProposalStore,
    'countActionableForEvents' | 'listActionableForEvent'
  >;
  sourceReaders: EventMemorySourceReaders;
}): MemoryEventPageSourcePort {
  async function authorize<Operation extends NativeEventPageSourceScope['operation']>(
    operation: Operation,
    eventId?: string,
  ) {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const scope = caller?.memoryEventPage;
    if (!caller || scope?.operation !== operation || ('eventId' in scope && scope.eventId !== eventId))
      throw new Error('memory_event_page_access_denied');
    if (scope.operation === 'event.view.source' && caller.catId !== 'user')
      throw new Error('memory_event_page_access_denied');
    const check = async () => {
      await caller.assertCurrent();
      options.assertActivation();
    };
    await check();
    return {
      owner: caller.userId,
      scope: scope as Extract<NativeEventPageSourceScope, { operation: Operation }>,
      check,
    };
  }

  return {
    async countCorrections(value) {
      const { eventIds } = eventViewCorrectionCountsInputSchema.parse(value);
      const { owner, check } = await authorize('event.view.list');
      const ids = [...new Set(eventIds)];
      const counts = await options.correctionProposalStore?.countActionableForEvents(owner, ids);
      await check();
      return ids.map((eventId) => ({ eventId, count: counts?.get(eventId) ?? 0 }));
    },
    async listCorrections(value) {
      const { eventId } = eventViewCorrectionListInputSchema.parse(value);
      const { owner, check } = await authorize('event.view.detail', eventId);
      const proposals = await options.correctionProposalStore?.listActionableForEvent(owner, eventId, 100);
      await check();
      return proposals?.map(toEventMemoryCorrectionProposalView) ?? [];
    },
    async readSource(value) {
      const { eventId, threadId, messageId } = eventViewSourceCoordinateSchema.parse(value);
      const { owner, scope, check } = await authorize('event.view.source', eventId);
      const event = await options.events.getEvent(eventId, owner);
      await check();
      if (
        !event ||
        event.eventId !== eventId ||
        event.ownerUserId !== owner ||
        event.threadId !== threadId ||
        event.messageId !== messageId ||
        eventMemoryRevision(event) !== scope.revision
      )
        return { ...unavailable, sources: [] };
      const source = await readEventMemorySource(event, owner, options.sourceReaders);
      await check();
      return eventViewSourceResultSchema.parse(source);
    },
  };
}
