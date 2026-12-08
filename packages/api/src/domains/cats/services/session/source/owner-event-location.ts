import { canAccessThread } from '../../../../guides/guide-state-access.js';
import type { IMessageStore } from '../../stores/ports/MessageStore.js';
import type { IThreadStore } from '../../stores/ports/ThreadStore.js';
import { resolveThreadMessageVisibility } from '../../stores/visibility.js';

export interface OwnerEventLocationReaders {
  threadStore: Pick<IThreadStore, 'get' | 'list'>;
  messageStore: Pick<IMessageStore, 'getById'>;
}

export const unavailableOwnerEventLocation = { title: null, canOpen: false } as const;

export async function readOwnerEventLocation(
  readers: OwnerEventLocationReaders,
  owner: string,
  coordinate: { threadId: string; messageId: string },
) {
  const thread = await readers.threadStore.get(coordinate.threadId);
  if (!thread || thread.deletedAt) return unavailableOwnerEventLocation;
  if (!canAccessThread(thread, owner)) {
    if (thread.createdBy !== 'system' || !(await readers.threadStore.list(owner)).some((item) => item.id === thread.id))
      return unavailableOwnerEventLocation;
  }
  const message = await readers.messageStore.getById(coordinate.messageId);
  if (
    !message ||
    message.threadId !== thread.id ||
    message.deletedAt ||
    message.userId !== owner ||
    !resolveThreadMessageVisibility({ includeQueuedUserMessages: true }, owner)(message)
  )
    return unavailableOwnerEventLocation;
  return { title: thread.title?.trim() || null, canOpen: true as const, threadId: thread.id, messageId: message.id };
}
