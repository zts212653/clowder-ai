import { z } from 'zod';
import type { IMessageStore } from '../../../cats/services/stores/ports/MessageStore.js';
import type { IThreadStore } from '../../../cats/services/stores/ports/ThreadStore.js';
import { resolveThreadMessageVisibility } from '../../../cats/services/stores/visibility.js';
import { canAccessThread } from '../../../guides/guide-state-access.js';
import { currentPluginCallContext } from '../../carrier/plugin-call-context.js';

const navigationRequest = z
  .object({ kind: z.literal('navigation'), messageId: z.string().trim().min(1).max(500) })
  .strict();
export type PluginMessageNavigationRequest = z.infer<typeof navigationRequest>;

/** Return only the browser destination for an owner-visible message. */
export async function readPluginMessageNavigation(
  threadId: string,
  request: PluginMessageNavigationRequest,
  input: {
    pluginInstanceId?: string;
    ownerUserId: string;
    threadStore: Pick<IThreadStore, 'get' | 'list'>;
    messageStore?: Partial<Pick<IMessageStore, 'getById'>>;
    assertCurrent?: () => void;
  },
) {
  const { messageId } = navigationRequest.parse(request);
  const unavailable = { kind: 'navigation', target: null } as const;
  const caller = currentPluginCallContext(input.pluginInstanceId);
  const scope = caller?.conversationRead;
  const owner = scope?.userId ?? input.ownerUserId;
  if (
    !caller ||
    caller.catId !== 'user' ||
    caller.userId !== owner ||
    (scope?.userId
      ? scope.threadId !== threadId || caller.threadId !== threadId
      : scope?.threadId && scope.threadId !== threadId)
  )
    return unavailable;
  const { userId } = caller;
  await caller.assertCurrent();
  const message = await input.messageStore?.getById?.(messageId);
  if (
    !message ||
    message.id !== messageId ||
    message.threadId !== threadId ||
    message.userId !== userId ||
    message.deletedAt ||
    message._tombstone ||
    !resolveThreadMessageVisibility({ includeQueuedUserMessages: true }, userId)(message)
  )
    return unavailable;

  const thread = await input.threadStore.get(threadId);
  if (!thread || thread.deletedAt) return unavailable;
  if (
    !canAccessThread(thread, userId) &&
    (thread.createdBy !== 'system' || !(await input.threadStore.list(userId)).some(({ id }) => id === threadId))
  )
    return unavailable;
  await caller.assertCurrent();
  input.assertCurrent?.();
  return { kind: 'navigation' as const, target: { threadId, messageId, title: thread.title?.trim() || null } };
}

export type PluginMessageNavigationResult = Awaited<ReturnType<typeof readPluginMessageNavigation>>;
