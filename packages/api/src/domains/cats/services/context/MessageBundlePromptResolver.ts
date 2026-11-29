import type { MessageBundleCarrierV1 } from '@cat-cafe/shared';
import type { IMessageStore } from '../stores/ports/MessageStore.js';
import type { IThreadStore } from '../stores/ports/ThreadStore.js';
import { type CanonicalSourceResolvers, createCanonicalSourceResolvers } from './MessageBundleSourceGroup.js';
import {
  type MessageSelectionProjectedItem,
  MessageSelectionResolver,
  type ResolvedMessageSelectionItem,
} from './MessageSelectionResolver.js';

export const MESSAGE_BUNDLE_PROMPT_CHAR_LIMIT = 48_000;

export class MessageBundlePromptUnavailableError extends Error {
  constructor(reason: string) {
    super(`Message Bundle prompt unavailable: ${reason}`);
    this.name = 'MessageBundlePromptUnavailableError';
  }
}

export type MessageBundlePromptUnavailableReason = 'invalid_carrier' | 'all_unavailable' | 'prompt_too_large';

export type MessageBundlePromptResult =
  | {
      status: 'ready';
      content: string;
      items: MessageSelectionProjectedItem[];
    }
  | {
      status: 'unavailable';
      reason: MessageBundlePromptUnavailableReason;
      items: MessageSelectionProjectedItem[];
    };

interface ResolveMessageBundlePromptInput {
  bundleMessageId: string;
  forwarderUserId: string;
  carrier: MessageBundleCarrierV1;
  messageStore: Pick<IMessageStore, 'getById' | 'getByThreadAfter'>;
  threadStore: Pick<IThreadStore, 'get'>;
  /** Share one source snapshot across the bundles of a single read. */
  sourceResolvers?: CanonicalSourceResolvers;
}

function formatAuthor(item: ResolvedMessageSelectionItem): string {
  switch (item.from.kind) {
    case 'agent':
      return `cat:@${item.from.catId}`;
    case 'user':
      return `user:${item.from.userId}`;
    case 'external':
      return `external:${item.from.connectorId}:${item.from.sender?.id ?? 'unknown'}`;
    case 'plugin':
      return `plugin:${item.from.instanceId}`;
    case 'system':
      return `system:${item.from.service}`;
  }
}

function formatExactRef(item: MessageBundleCarrierV1['items'][number]): string {
  if (item.kind === 'cli_quote') {
    return `${item.messageId}#cli:${item.segmentId}:${item.selectionStart}-${item.selectionEnd}`;
  }
  if (item.kind === 'rich_block') return `${item.messageId}#rich:${item.blockId}`;
  if (item.kind === 'quote') return `${item.messageId}#quote:${item.selectionStart}-${item.selectionEnd}`;
  return item.messageId;
}

function formatItem(item: MessageSelectionProjectedItem, index: number, forwarderUserId: string): string {
  const lines = [`## Item ${index + 1}`, `Source message ref: ${item.messageId}`];
  if (item.status === 'tombstone') {
    lines.push(`Status: unavailable (${item.reason})`);
    return lines.join('\n');
  }

  lines.push(
    `Kind: ${item.kind}`,
    `Source author: ${formatAuthor(item)}`,
    `Source time: ${new Date(item.timestamp).toISOString()}`,
    'Source content:',
    item.readableContent,
  );
  if (item.comment) {
    lines.push(`Forwarder comment by user:${forwarderUserId}:`, item.comment);
  }
  return lines.join('\n');
}

/**
 * Resolve the refs-only carrier immediately before model consumption.
 * The durable target body remains a safe summary; this projection is ephemeral.
 */
export async function resolveMessageBundlePrompt(
  input: ResolveMessageBundlePromptInput,
): Promise<MessageBundlePromptResult> {
  const resolver = new MessageSelectionResolver({
    messageStore: input.messageStore,
    threadStore: input.threadStore,
  });
  const resolved = await resolver.resolveCarrier(
    input.carrier,
    { userId: input.forwarderUserId },
    input.sourceResolvers,
  );
  if (resolved.status === 'invalid') {
    return { status: 'unavailable', reason: 'invalid_carrier', items: [] };
  }
  if (!resolved.items.some((item) => item.status === 'available')) {
    return { status: 'unavailable', reason: 'all_unavailable', items: resolved.items };
  }

  const sourceLabel = resolved.sourceThread
    ? `${JSON.stringify(resolved.sourceThread.title)} (${resolved.sourceThread.id})`
    : input.carrier.sourceThreadId;
  const content = [
    '[Message Bundle]',
    `Bundle ID: ${input.bundleMessageId}`,
    `Source thread: ${sourceLabel}`,
    `Exact refs: ${input.carrier.items.map(formatExactRef).join(', ')}`,
    '',
    ...(resolved.note ? [`Bundle note by user:${input.forwarderUserId}:`, resolved.note, ''] : []),
    ...resolved.items.flatMap((item, index) => [formatItem(item, index, input.forwarderUserId), '']),
    '[/Message Bundle]',
  ].join('\n');

  if (content.length > MESSAGE_BUNDLE_PROMPT_CHAR_LIMIT) {
    return { status: 'unavailable', reason: 'prompt_too_large', items: resolved.items };
  }
  return { status: 'ready', content, items: resolved.items };
}

interface MessageBundleCatReaderScope {
  /** The owner the reading cat acts for; only the forwarder may resolve, as in /api/message-bundles. */
  userId: string;
  messageStore: Pick<IMessageStore, 'getById' | 'getByThreadAfter'>;
  threadStore?: Pick<IThreadStore, 'get'> | undefined;
}

/**
 * `ready` is the forwarded body itself. `unavailable` keeps its notice visible but
 * is not the body: no read surface may count it as delivery of the forward.
 */
export type MessageBundleCatRead =
  | { status: 'ready'; content: string }
  | { status: 'unavailable'; reason: string; content: string };

export type MessageBundleCatReader = (message: {
  id: string;
  userId: string;
  extra?: { messageBundle?: MessageBundleCarrierV1 } | undefined;
}) => Promise<MessageBundleCatRead | undefined>;

function unavailableBundle(bundleMessageId: string, reason: string): MessageBundleCatRead {
  return { status: 'unavailable', reason, content: unavailableBundleBlock(bundleMessageId, reason) };
}

function unavailableBundleBlock(bundleMessageId: string, reason: string): string {
  return [
    '[Message Bundle unavailable]',
    `Bundle ID: ${bundleMessageId}`,
    `Reason: ${reason}`,
    '[/Message Bundle]',
  ].join('\n');
}

/**
 * Cat-facing reads of persisted messages, created once per request. A bundle's
 * stored body is only its summary label, so a cat reading it gets the projection
 * that would follow that label; `undefined` means the message carries no bundle.
 * Bundles from the same owner and source thread share one source snapshot for
 * this request only; the next request re-checks authority and source state.
 */
export function createMessageBundleCatReader(scope: MessageBundleCatReaderScope): MessageBundleCatReader {
  const sourceResolvers = createCanonicalSourceResolvers(scope.messageStore);
  return async (message) => {
    const carrier = message.extra?.messageBundle;
    if (!carrier) return undefined;
    if (message.userId !== scope.userId) return unavailableBundle(message.id, 'not_authorized');
    if (!scope.threadStore) return unavailableBundle(message.id, 'thread_store_unavailable');
    const prompt = await resolveMessageBundlePrompt({
      bundleMessageId: message.id,
      forwarderUserId: message.userId,
      carrier,
      messageStore: scope.messageStore,
      threadStore: scope.threadStore,
      sourceResolvers,
    });
    return prompt.status === 'ready'
      ? { status: 'ready', content: prompt.content }
      : unavailableBundle(message.id, prompt.reason);
  };
}
