import { type MessageContent, type RichBlock, serializeContextAttachmentsPrompt } from '@cat-cafe/shared';
import {
  sanitizeWatcherProfileCardMessage,
  type WatcherProfileCardMessageLike,
} from '../domains/approval-hub/watcher-profile-card-redaction.js';
import type {
  MessageBundleCatRead,
  MessageBundleCatReader,
} from '../domains/cats/services/context/MessageBundlePromptResolver.js';
import type { IMessageStore } from '../domains/cats/services/stores/ports/MessageStore.js';
import { canViewMessage, type Viewer } from '../domains/cats/services/stores/visibility.js';
import { messageContentRevision } from '../domains/memory/message-search-content.js';
import { messageSourceParts } from '../domains/memory/message-source-parts.js';

/** Only a single persisted original owns citation coordinates; merged Queue text does not. */
export function projectCallbackMessageCitation(message: Parameters<typeof projectCallbackMessageBody>[0]) {
  const sanitized = sanitizeWatcherProfileCardMessage(message);
  const contentRevision = messageContentRevision({
    content: sanitized.content,
    contentBlocks: message.contentBlocks,
    richBlocks: sanitized.richBlocks,
  });
  return {
    contentRevision,
    sourceParts: messageSourceParts(sanitized.content, message.contentBlocks).map(({ part, text }) => ({
      part,
      length: text.length,
    })),
  };
}

/** Reader projection of stored attachments; writer admission already owns validation.
 * Do not re-apply today's write budget to a historical source during a full drill.
 * `messageBundle` is the read of the forward a bundle's summary label stands for
 * (see createMessageBundleCatReader); it follows the label exactly as in the prompt.
 * An unavailable forward stays visible but marks the body as not fully readable,
 * so no surface counts it as delivery. */
export function projectCallbackMessageBody(
  message: WatcherProfileCardMessageLike & {
    contentBlocks?: readonly MessageContent[];
  },
  messageBundle?: MessageBundleCatRead,
): {
  content: string;
  contentLength: number;
  contentBlocks?: readonly MessageContent[];
  richBlocks?: readonly RichBlock[];
  sourceUnavailableReason?: string;
} {
  const sanitized = sanitizeWatcherProfileCardMessage(message);
  const attachments = message.contentBlocks?.flatMap((block) =>
    block.type === 'context_attachment' ? [block.attachment] : [],
  );
  const content = [
    sanitized.content,
    attachments?.length ? serializeContextAttachmentsPrompt(attachments) : '',
    messageBundle?.content ?? '',
  ]
    .filter(Boolean)
    .join('\n');
  const richBlocks = sanitized.richBlocks;
  return {
    content,
    contentLength: content.length,
    ...(message.contentBlocks?.length ? { contentBlocks: message.contentBlocks } : {}),
    ...(richBlocks?.length ? { richBlocks } : {}),
    ...(messageBundle?.status === 'unavailable'
      ? { sourceUnavailableReason: messageBundleUnavailableReason(messageBundle.reason) }
      : {}),
  };
}

export function messageBundleUnavailableReason(reason: string): string {
  return `message_bundle_${reason}`;
}

/** Queue text alone cannot prove that a persisted source's attachments were exposed. */
export async function projectQueuedCallbackMessageBody(
  entry: { entryId: string; content: string; messageId?: string | null; mergedMessageIds?: readonly string[] },
  store: Pick<IMessageStore, 'getById'>,
  scope: {
    threadId: string;
    userId: string;
    catId: string;
    viewer: Viewer;
    /** This request's bundle reader; the cached `store` only answers getById. */
    readBundle: MessageBundleCatReader;
    onSourceError?: (error: unknown) => void;
  },
): Promise<ReturnType<typeof projectCallbackMessageBody> & { sourceUnavailableReason?: string }> {
  const queueBody = projectCallbackMessageBody({ content: entry.content });
  if (!entry.messageId && !entry.mergedMessageIds?.length) {
    return entry.content ? queueBody : { ...queueBody, sourceUnavailableReason: 'queued_body_not_persisted' };
  }
  try {
    const sourceIds = [
      ...new Set([entry.messageId, ...(entry.mergedMessageIds ?? [])].filter((id): id is string => Boolean(id))),
    ];
    const sources = await Promise.all(sourceIds.map((id) => store.getById(id)));
    if (
      sources.some(
        (source) =>
          !source ||
          source.threadId !== scope.threadId ||
          source.userId !== scope.userId ||
          source.deletedAt ||
          source._tombstone ||
          source.recall ||
          !canViewMessage(source, scope.viewer),
      )
    ) {
      return { content: '', contentLength: 0, sourceUnavailableReason: 'queued_body_source_changed' };
    }
    const persisted = sources.filter((source): source is NonNullable<typeof source> => source !== null);
    const sanitizedSources = persisted.map((source) => sanitizeWatcherProfileCardMessage(source));
    const bundles = await Promise.all(persisted.map((source) => scope.readBundle(source)));
    const unavailableBundle = bundles.find((bundle) => bundle?.status === 'unavailable');
    const richBlocks = sanitizedSources.flatMap((source) => (source.richBlocks ? source.richBlocks : []));
    const body = projectCallbackMessageBody({
      content: sanitizedSources
        .map((source, index) => [source.content, bundles[index]?.content].filter(Boolean).join('\n'))
        .join('\n\n'),
      contentBlocks: persisted.flatMap((source) => (source.contentBlocks ? source.contentBlocks : [])),
      ...(richBlocks.length > 0 ? { extra: { rich: { blocks: richBlocks } } } : {}),
    });
    return unavailableBundle?.status === 'unavailable'
      ? { ...body, sourceUnavailableReason: messageBundleUnavailableReason(unavailableBundle.reason) }
      : body;
  } catch (error) {
    scope.onSourceError?.(error);
    // Keep the exact entry/drill visible but withhold full-read evidence. One
    // missing source must not prevent other readable bodies from being returned.
    return { content: '', contentLength: 0, sourceUnavailableReason: 'queued_body_source_unavailable' };
  }
}
