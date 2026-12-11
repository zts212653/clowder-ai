import { isSelectableManagedHoldConnectorSource } from '@cat-cafe/shared';
import { messageFrom } from '../../stores/message-from.js';
import { type IMessageStore, isDelivered, type StoredMessage } from '../../stores/ports/MessageStore.js';
import type { IThreadStore } from '../../stores/ports/ThreadStore.js';
import { isReadableSchedulerWork } from '../../stores/readable-scheduler-work.js';
import {
  canQuoteInPublicReply,
  canViewMessage,
  isAgentReadableManagedHoldMessage,
  isEligibleReplyParent,
  isInternalNonQuotableParent,
  isSystemUserMessage,
  passesManagedHoldViewerBoundary,
  type Viewer,
} from '../../stores/visibility.js';
import { resolveThreadAccess } from '../thread-access-policy.js';

export interface ConversationSourceActor {
  userId: string;
  viewer: Viewer;
  publicReply?: boolean;
  signal?: AbortSignal;
}

export interface ConversationSourceReaders {
  messageStore: Pick<IMessageStore, 'getById'>;
  threadStore: Pick<IThreadStore, 'get' | 'list'>;
}

export async function canReadConversationSourceThread(
  readers: ConversationSourceReaders,
  actor: ConversationSourceActor,
  threadId: string,
): Promise<boolean> {
  actor.signal?.throwIfAborted();
  const thread = await readers.threadStore.get(threadId);
  if (!thread || thread.deletedAt) return false;
  const access = await resolveThreadAccess({
    threadStore: readers.threadStore,
    thread,
    userId: actor.userId,
    request: { resource: 'transcript', action: 'read' },
  });
  return access.status === 200;
}

/** Verify the canonical original with the current Host viewer and thread policy. */
export async function readConversationSourceMessage(
  readers: ConversationSourceReaders,
  actor: ConversationSourceActor,
  coordinate: { threadId: string; messageId: string },
): Promise<StoredMessage | null> {
  actor.signal?.throwIfAborted();
  if (!(await canReadConversationSourceThread(readers, actor, coordinate.threadId))) return null;
  const message = await readers.messageStore.getById(coordinate.messageId);
  actor.signal?.throwIfAborted();
  if (
    !message ||
    message.id !== coordinate.messageId ||
    message.threadId !== coordinate.threadId ||
    message.userId !== actor.userId ||
    message.recall ||
    message._tombstone ||
    message.deletedAt
  )
    return null;
  if (!isEligibleReplyParent(message, { threadId: coordinate.threadId, viewer: actor.viewer })) return null;
  if (actor.publicReply && !canQuoteInPublicReply(message)) return null;
  return message;
}

/** Availability of an owner-authored public message, without projecting its content. */
export async function readConversationMessageAvailability(
  readers: ConversationSourceReaders,
  actor: ConversationSourceActor,
  coordinate: { threadId: string; messageId: string },
  options?: { directUser?: true },
): Promise<'available' | 'missing' | 'forbidden'> {
  if (actor.viewer.type !== 'user' || !(await canReadConversationSourceThread(readers, actor, coordinate.threadId))) {
    return 'forbidden';
  }
  const message = await readers.messageStore.getById(coordinate.messageId);
  if (!message) return 'missing';
  const deleted = message.deletedAt !== undefined || message._tombstone || message.recall;
  if (options?.directUser && deleted) return 'missing';
  if (
    message.id !== coordinate.messageId ||
    message.threadId !== coordinate.threadId ||
    message.userId !== actor.userId ||
    (options?.directUser
      ? message.catId !== null || message.source !== undefined || message.sourceParseFailure
      : messageFrom(message).kind !== 'user')
  )
    return 'forbidden';
  if (deleted) return 'missing';
  return message.visibility === 'whisper' || !isDelivered(message) ? 'forbidden' : 'available';
}

/** Authenticate the triggering coordinate while preserving in-flight input visibility. */
export async function readInvocationSourceAccess(
  readers: ConversationSourceReaders,
  actor: ConversationSourceActor,
  source: { threadId: string; messageId: string },
): Promise<'available' | 'thread_unavailable' | 'message_unavailable'> {
  actor.signal?.throwIfAborted();
  const thread = await readers.threadStore.get(source.threadId);
  if (
    !thread ||
    thread.deletedAt ||
    (
      await resolveThreadAccess({
        threadStore: readers.threadStore,
        thread,
        userId: actor.userId,
        request: { resource: 'transcript', action: 'search' },
      })
    ).status !== 200
  )
    return 'thread_unavailable';
  const message = await readers.messageStore.getById(source.messageId);
  actor.signal?.throwIfAborted();
  if (
    !message ||
    message.id !== source.messageId ||
    message.threadId !== source.threadId ||
    message.deletedAt ||
    message._tombstone ||
    message.deliveryStatus === 'canceled' ||
    (message.userId !== actor.userId && !isSystemUserMessage(message)) ||
    !canViewMessage(message, actor.viewer) ||
    !passesManagedHoldViewerBoundary(message, actor.userId)
  ) {
    return 'message_unavailable';
  }
  if (
    isInternalNonQuotableParent(message) &&
    !(
      message.origin !== 'briefing' &&
      isAgentReadableManagedHoldMessage(message) &&
      isSelectableManagedHoldConnectorSource(message.source)
    ) &&
    !isReadableSchedulerWork(
      message,
      actor.userId,
      thread,
      actor.viewer.type === 'cat' ? actor.viewer.catId : undefined,
    )
  ) {
    return 'message_unavailable';
  }
  return 'available';
}
