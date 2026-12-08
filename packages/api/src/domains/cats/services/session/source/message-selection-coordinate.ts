import { createHash } from 'node:crypto';
import type {
  MatterSourceCoordinate,
  MatterSourceInput,
  MemoryMessageSelection,
  QuoteContextAttachment,
} from '@cat-cafe/shared';
import { messageFrom } from '../../stores/message-from.js';
import type { StoredMessage } from '../../stores/ports/MessageStore.js';

export class MatterMemoryError extends Error {
  constructor(
    readonly code: 'not_available' | 'invalid_source' | 'stale_revision' | 'request_conflict' | 'invalid_cursor',
    readonly detail?: { reason: string; hint: string },
  ) {
    super(code);
  }
}

export function matterDigest(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}

interface RawSegment {
  text: string;
  contentBlockIndex?: number;
  attachment?: QuoteContextAttachment;
}
export function readMessageSelectionSegment(
  message: StoredMessage,
  source: Omit<MatterSourceInput, 'quote'>,
  diagnose = false,
): RawSegment | null {
  const invalid = (reason: string, hint: string): null => {
    if (diagnose) throw new MatterMemoryError('invalid_source', { reason, hint });
    return null;
  };
  const blocks = message.contentBlocks;
  if (source.segment === 'body') {
    if (source.attachmentId)
      return invalid('attachment', 'body has no attachmentId; omit it or select quote_comment/quote_text.');
    if (!blocks?.length) {
      if (source.contentBlockIndex !== undefined)
        return invalid('content_block', 'This message has no contentBlocks. Omit contentBlockIndex for its body.');
      return { text: message.content };
    }
    const textBlocks = blocks.flatMap((block, index) =>
      block.type === 'text' ? [{ text: block.text, contentBlockIndex: index }] : [],
    );
    const selected =
      source.contentBlockIndex === undefined
        ? textBlocks.length === 1
          ? textBlocks[0]!
          : null
        : (textBlocks.find((block) => block.contentBlockIndex === source.contentBlockIndex) ?? null);
    return (
      selected ??
      invalid(
        'content_block',
        'Read the original contentBlocks and supply the zero-based index of the text block, not its ordinal among text blocks.',
      )
    );
  }
  if (source.contentBlockIndex === undefined)
    return invalid(
      'content_block',
      'Read the original contentBlocks; quote segments require the zero-based index of their context_attachment block.',
    );
  if (!source.attachmentId)
    return invalid('attachment', 'Copy the quote attachment id from that context_attachment block.');
  const block = blocks?.[source.contentBlockIndex];
  if (block?.type !== 'context_attachment' || block.attachment.kind !== 'quote')
    return invalid(
      'content_block',
      'The selected contentBlockIndex is not a quote attachment. Read contentBlocks and choose its actual zero-based index.',
    );
  if (block.attachment.id !== source.attachmentId)
    return invalid('attachment', 'attachmentId does not match the quote at contentBlockIndex; copy its actual id.');
  return {
    text: source.segment === 'quote_comment' ? (block.attachment.comment ?? '') : block.attachment.text,
    contentBlockIndex: source.contentBlockIndex,
    attachment: block.attachment,
  };
}

export function projectMessageSelectionCoordinate(
  message: StoredMessage,
  input: Omit<MatterSourceInput, 'quote'>,
  segment: RawSegment,
): MatterSourceCoordinate {
  const coordinate = {
    threadId: message.threadId,
    messageId: message.id,
    segment: input.segment,
    ...(segment.contentBlockIndex !== undefined ? { contentBlockIndex: segment.contentBlockIndex } : {}),
    ...(segment.attachment ? { attachmentId: segment.attachment.id } : {}),
    start: input.start,
    end: input.end,
  };
  const author = messageFrom(message);
  return {
    ...coordinate,
    author,
    timestamp: message.timestamp,
    sourceRevision: matterDigest({
      coordinate,
      author,
      timestamp: message.timestamp,
      text: segment.text,
      ...(segment.attachment ? { attachment: segment.attachment } : {}),
    }),
  };
}

/** Reuse the matter revision algorithm on an already authorized original, without another source read. */
export function matchesMatterSourceSelection(message: StoredMessage, selection: MemoryMessageSelection): boolean {
  const { expectedRevision, ...input } = selection;
  const source = { threadId: message.threadId, messageId: message.id, ...input };
  const segment = readMessageSelectionSegment(message, source);
  return Boolean(
    segment && projectMessageSelectionCoordinate(message, source, segment).sourceRevision === expectedRevision,
  );
}
