import { z } from 'zod';
import { resolveThreadAccess } from '../../../cats/services/session/thread-access-policy.js';
import { messageFrom } from '../../../cats/services/stores/message-from.js';
import { isDelivered, type StoredMessage } from '../../../cats/services/stores/ports/MessageStore.js';
import { getTimelineOrderTime, isSystemUserMessage } from '../../../cats/services/stores/visibility.js';
import { currentPluginCallContext } from '../../carrier/plugin-call-context.js';
import type { PluginMessagingHostDeps } from '../plugin-messaging-host.js';

const request = z
  .object({
    endMessageId: z.string().trim().min(1).max(500),
    windowMs: z
      .number()
      .int()
      .positive()
      .max(31 * 24 * 60 * 60 * 1000),
  })
  .strict();

const unavailable = { kind: 'not_available' } as const;
const OWNER_WINDOW_ROW_LIMIT = 2_000;
const OWNER_WINDOW_BYTE_LIMIT = 512 * 1_024;

export type OwnerMessageWindowRequest = z.infer<typeof request>;

function publicOwnerText(message: StoredMessage, ownerUserId: string): boolean {
  return (
    message.userId === ownerUserId &&
    messageFrom(message).kind === 'user' &&
    isDelivered(message) &&
    !message.deletedAt &&
    !message._tombstone &&
    !message.recall &&
    message.visibility !== 'whisper' &&
    message.origin !== 'briefing' &&
    message.extra?.systemKind === undefined &&
    !isSystemUserMessage(message) &&
    message.content.trim().length > 0
  );
}

export function createPluginOwnerMessageWindow(input: PluginMessagingHostDeps) {
  if (!input.ownerMessageWindowRead) return;
  const messages = input.messageStore;
  const read = messages?.listOwnerMessageWindowSlice?.bind(messages);
  if (!messages || !read) return;
  const { threadStore } = input;

  async function workspaceThread(id: string, ownerUserId: string) {
    const thread = await threadStore.get(id);
    if (
      !thread ||
      thread.deletedAt ||
      thread.systemKind ||
      thread.threadKind === 'gate-keeping' ||
      thread.threadMetadata?.notes?.privacy === 'private'
    )
      return false;
    return (
      (
        await resolveThreadAccess({
          threadStore,
          thread,
          userId: ownerUserId,
          request: { resource: 'transcript', action: 'read' },
        })
      ).status === 200
    );
  }

  return async (value: OwnerMessageWindowRequest) => {
    const parsed = request.safeParse(value);
    if (!parsed.success) return unavailable;
    const { endMessageId, windowMs } = parsed.data;
    const caller = currentPluginCallContext(input.pluginInstanceId);
    if (
      !caller ||
      caller.ownerAuthProvenance !== 'strict' ||
      caller.readOnlyOpening ||
      caller.conversationRead?.userId !== caller.userId ||
      caller.conversationRead.threadId !== caller.threadId ||
      caller.originTriggerMessageId !== endMessageId
    )
      return unavailable;
    const ownerUserId = caller.userId;
    await caller.assertCurrent();

    const [source, currentThread] = await Promise.all([
      messages.getById(endMessageId),
      workspaceThread(caller.threadId, ownerUserId),
    ]);
    if (!source || source.threadId !== caller.threadId || !currentThread || !publicOwnerText(source, ownerUserId))
      return unavailable;
    const untilInclusive = getTimelineOrderTime(source);
    const result = await read(
      ownerUserId,
      Math.max(0, untilInclusive - windowMs),
      untilInclusive,
      OWNER_WINDOW_ROW_LIMIT,
      { humanOnly: true },
    );
    if (result.hasMore) return unavailable;

    const eligible = result.messages.filter((message) => publicOwnerText(message, ownerUserId));
    const threadIds = [...new Set(eligible.map((message) => message.threadId))];
    const accessible = await Promise.all(
      threadIds.map(async (id) => [id, await workspaceThread(id, ownerUserId)] as const),
    );
    const workspaces = new Map(accessible);
    const rows = eligible
      .filter((message) => workspaces.get(message.threadId))
      .map((message) => ({
        id: message.id,
        threadId: message.threadId,
        text: message.content,
        occurredAt: getTimelineOrderTime(message),
      }));
    if (
      !rows.some((row) => row.id === endMessageId) ||
      Buffer.byteLength(JSON.stringify(rows)) > OWNER_WINDOW_BYTE_LIMIT
    )
      return unavailable;
    await caller.assertCurrent();
    input.assertCurrent?.();
    return { kind: 'complete', untilInclusive, rows } as const;
  };
}
