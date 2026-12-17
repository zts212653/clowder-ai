import { isDeepStrictEqual } from 'node:util';
import type { InvocationQueue } from '../../cats/services/agents/invocation/InvocationQueue.js';
import { queueOwner } from '../../cats/services/agents/invocation/queue-ledger/QueueLedger.js';
import type { AgentRouter } from '../../cats/services/agents/routing/AgentRouter.js';
import type { IMessageStore, StoredMessage } from '../../cats/services/stores/ports/MessageStore.js';
import type { MessagingIngressWakeDeps } from '../../messaging/ingress-wake.js';

/**
 * Host-stamped `thread_handle` plugin wakes (`provenance.origin.kind === 'plugin'`) are
 * authored inside the owner's Host rather than external connector ingress, so woken members
 * retain strict local capability projection (e.g. Host-installed plugin MCPs such as plans).
 * External connector ingress (`connector_binding` / `origin.kind === 'external'`) and
 * unverified plugin messages fail closed to `'unknown'`.
 */
function isInternalPluginThreadWake(stored: StoredMessage): boolean {
  if (stored.from?.kind !== 'plugin' || typeof stored.from.instanceId !== 'string' || !stored.from.instanceId) {
    return false;
  }
  const provenance = stored.extra?.pluginMessage?.provenance as
    | { readonly origin?: { readonly kind?: unknown; readonly instanceId?: unknown } }
    | undefined;
  return provenance?.origin?.kind === 'plugin' && provenance.origin.instanceId === stored.from.instanceId;
}

/** Plugin identity changes the source; ordinary conversation admission owns all routing. */
export function createPluginConversationDelivery(deps: {
  messageStore: IMessageStore;
  queue: Pick<
    InvocationQueue,
    'enqueueExistingMessageDurable' | 'getDurableEntriesForMessages' | 'adoptCommittedAdmission'
  >;
  router: Pick<AgentRouter, 'resolveConversationTargetsAtAdmission' | 'resolveSendTargets'>;
}): MessagingIngressWakeDeps['invokeTrigger'] {
  return {
    async trigger(threadId, catId, userId, content, messageId, _blocks, policy) {
      const exact =
        policy !== null && typeof policy === 'object' && 'exactTarget' in policy && policy.exactTarget === true;
      if (exact && catId === undefined) throw new Error('exact plugin recipient is required');
      const stored = await deps.messageStore.getById(messageId);
      if (
        !stored ||
        stored.from?.kind !== 'plugin' ||
        stored.threadId !== threadId ||
        stored.userId !== userId ||
        stored.content !== content
      ) {
        throw new Error('plugin ingress source does not match its execution work item');
      }
      const rows = (await deps.queue.getDurableEntriesForMessages(threadId, [messageId])).get(messageId) ?? [];
      const owner = queueOwner({ userId });
      if (
        rows.some(
          (row) =>
            row.kind !== 'conversation_input' ||
            row.threadId !== threadId ||
            !isDeepStrictEqual(row.owner, owner) ||
            !isDeepStrictEqual(row.from, stored.from) ||
            row.payload.sourceRecordId !== messageId ||
            row.payload.messageId !== messageId ||
            row.payload.content !== content,
        )
      ) {
        throw new Error('plugin Queue source identity conflict');
      }
      if (rows.length > 0 || stored.lifecycle?.kind === 'input') {
        const originalTargets =
          rows.length > 0
            ? rows.flatMap((row) => row.payload.requestedTargetCats ?? row.targets)
            : (stored.lifecycle?.dispatchRefs ?? []).map((ref) => ref.targetId);
        if (exact && originalTargets.length > 0 && !originalTargets.includes(catId!)) {
          throw new Error('explicit plugin recipient does not match its original admission');
        }
        // A retry acknowledges this source's first admission. It does not grant
        // another target or rebuild work already consumed, canceled or retired.
        if (rows.length > 0) await deps.queue.adoptCommittedAdmission(rows, stored);
        return 'enqueued';
      }
      const sourceInstanceId = stored.from.instanceId;
      const resolvedTargets =
        catId === undefined
          ? await deps.router.resolveSendTargets([], threadId, content)
          : await deps.router.resolveConversationTargetsAtAdmission([catId], threadId, exact ? '' : content);
      let targetCats = resolvedTargets.filter((id) => id !== sourceInstanceId);
      if (!exact && targetCats.length === 0 && resolvedTargets.some((id) => id === sourceInstanceId)) {
        // The source mentioned only itself. Fall back to the conversation's
        // ordinary healthy recipient without parsing that same self-mention a
        // second time.
        targetCats = await deps.router.resolveConversationTargetsAtAdmission([], threadId, '');
      }
      if (exact && catId !== undefined && (targetCats.length !== 1 || targetCats[0] !== catId))
        throw new Error('explicit plugin recipient is unavailable');
      const admitted = await deps.queue.enqueueExistingMessageDurable(deps.messageStore, messageId, {
        threadId,
        userId,
        content,
        from: stored.from,
        sourceId: messageId,
        idempotencyKey: `plugin-ingress:${messageId}`,
        kind: 'conversation_input',
        intent: 'execute',
        targetCats,
        ownerAuthProvenance: isInternalPluginThreadWake(stored) ? 'strict' : 'unknown',
      });
      return admitted.outcome === 'full' ? 'full' : 'enqueued';
    },
  };
}
