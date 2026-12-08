import type { MatterSourceCoordinate, MatterSourceInput, MessageFrom } from '@cat-cafe/shared';
import {
  type ConversationSourceActor,
  type ConversationSourceReaders,
  canReadConversationSourceThread as canReadMatterThread,
  readConversationSourceMessage as readMatterMessage,
} from '../../cats/services/session/source/conversation-source-access.js';
import {
  projectMessageSelectionCoordinate as coordinateFor,
  MatterMemoryError,
  matchesMatterSourceSelection,
  matterDigest,
  readMessageSelectionSegment as rawSegment,
} from '../../cats/services/session/source/message-selection-coordinate.js';
import { messageFrom } from '../../cats/services/stores/message-from.js';

export { canReadMatterThread, readMatterMessage };
export type MatterSourceReaders = ConversationSourceReaders;

export interface MatterActor extends ConversationSourceActor {
  /** Bound by authenticated callback state, never accepted in the model's payload. */
  invocation?: { threadId: string; triggerMessageId?: string };
}
export { MatterMemoryError, matterDigest, matchesMatterSourceSelection };

export async function captureMatterSource(
  readers: MatterSourceReaders,
  actor: MatterActor,
  input: MatterSourceInput,
): Promise<MatterSourceCoordinate> {
  const message = await readMatterMessage(readers, actor, input);
  if (!message) throw new MatterMemoryError('not_available');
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
  if (!message) throw new MatterMemoryError('not_available');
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
  const segment = rawSegment(message, source);
  if (!segment || coordinateFor(message, source, segment).sourceRevision !== source.sourceRevision)
    return { sourceStatus: 'changed' };
  const result: { sourceStatus: 'current'; quote: string; verifiedQuotedAuthor?: MessageFrom } = {
    sourceStatus: 'current',
    quote: segment.text.slice(source.start, source.end),
  };
  const attachment = segment.attachment;
  if (
    source.segment === 'quote_text' &&
    attachment?.source.kind === 'message' &&
    !attachment.source.artifactFile &&
    attachment.selectionStart !== undefined &&
    attachment.selectionEnd !== undefined
  ) {
    const quoted = await readMatterMessage(readers, actor, attachment.source);
    if (quoted) {
      const body = rawSegment(quoted, {
        ...source,
        segment: 'body',
        contentBlockIndex: undefined,
        attachmentId: undefined,
      });
      if (body && body.text.slice(attachment.selectionStart, attachment.selectionEnd) === attachment.text) {
        result.verifiedQuotedAuthor = messageFrom(quoted);
      }
    }
  }
  return result;
}
