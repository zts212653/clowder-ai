import { eventOutputSchemas } from '@clowder-ai/plugin-memory-contract/event';
import type { IEventMemoryStore } from '../../../memory/EventMemoryStore.js';
import type { EventMemoryPort } from '../../../memory/event/event-memory-port.js';
import { callMemoryOwner, type MemoryPluginHost } from './memory-plugin-host.js';

export function createEventMemoryProvider(provider: MemoryPluginHost, legacy?: IEventMemoryStore): EventMemoryPort {
  let initialized: Promise<void> | undefined;
  function run<T>(local: (store: IEventMemoryStore) => T, remote: () => Promise<T>): Promise<T> {
    if (!legacy || !provider.canUseHostMemory()) return remote();
    return provider.runHostMemory(async () => {
      await (initialized ??= legacy.initialize().catch((error) => {
        initialized = undefined;
        throw error;
      }));
      return local(legacy);
    });
  }
  const plugin: EventMemoryPort = {
    getEvent: (eventId, owner) =>
      callMemoryOwner(provider, { operation: 'event.get', input: { eventId } }, eventOutputSchemas['event.get'], owner),
    listEvents: ({ ownerUserId, ...input }) =>
      callMemoryOwner(provider, { operation: 'event.list', input }, eventOutputSchemas['event.list'], ownerUserId, {
        threadId: input.threadId,
      }),
    getByCoord: (threadId, messageId, owner) =>
      callMemoryOwner(
        provider,
        { operation: 'event.by_coordinate', input: { threadId, messageId } },
        eventOutputSchemas['event.by_coordinate'],
        owner,
        { threadId },
      ),
    markEvent: (input, owner) =>
      callMemoryOwner(provider, { operation: 'event.mark', input }, eventOutputSchemas['event.mark'], owner, {
        threadId: input.threadId,
      }),
    correctEvent: ({ ownerUserId, ...input }) =>
      callMemoryOwner(
        provider,
        { operation: 'event.correct', input },
        eventOutputSchemas['event.correct'],
        ownerUserId,
      ),
    retireEvent: ({ ownerUserId, ...input }) =>
      callMemoryOwner(provider, { operation: 'event.retire', input }, eventOutputSchemas['event.retire'], ownerUserId),
    hardForgetEvent: ({ ownerUserId, ...input }) =>
      callMemoryOwner(provider, { operation: 'event.forget', input }, eventOutputSchemas['event.forget'], ownerUserId),
    getOwnerActionEvidence: (eventId, owner, requestId) =>
      callMemoryOwner(
        provider,
        { operation: 'event.action_evidence', input: { eventId, requestId } },
        eventOutputSchemas['event.action_evidence'],
        owner,
      ),
  };
  return {
    getEvent: (id, owner) =>
      run(
        (store) => {
          const event = store.getEvent(id);
          return event?.ownerUserId === owner ? event : null;
        },
        async () => plugin.getEvent(id, owner),
      ),
    listEvents: (input) =>
      run(
        (store) => store.listEvents(input),
        async () => plugin.listEvents(input),
      ),
    getByCoord: (...args) =>
      run(
        (store) => store.getByCoord(...args),
        async () => plugin.getByCoord(...args),
      ),
    markEvent: (...args) =>
      run(
        (store) => store.markEvent(...args),
        async () => plugin.markEvent(...args),
      ),
    correctEvent: (input) =>
      run(
        (store) => store.correctEvent(input),
        async () => plugin.correctEvent(input),
      ),
    retireEvent: (input) =>
      run(
        (store) => store.retireEvent(input),
        async () => plugin.retireEvent(input),
      ),
    hardForgetEvent: (input) =>
      run(
        (store) => store.hardForgetEvent(input),
        async () => plugin.hardForgetEvent(input),
      ),
    getOwnerActionEvidence: (...args) =>
      run(
        (store) => store.getOwnerActionEvidence(...args),
        async () => plugin.getOwnerActionEvidence(...args),
      ),
  };
}
