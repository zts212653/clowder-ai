import { createHash } from 'node:crypto';
import type { MatterSourceCoordinate, MatterSourceInput, MessageFrom, QuoteContextAttachment } from '@cat-cafe/shared';
import { resolveThreadAccess } from '../../cats/services/session/thread-access-policy.js';
import { isAdmittedSystemSource } from '../../cats/services/stores/admitted-system-source.js';
import { messageFrom } from '../../cats/services/stores/message-from.js';
import type { IMessageStore, StoredMessage } from '../../cats/services/stores/ports/MessageStore.js';
import type { IThreadStore, Thread } from '../../cats/services/stores/ports/ThreadStore.js';
import {
  canQuoteInPublicReply,
  canViewMessage,
  isTimelinePublished,
  type Viewer,
} from '../../cats/services/stores/visibility.js';

export interface MatterActor {
  userId: string;
  viewer: Viewer;
  sourceRole?: 'watcher';
  publicReply?: boolean;
  signal?: AbortSignal;
  /** Bound by authenticated callback state, never accepted in the model's payload. */
  invocation?: { threadId: string; triggerMessageId?: string };
}
export interface MatterSourceReaders {
  messageStore: Pick<IMessageStore, 'getById' | 'getMatterSourceMessages'>;
  threadStore: Pick<IThreadStore, 'get' | 'list' | 'getMatterAccessThreads'>;
}
export class MatterMemoryError extends Error {
  constructor(
    readonly code:
      | 'not_available'
      | 'invalid_source'
      | 'stale_revision'
      | 'request_conflict'
      | 'invalid_cursor'
      | 'entry_superseded'
      | 'entry_retired',
    readonly detail?: { reason: string; hint: string; currentEntryId?: string },
  ) {
    super(code);
  }
}

async function readableMatterThread(
  readers: MatterSourceReaders,
  actor: MatterActor,
  threadId: string,
): Promise<Thread | null> {
  actor.signal?.throwIfAborted();
  const thread = await readers.threadStore.get(threadId);
  if (!thread || thread.deletedAt) return null;
  const access = await resolveThreadAccess({
    threadStore: readers.threadStore,
    thread,
    userId: actor.userId,
    request: { resource: 'transcript', action: 'read' },
  });
  return access.status === 200 ? thread : null;
}
export async function canReadMatterThread(
  readers: MatterSourceReaders,
  actor: MatterActor,
  threadId: string,
): Promise<boolean> {
  return (await readableMatterThread(readers, actor, threadId)) !== null;
}

type MatterSourceThread = Pick<Thread, 'id' | 'createdBy' | 'deletedAt'>;

/**
 * Source admission is the exact-read rule (callback get-message), not public reply-parent
 * eligibility: an admitted system message such as a watcher delivery may be a source.
 * A watcher delivery admits only the cat it addresses; its owner reads every delivery in the thread.
 */
function isAdmittedMatterSource(message: StoredMessage, actor: MatterActor, thread: MatterSourceThread): boolean {
  if (!isTimelinePublished(message) || !canViewMessage(message, actor.viewer)) return false;
  const admitted = (catId?: string) =>
    isAdmittedSystemSource(message, { userId: actor.userId, thread, catId, purpose: 'read' });
  if (actor.viewer.type === 'cat') return admitted(actor.viewer.catId);
  return admitted() || (message.extra?.targetCats ?? []).some((catId) => admitted(catId));
}

export function matterDigest(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}

export function validateLoadedMatterMessage(
  message: StoredMessage | null | undefined,
  actor: MatterActor,
  coordinate: { threadId: string; messageId: string },
  thread: MatterSourceThread,
): StoredMessage | null {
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
  if (!isAdmittedMatterSource(message, actor, thread)) return null;
  if (actor.publicReply && !canQuoteInPublicReply(message)) return null;
  return message;
}

/** Exact-source admission intentionally does not consult index.current or search. */
export async function readMatterMessage(
  readers: MatterSourceReaders,
  actor: MatterActor,
  coordinate: { threadId: string; messageId: string },
): Promise<StoredMessage | null> {
  actor.signal?.throwIfAborted();
  const thread = await readableMatterThread(readers, actor, coordinate.threadId);
  if (!thread) return null;
  const message = await readers.messageStore.getById(coordinate.messageId);
  actor.signal?.throwIfAborted();
  return validateLoadedMatterMessage(message, actor, coordinate, thread);
}

interface RawSegment {
  text: string;
  contentBlockIndex?: number;
  attachment?: QuoteContextAttachment;
}
function rawSegment(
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

function coordinateFor(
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
export function matchesMatterSourceSelection(
  message: StoredMessage,
  selection: import('@cat-cafe/shared').MemoryMessageSelection,
): boolean {
  const { expectedRevision, ...input } = selection;
  const source = { threadId: message.threadId, messageId: message.id, ...input };
  const segment = rawSegment(message, source);
  return Boolean(segment && coordinateFor(message, source, segment).sourceRevision === expectedRevision);
}

/**
 * Writer-supplied coordinates only. Cross-thread deliveries are stored in the recipient thread:
 * name that thread when this actor could cite the message there; anything else stays opaque.
 */
export async function unavailableMatterSourceError(
  readers: MatterSourceReaders,
  actor: MatterActor,
  cited: { threadId: string; messageId: string },
): Promise<MatterMemoryError> {
  const stored = await readers.messageStore.getById(cited.messageId);
  actor.signal?.throwIfAborted();
  if (
    stored &&
    stored.threadId !== cited.threadId &&
    stored.userId === actor.userId &&
    (await readMatterMessage(readers, actor, { threadId: stored.threadId, messageId: cited.messageId }))
  )
    return new MatterMemoryError('invalid_source', {
      reason: 'thread_mismatch',
      hint: `This message is stored in thread ${stored.threadId}, not ${cited.threadId}. Cross-thread deliveries are stored in the recipient thread; retry with threadId ${stored.threadId} and the same messageId.`,
    });
  return new MatterMemoryError('not_available');
}

export async function captureMatterSource(
  readers: MatterSourceReaders,
  actor: MatterActor,
  input: MatterSourceInput,
): Promise<MatterSourceCoordinate> {
  const message = await readMatterMessage(readers, actor, input);
  if (!message) throw await unavailableMatterSourceError(readers, actor, input);
  const segment = rawSegment(message, input, true)!;
  if (input.end > segment.text.length || input.start >= input.end || input.start < 0)
    throw new MatterMemoryError('invalid_source', {
      reason: 'range',
      hint: `Use raw UTF-16 offsets inside this segment (length ${segment.text.length}), with 0 <= start < end <= length; end is exclusive.`,
    });
  if (segment.text.slice(input.start, input.end) !== input.quote)
    throw new MatterMemoryError('invalid_source', {
      reason: 'quote_mismatch',
      hint: 'quote does not match the selected raw text, including whitespace. Reread the original and correct the range/text, or write summary with a thread/message pointer instead.',
    });
  return coordinateFor(message, input, segment);
}

/** Owner's copy/paste selection resolves to the same lossless coordinate used by callback writers. */
export async function findMatterSourceSelection(
  readers: MatterSourceReaders,
  actor: MatterActor,
  input: { threadId: string; messageId: string; quote: string },
): Promise<MatterSourceInput> {
  const message = await readMatterMessage(readers, actor, input);
  if (!message) throw await unavailableMatterSourceError(readers, actor, input);
  const candidates: Array<{
    segment: MatterSourceInput['segment'];
    contentBlockIndex?: number;
    attachmentId?: string;
    text: string;
  }> = [];
  if (!message.contentBlocks?.length) candidates.push({ segment: 'body', text: message.content });
  for (const [contentBlockIndex, block] of (message.contentBlocks ?? []).entries()) {
    if (block.type === 'text') candidates.push({ segment: 'body', contentBlockIndex, text: block.text });
    if (block.type === 'context_attachment' && block.attachment.kind === 'quote') {
      candidates.push(
        {
          segment: 'quote_comment',
          contentBlockIndex,
          attachmentId: block.attachment.id,
          text: block.attachment.comment ?? '',
        },
        { segment: 'quote_text', contentBlockIndex, attachmentId: block.attachment.id, text: block.attachment.text },
      );
    }
  }
  const matches: MatterSourceInput[] = [];
  for (const { text, ...coordinate } of candidates) {
    const start = text.indexOf(input.quote);
    if (start < 0) continue;
    if (start !== text.lastIndexOf(input.quote)) throw new MatterMemoryError('invalid_source');
    matches.push({ ...input, ...coordinate, start, end: start + input.quote.length });
  }
  if (matches.length !== 1) throw new MatterMemoryError('invalid_source');
  return matches[0]!;
}

export function extractMatterQuoteAttachmentTarget(
  message: StoredMessage,
  source: MatterSourceCoordinate,
): { threadId: string; messageId: string } | null {
  if (source.segment !== 'quote_text') return null;
  const segment = rawSegment(message, source);
  if (!segment || coordinateFor(message, source, segment).sourceRevision !== source.sourceRevision) return null;
  const attachment = segment.attachment;
  if (
    attachment?.source.kind === 'message' &&
    !attachment.source.artifactFile &&
    attachment.selectionStart !== undefined &&
    attachment.selectionEnd !== undefined
  ) {
    return { threadId: attachment.source.threadId, messageId: attachment.source.messageId };
  }
  return null;
}

export function projectLoadedMatterSource(
  message: StoredMessage,
  source: MatterSourceCoordinate,
  quotedMessage: StoredMessage | null,
): {
  sourceStatus: 'current' | 'changed';
  quote?: string;
  verifiedQuotedAuthor?: MessageFrom;
} {
  const segment = rawSegment(message, source);
  if (!segment || coordinateFor(message, source, segment).sourceRevision !== source.sourceRevision) {
    return { sourceStatus: 'changed' };
  }
  const result: { sourceStatus: 'current'; quote: string; verifiedQuotedAuthor?: MessageFrom } = {
    sourceStatus: 'current',
    quote: segment.text.slice(source.start, source.end),
  };
  const attachment = segment.attachment;
  if (
    quotedMessage &&
    source.segment === 'quote_text' &&
    attachment?.source.kind === 'message' &&
    !attachment.source.artifactFile &&
    attachment.selectionStart !== undefined &&
    attachment.selectionEnd !== undefined
  ) {
    const body = rawSegment(quotedMessage, {
      ...source,
      segment: 'body',
      contentBlockIndex: undefined,
      attachmentId: undefined,
    });
    if (body && body.text.slice(attachment.selectionStart, attachment.selectionEnd) === attachment.text) {
      result.verifiedQuotedAuthor = messageFrom(quotedMessage);
    }
  }
  return result;
}

export async function projectMatterSource(
  readers: MatterSourceReaders,
  actor: MatterActor,
  source: MatterSourceCoordinate,
): Promise<{
  sourceStatus: 'current' | 'changed';
  quote?: string;
  verifiedQuotedAuthor?: MessageFrom;
} | null> {
  const message = await readMatterMessage(readers, actor, source);
  if (!message) return null;
  const target = extractMatterQuoteAttachmentTarget(message, source);
  const quoted = target ? await readMatterMessage(readers, actor, target) : null;
  return projectLoadedMatterSource(message, source, quoted);
}
