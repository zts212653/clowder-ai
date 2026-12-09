import { type CatId, createCatId } from '@cat-cafe/shared';
import type { TurnInitPayload } from '@clowder-ai/plugin-contract';
import {
  type ContextEpochOwner,
  type ContextEpochScope,
  contextEpochScopeKey,
} from '../../../session/context/ContextEpochOwner.js';
import {
  type ConversationSourceReaders,
  canReadConversationSourceThread,
  readConversationSourceMessage,
} from '../../../session/source/conversation-source-access.js';
import { messageFrom } from '../../../stores/message-from.js';
import type { StoredMessage } from '../../../stores/ports/MessageStore.js';
import { canViewMessage, isTimelinePublished } from '../../../stores/visibility.js';
import type { LifecycleHookAuthorization } from './turn-lifecycle-hooks.js';

export const LIFECYCLE_TURN_PRESENTATION_BUDGET = { maxChars: 12_000, maxFragments: 6 } as const;
const LIFECYCLE_TRIGGER_MAX_CHARS = 12_000;

export function authorizeConversationLifecycle(
  stores: ConversationSourceReaders,
  configuredOwnerUserId: string,
): LifecycleHookAuthorization {
  return async (payload, binding, signal) => {
    const { ownerUserId, threadId, catId } = payload;
    const configuredOwner = ownerUserId === configuredOwnerUserId;
    if (binding.hook === 'session.init' && !configuredOwner) return false;
    const actor = {
      userId: ownerUserId,
      viewer: { type: 'cat' as const, catId: createCatId(catId) },
      publicReply: true,
      signal,
    };
    if ('triggerMessage' in payload && payload.triggerMessage.origin === 'system')
      return configuredOwner && canReadConversationSourceThread(stores, actor, threadId);
    const messageId =
      'triggerMessage' in payload
        ? payload.triggerMessage.id
        : 'userMessageRef' in payload
          ? payload.userMessageRef
          : undefined;
    if (!messageId) {
      // Provider settlement has already been bound to an observed turn by HostTurnLifecycleHooks.
      return canReadConversationSourceThread(stores, actor, threadId);
    }
    const message = await readConversationSourceMessage(stores, actor, { threadId, messageId });
    return Boolean(
      message && (configuredOwner || (message.visibility !== 'whisper' && messageFrom(message).kind === 'user')),
    );
  };
}

export function projectLifecycleTrigger(
  source: StoredMessage | null | undefined,
  scope: { userId: string; catId: CatId; threadId: string; causalMessageId: string; statusMessageId?: string },
): { message: TurnInitPayload['triggerMessage']; connectorId?: string } | null {
  if (
    !source ||
    source.id !== scope.causalMessageId ||
    source.threadId !== scope.threadId ||
    source.recall ||
    source.deletedAt ||
    source._tombstone
  )
    return null;
  const from = messageFrom(source);
  const dispatch = source.lifecycle?.dispatchRefs?.find(({ targetId }) => targetId === scope.catId);
  if (dispatch && (dispatch.phase === 'settled' || dispatch.statusMessageId !== scope.statusMessageId)) return null;
  if (from.kind === 'system') {
    if (
      from.service !== 'scheduler' ||
      source.source?.connector !== 'scheduler' ||
      !scope.statusMessageId ||
      dispatch?.statusMessageId !== scope.statusMessageId ||
      (source.userId !== scope.userId && (source.userId !== 'scheduler' || !source.extra?.scheduler?.hiddenTrigger))
    )
      return null;
    return { message: { id: source.id, text: '', origin: 'system' } };
  }
  if (
    source.userId !== scope.userId ||
    !isTimelinePublished(source) ||
    !canViewMessage(source, { type: 'cat', catId: scope.catId })
  )
    return null;
  return {
    message: {
      id: source.id,
      text: source.content.slice(0, LIFECYCLE_TRIGGER_MAX_CHARS),
      origin: from.kind === 'agent' ? 'cat' : from.kind === 'external' ? 'connector' : 'human',
    },
    ...(from.kind === 'external' ? { connectorId: from.connectorId } : {}),
  };
}

/** Content-free entry evidence from the exact runtime and its scoped epoch owner. */
export function projectLifecycleContextEntry(
  scope: ContextEpochScope,
  decision?: Awaited<ReturnType<ContextEpochOwner['resolve']>>,
) {
  if (decision?.scopeKey !== contextEpochScopeKey(scope) || decision.contextMode !== 'cold') return;
  const {
    transition,
    pendingCompaction,
    contextEpoch,
    coldConsumedAtEpoch,
    boundRuntimeSessionId,
    consumedCompactionEventIds,
    normalizedDisposition,
  } = decision;
  if (
    pendingCompaction &&
    coldConsumedAtEpoch !== contextEpoch &&
    pendingCompaction.runtimeSessionId === boundRuntimeSessionId &&
    pendingCompaction.eventId === consumedCompactionEventIds.at(-1) &&
    pendingCompaction.evidenceRef
  )
    return 'context_compacted';

  if (
    (transition === 'fresh' || transition === 'scope_first_seen') &&
    normalizedDisposition.state === 'fresh' &&
    normalizedDisposition.reason !== 'carrier_forces_fresh' &&
    normalizedDisposition.evidenceRef &&
    (!normalizedDisposition.runtimeSessionId || normalizedDisposition.runtimeSessionId === boundRuntimeSessionId)
  )
    return transition;
  if (
    transition === 'replaced' &&
    normalizedDisposition.state === 'replaced' &&
    normalizedDisposition.runtimeSessionId === boundRuntimeSessionId &&
    normalizedDisposition.evidenceRef
  )
    return transition;
}
