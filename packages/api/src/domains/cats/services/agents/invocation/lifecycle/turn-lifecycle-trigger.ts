import type { CatId } from '@cat-cafe/shared';
import type { TurnInitPayload } from '@clowder-ai/plugin-contract';
import { messageFrom } from '../../../stores/message-from.js';
import type { StoredMessage } from '../../../stores/ports/MessageStore.js';
import { canViewMessage, isTimelinePublished } from '../../../stores/visibility.js';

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
      text: source.content.slice(0, 12_000),
      origin: from.kind === 'agent' ? 'cat' : from.kind === 'external' ? 'connector' : 'human',
    },
    ...(from.kind === 'external' ? { connectorId: from.connectorId } : {}),
  };
}
