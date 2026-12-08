import { randomUUID } from 'node:crypto';
import type { EventMemoryCorrectionPatch, EventMemoryOwnerAction } from '@cat-cafe/shared';
import {
  type EventOwnerActionDispatch,
  eventOwnerActionResultSchemas,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { OwnerMemoryActionCoordinator } from '../../../../memory/owner/OwnerMemoryActionCoordinator.js';
import { type MemoryPluginHost, MemoryProviderCallError } from '../memory-plugin-host.js';

export function createMemoryEventOwnerActions(
  provider: Pick<MemoryPluginHost, 'attempt'>,
  coordinator: OwnerMemoryActionCoordinator,
) {
  function executeOwnerAction(
    ownerUserId: string,
    eventId: string,
    command: EventMemoryOwnerAction,
    assertCurrent?: () => void,
  ) {
    const input = { eventId, command };
    const { requestId, expectedRevision } = command;
    const caller = {
      userId: ownerUserId,
      catId: 'user',
      threadId: 'default',
      invocationId: randomUUID(),
      memoryPrivateOwnerAccess: true,
      memoryEventPage: { operation: 'event.view.source' as const, eventId, revision: expectedRevision },
      assertCurrent: async () => assertCurrent?.(),
    };
    async function dispatch(request: EventOwnerActionDispatch) {
      const outcome = await provider.attempt(request, caller);
      if (outcome.status === 'failed') throw new MemoryProviderCallError(outcome.effect);
      return outcome.value;
    }
    return coordinator.execute(
      { ownerUserId, lane: 'event', memoryId: eventId, requestId, command },
      {
        async recover() {
          const result = await dispatch({ operation: 'event.owner_action_recover', input });
          return eventOwnerActionResultSchemas['event.owner_action_recover'].parse(result);
        },
        async run() {
          const result = await dispatch({
            operation: 'event.owner_action',
            input: { ...input, updatedAt: Date.now() },
          });
          const receipt = eventOwnerActionResultSchemas['event.owner_action'].parse(result);
          if ('error' in receipt) return { status: 'rejected', error: receipt.error };
          return { status: 'applied', receipt };
        },
      },
    );
  }

  return {
    executeOwnerAction,
    applyApprovedCorrection(input: {
      ownerUserId: string;
      eventId: string;
      expectedRevision: string;
      patch: EventMemoryCorrectionPatch;
      requestId: string;
    }) {
      const { ownerUserId, eventId, ...command } = input;
      return executeOwnerAction(ownerUserId, eventId, { action: 'correct', ...command });
    },
  };
}
