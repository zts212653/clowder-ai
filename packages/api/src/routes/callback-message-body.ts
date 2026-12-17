import { createHash } from 'node:crypto';
import {
  type MemoryMessageSelection,
  type MessageContent,
  type MessageSourcePart,
  type QuoteContextAttachment,
  type RichBlock,
  serializeContextAttachmentsPrompt,
} from '@cat-cafe/shared';
import { messageContentRevision } from '../domains/cats/services/stores/message-content-projection.js';
import { messageFrom } from '../domains/cats/services/stores/message-from.js';
import type { IMessageStore, StoredMessage } from '../domains/cats/services/stores/ports/MessageStore.js';
import { canViewMessage, type Viewer } from '../domains/cats/services/stores/visibility.js';

/** Only a single persisted original owns citation coordinates; merged Queue text does not. */
export function projectCallbackMessageCitation(message: Parameters<typeof projectCallbackMessageBody>[0]) {
  const contentRevision = messageContentRevision({
    content: message.content,
    contentBlocks: message.contentBlocks,
    richBlocks: message.extra?.rich?.blocks,
  });
  const blocks = message.contentBlocks;
  if (!blocks?.some((block) => ['text', 'context_attachment', 'code'].includes(block.type))) {
    return { contentRevision, sourceParts: [{ part: { kind: 'body' as const }, length: message.content.length }] };
  }
  const sourceParts = blocks.flatMap((block, blockIndex): { part: MessageSourcePart; length: number }[] => {
    if (block.type === 'text') return [{ part: { kind: 'text', blockIndex }, length: block.text.length }];
    if (block.type === 'code') return [{ part: { kind: 'code', blockIndex }, length: block.code.length }];
    if (block.type !== 'context_attachment' || block.attachment.kind !== 'quote') return [];
    const { text, comment } = block.attachment;
    return [
      ...(text ? [{ part: { kind: 'quote' as const, blockIndex }, length: text.length }] : []),
      ...(comment ? [{ part: { kind: 'comment' as const, blockIndex }, length: comment.length }] : []),
    ];
  });
  if (!blocks.some((block) => block.type === 'text')) {
    const attachments = blocks.flatMap((block) => (block.type === 'context_attachment' ? [block.attachment] : []));
    const suffix = attachments.length ? serializeContextAttachmentsPrompt(attachments) : '';
    const spoken =
      suffix && message.content.endsWith(suffix) ? message.content.slice(0, -suffix.length).trimEnd() : message.content;
    if (spoken.trim()) sourceParts.unshift({ part: { kind: 'body' }, length: spoken.length });
  }
  return { contentRevision, sourceParts };
}

/** Verify an exact historical selection against the already authorized original message. */
export function matchesCallbackSourceSelection(message: StoredMessage, selection: MemoryMessageSelection): boolean {
  const { segment, start, end, expectedRevision } = selection;
  const blocks = message.contentBlocks;
  let contentBlockIndex = selection.contentBlockIndex;
  let text = message.content;
  let attachment: QuoteContextAttachment | undefined;
  if (segment === 'body') {
    if (selection.attachmentId) return false;
    if (blocks?.length) {
      const textBlocks = blocks.flatMap((block, index) => (block.type === 'text' ? [{ index, text: block.text }] : []));
      const selected =
        contentBlockIndex === undefined && textBlocks.length === 1
          ? textBlocks[0]
          : textBlocks.find(({ index }) => index === contentBlockIndex);
      if (!selected) return false;
      contentBlockIndex = selected.index;
      text = selected.text;
    } else if (contentBlockIndex !== undefined) return false;
  } else {
    if (contentBlockIndex === undefined || !selection.attachmentId) return false;
    const block = blocks?.[contentBlockIndex];
    if (
      block?.type !== 'context_attachment' ||
      block.attachment.kind !== 'quote' ||
      block.attachment.id !== selection.attachmentId
    )
      return false;
    attachment = block.attachment;
    text = segment === 'quote_comment' ? (attachment.comment ?? '') : attachment.text;
  }
  const coordinate = {
    threadId: message.threadId,
    messageId: message.id,
    segment,
    ...(contentBlockIndex === undefined ? {} : { contentBlockIndex }),
    ...(attachment ? { attachmentId: attachment.id } : {}),
    start,
    end,
  };
  const revision = createHash('sha256')
    .update(
      JSON.stringify({
        coordinate,
        author: messageFrom(message),
        timestamp: message.timestamp,
        text,
        ...(attachment ? { attachment } : {}),
      }),
    )
    .digest('hex');
  return 'sha256:' + revision === expectedRevision;
}

/** Reader projection of stored attachments; writer admission already owns validation.
 * Do not re-apply today's write budget to a historical source during a full drill. */
export function projectCallbackMessageBody(message: {
  content: string;
  contentBlocks?: readonly MessageContent[];
  extra?: { rich?: { blocks?: readonly RichBlock[] } };
}): {
  content: string;
  contentLength: number;
  contentBlocks?: readonly MessageContent[];
  richBlocks?: readonly RichBlock[];
} {
  const attachments = message.contentBlocks?.flatMap((block) =>
    block.type === 'context_attachment' ? [block.attachment] : [],
  );
  const content = attachments?.length
    ? [message.content, serializeContextAttachmentsPrompt(attachments)].filter(Boolean).join('\n')
    : message.content;
  const richBlocks = message.extra?.rich?.blocks;
  return {
    content,
    contentLength: content.length,
    ...(message.contentBlocks?.length ? { contentBlocks: message.contentBlocks } : {}),
    ...(richBlocks?.length ? { richBlocks } : {}),
  };
}

/** Queue text alone cannot prove that a persisted source's attachments were exposed. */
export async function projectQueuedCallbackMessageBody(
  entry: { entryId: string; content: string; messageId?: string | null; mergedMessageIds?: readonly string[] },
  store: Pick<IMessageStore, 'getById'>,
  scope: { threadId: string; userId: string; catId: string; viewer: Viewer; onSourceError?: (error: unknown) => void },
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
    const richBlocks = persisted.flatMap((source) => (source.extra?.rich?.blocks ? source.extra.rich.blocks : []));
    return projectCallbackMessageBody({
      content: persisted.map((source) => source.content).join('\n\n'),
      contentBlocks: persisted.flatMap((source) => (source.contentBlocks ? source.contentBlocks : [])),
      ...(richBlocks.length > 0 ? { extra: { rich: { blocks: richBlocks } } } : {}),
    });
  } catch (error) {
    scope.onSourceError?.(error);
    // Keep the exact entry/drill visible but withhold full-read evidence. One
    // missing source must not prevent other readable bodies from being returned.
    return { content: '', contentLength: 0, sourceUnavailableReason: 'queued_body_source_unavailable' };
  }
}
