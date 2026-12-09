import { z } from 'zod';
import { compareCursors, cursorFor, parseCursor } from '../../../cats/services/stores/cursor.js';
import type { IMessageStore, StoredMessage } from '../../../cats/services/stores/ports/MessageStore.js';
import { isDeliveredMessage, isQueuedOwnerWork } from '../../../cats/services/stores/thread-publication-predicates.js';
import {
  isSystemUserMessage,
  isTimelinePublished,
  passesManagedHoldViewerBoundary,
} from '../../../cats/services/stores/visibility.js';
import { type PluginMessage, projectPluginMessage } from '../plugin-messaging-host.js';

const cursor = z.string().trim().min(1).max(540);
const request = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('head') }).strict(),
  z.object({ kind: z.literal('resolve'), cursor }).strict(),
  z
    .object({
      kind: z.literal('inspect'),
      messageId: z.string().trim().min(1).max(500),
      visibilityOnly: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('forward'),
      after: cursor.nullish(),
      until: cursor.nullish(),
      startedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      limit: z.number().int().min(1).max(200),
    })
    .strict(),
]);

export type PluginThreadHistoryRequest = z.infer<typeof request>;
export const parsePluginThreadHistoryRequest = (input: unknown) => request.parse(input);
export interface PluginScannedMessage {
  readonly id: string;
  readonly cursor: string;
  readonly timestamp: number;
  readonly textLength: number;
  readonly message: PluginMessage | null;
}
export type PluginThreadHistoryResult =
  | { readonly kind: 'head'; readonly cursor: string | null; readonly lastActivityAt: number | null }
  | { readonly kind: 'resolve'; readonly cursor: string | null }
  | {
      readonly kind: 'inspect';
      readonly published: boolean;
      readonly visibility?: 'published' | 'queued' | 'recalled';
      readonly authorCatId?: string | null;
      readonly message: PluginMessage | null;
    }
  | { readonly kind: 'forward'; readonly scanned: readonly PluginScannedMessage[]; readonly scanIncomplete: boolean };

export type PluginThreadHistoryStore = Pick<IMessageStore, 'getByThread' | 'getByThreadBefore'> &
  Partial<Pick<IMessageStore, 'getById' | 'getByThreadAfter' | 'canonicalizeCursor' | 'getLatestVisibleCursor'>>;

function hasMessageScope(message: StoredMessage, threadId: string, ownerUserId: string) {
  return (
    message.threadId === threadId &&
    (message.userId === ownerUserId || isSystemUserMessage(message)) &&
    passesManagedHoldViewerBoundary(message, ownerUserId)
  );
}

function allowsBody(message: StoredMessage, ownerUserId: string) {
  return (
    message.userId === ownerUserId &&
    !isSystemUserMessage(message) &&
    !message.deletedAt &&
    !message._tombstone &&
    !message.recall &&
    !message.sourceParseFailure &&
    message.visibility !== 'whisper' &&
    isTimelinePublished(message)
  );
}

function projectForwardPage(
  page: readonly StoredMessage[],
  limit: number,
  ownerUserId: string,
  startedAt: number,
  target?: string,
): PluginThreadHistoryResult {
  const last = page.at(-1);
  const reachedTarget = target && last && compareCursors(cursorFor(last), target) >= 0;
  const scanned = target ? page.filter((row) => compareCursors(cursorFor(row), target) <= 0) : page;
  return {
    kind: 'forward',
    scanned: scanned.map((row) => ({
      id: row.id,
      cursor: cursorFor(row),
      timestamp: row.timestamp,
      textLength: row.content.length,
      message: row.timestamp >= startedAt && allowsBody(row, ownerUserId) ? projectPluginMessage(row) : null,
    })),
    scanIncomplete: page.length === limit && !reachedTarget,
  };
}

export function createPluginThreadHistory(store: PluginThreadHistoryStore, ownerUserId: string) {
  const getMessage = store.getById?.bind(store);
  const canonicalize = store.canonicalizeCursor?.bind(store);
  const head = store.getLatestVisibleCursor?.bind(store);
  const after = store.getByThreadAfter?.bind(store);
  if (!getMessage || !canonicalize || !head || !after) return undefined;

  const resolve = async (threadId: string, value: string): Promise<string | null> => {
    const parsed = parseCursor(value);
    if (!parsed) return null;
    const message = await getMessage(parsed.id);
    if (message && !hasMessageScope(message, threadId, ownerUserId)) return null;
    if (parsed.version === 2) return value;
    const canonical = await canonicalize(parsed.id, threadId);
    return parseCursor(canonical)?.version === 2 ? canonical : null;
  };

  async function boundary(threadId: string, value?: string | null) {
    if (!value) return undefined;
    const canonical = await resolve(threadId, value);
    if (!canonical) throw new Error('thread_history_position_unavailable');
    return canonical;
  }

  const inspect = async (
    threadId: string,
    messageId: string,
    allowBody: boolean,
    visibilityOnly?: true,
    readerUserId = ownerUserId,
  ): Promise<PluginThreadHistoryResult> => {
    const message = await getMessage(messageId);
    if (visibilityOnly) {
      if (
        !message ||
        !allowBody ||
        !hasMessageScope(message, threadId, ownerUserId) ||
        message.userId !== ownerUserId ||
        isSystemUserMessage(message) ||
        message.sourceParseFailure ||
        message.visibility === 'whisper'
      )
        return { kind: 'inspect', published: false, message: null };
      if (message.recall && message.deliveryStatus === 'canceled')
        return { kind: 'inspect', published: false, visibility: 'recalled', message: null };
      if (allowsBody(message, ownerUserId) && isDeliveredMessage(message))
        return { kind: 'inspect', published: true, visibility: 'published', message: null };
      if (!message.deletedAt && !message._tombstone && isQueuedOwnerWork(message))
        return { kind: 'inspect', published: false, visibility: 'queued', message: null };
      return { kind: 'inspect', published: false, message: null };
    }
    if (!message || !hasMessageScope(message, threadId, readerUserId) || message.deletedAt || message._tombstone)
      return { kind: 'inspect', published: false, message: null };
    return {
      kind: 'inspect',
      published: isDeliveredMessage(message),
      ...(allowBody && message.userId === readerUserId && { authorCatId: message.catId }),
      message: allowBody && allowsBody(message, readerUserId) ? projectPluginMessage(message) : null,
    };
  };

  return async (
    threadId: string,
    query: PluginThreadHistoryRequest,
    allowBody: boolean,
    inspectUserId?: string,
  ): Promise<PluginThreadHistoryResult> => {
    if (query.kind === 'head') {
      const [current, recent] = await Promise.all([
        head(threadId, { evidence: 'browser_timeline', viewerUserId: ownerUserId }),
        store.getByThread(threadId, 1, ownerUserId),
      ]);
      return { kind: 'head', cursor: current?.cursor ?? null, lastActivityAt: recent[0]?.timestamp ?? null };
    }
    if (query.kind === 'resolve') return { kind: 'resolve', cursor: await resolve(threadId, query.cursor) };
    if (query.kind === 'inspect')
      return inspect(threadId, query.messageId, allowBody, query.visibilityOnly, inspectUserId);

    const [position, target] = await Promise.all([boundary(threadId, query.after), boundary(threadId, query.until)]);
    const baseline =
      !position && query.startedAt !== undefined
        ? (await store.getByThreadBefore(threadId, query.startedAt, 1, undefined, ownerUserId)).at(-1)
        : undefined;
    const page = await after(threadId, position ?? baseline?.id, query.limit, ownerUserId, {
      unresolvedCursorPolicy: 'empty',
      includeQueuedCatMessages: true,
      includeRecalledUserMessages: true,
    });
    return projectForwardPage(page, query.limit, ownerUserId, query.startedAt ?? 0, target);
  };
}
