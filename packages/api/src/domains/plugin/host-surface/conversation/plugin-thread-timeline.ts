import { createCatId } from '@cat-cafe/shared';
import { z } from 'zod';
import { resolveThreadAccess } from '../../../cats/services/session/thread-access-policy.js';
import { projectPublicMessageAttribution } from '../../../cats/services/stores/message-content/message-public-attribution.js';
import type { IMessageStore, StoredMessage } from '../../../cats/services/stores/ports/MessageStore.js';
import type { IThreadStore } from '../../../cats/services/stores/ports/ThreadStore.js';
import {
  canQuoteInPublicReply,
  canViewMessage,
  getTimelineOrderTime,
  isAgentReadableManagedHoldMessage,
  isEligibleReplyParent,
  isSystemUserMessage,
  passesManagedHoldViewerBoundary,
} from '../../../cats/services/stores/visibility.js';
import { currentPluginCallContext } from '../../carrier/plugin-call-context.js';

const id = z.string().min(1).max(500);
const timelineRequest = z
  .object({
    kind: z.literal('timeline'),
    selection: z
      .discriminatedUnion('kind', [
        z.object({ kind: z.literal('exact'), messageIds: id.array().min(1).max(16) }).strict(),
        z.object({ kind: z.literal('following'), afterMessageId: id, limit: z.number().int().min(0).max(3) }).strict(),
      ])
      .optional(),
  })
  .strict();

export type PluginThreadTimelineRequest = Readonly<{
  kind: 'timeline';
  selection?:
    | Readonly<{ kind: 'exact'; messageIds: readonly string[] }>
    | Readonly<{ kind: 'following'; afterMessageId: string; limit: number }>;
}>;

/** Ordinary live timeline facts under the verified current caller and requested thread scope. */
export async function readScopedPluginTimeline(
  threadId: string,
  request: PluginThreadTimelineRequest,
  input: {
    pluginInstanceId?: string;
    ownerUserId: string;
    threadStore: Pick<IThreadStore, 'get' | 'list'>;
    messageStore?: Partial<Pick<IMessageStore, 'getById' | 'getByIds' | 'getByThreadAfter'>>;
    assertCurrent?: () => void;
  },
) {
  const query = timelineRequest.parse(request);
  const forbidden = { kind: 'timeline', access: 'forbidden' } as const;
  const caller = currentPluginCallContext(input.pluginInstanceId);
  const scope = caller?.conversationRead;
  const userId = scope?.userId ?? input.ownerUserId;
  if (!caller || caller.userId !== userId || !scope || (scope.threadId && scope.threadId !== threadId))
    return forbidden;

  const { catId } = caller;
  const viewer = catId === 'user' ? { type: 'user' as const } : { type: 'cat' as const, catId: createCatId(catId) };
  const readThread = async () => {
    const thread = await input.threadStore.get(threadId);
    if (!thread || thread.deletedAt) return null;
    const access = await resolveThreadAccess({
      threadStore: input.threadStore,
      thread,
      userId,
      request: { resource: 'transcript', action: 'read' },
    });
    return access.status === 200 ? thread : null;
  };

  await caller.assertCurrent();
  if (!(await readThread())) return forbidden;
  const store = input.messageStore;
  if (!store) throw new Error('Host message timeline is unavailable');
  const readable = (message: StoredMessage | null | undefined) => {
    if (
      !message ||
      message.threadId !== threadId ||
      message.recall ||
      message._tombstone ||
      message.deletedAt ||
      (message.userId !== userId && !isSystemUserMessage(message)) ||
      !passesManagedHoldViewerBoundary(message, userId) ||
      !canViewMessage(message, viewer)
    )
      return null;
    const managedHold = message.userId === userId && isAgentReadableManagedHoldMessage(message);
    if (!managedHold && !isEligibleReplyParent(message, { threadId, viewer })) return null;
    const publiclyQuotable = canQuoteInPublicReply(message);
    if (caller.publicReply && !publiclyQuotable) return null;
    return {
      threadId,
      messageId: message.id,
      content: message.content,
      ...(message.contentBlocks ? { contentBlocks: message.contentBlocks } : {}),
      ...(message.extra?.rich?.blocks ? { richBlocks: message.extra.rich.blocks } : {}),
      timestamp: message.timestamp,
      timelineOrderAt: getTimelineOrderTime(message),
      publiclyQuotable,
      attribution: projectPublicMessageAttribution(message),
    };
  };

  let messageIds: string[] = [];
  const { selection } = query;
  if (selection?.kind === 'exact') messageIds = selection.messageIds;
  if (selection?.kind === 'following' && selection.limit > 0) {
    if (!store.getById || !store.getByThreadAfter) throw new Error('Host message context is unavailable');
    const anchor = await store.getById(selection.afterMessageId);
    if (anchor?.id === selection.afterMessageId && readable(anchor)) {
      const rows = await store.getByThreadAfter(threadId, anchor.id, selection.limit, userId);
      messageIds = rows
        .filter((message) => message.threadId === threadId && message.id !== anchor.id)
        .slice(0, selection.limit)
        .map(({ id }) => id);
    }
  }
  if (messageIds.length && !store.getById) throw new Error('Host exact message read is unavailable');
  const batch = messageIds.length && store.getByIds ? await store.getByIds(messageIds) : undefined;
  const messages = await Promise.all(
    messageIds.map(async (id) => {
      const row = batch ? batch.get(id) : await store.getById?.(id);
      return row?.id === id ? readable(row) : null;
    }),
  );
  const thread = await readThread();
  await caller.assertCurrent();
  input.assertCurrent?.();
  return thread
    ? { kind: 'timeline' as const, access: 'allowed' as const, threadTitle: thread.title ?? null, messages }
    : forbidden;
}

export type PluginThreadTimelineResult = Awaited<ReturnType<typeof readScopedPluginTimeline>>;
