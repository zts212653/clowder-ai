import { WORK_TOPIC_ERROR_CODES } from '@cat-cafe/shared';
import { WorkTopicError } from './work-topic-errors.js';

/**
 * Fill a delivery's source-work coordinates.
 *
 * A save may name only `sourceWorkContentRef`; the delivery card is the single
 * presentation for that work, so it must still keep the original conversation /
 * message jump and the saved version. The Host resolves them from the topic's own
 * collected works at save time (owner-scoped), never from client-supplied labels.
 *
 * If the resolver could not finish scanning, the save fails explicitly instead of
 * writing a ledger card that pretends the work has no origin.
 */
export interface DeliverySourceInput {
  readonly sourceThreadId?: string;
  readonly sourceMessageId?: string;
  readonly sourceWorkContentRef?: string;
  readonly sourceWorkOwnerRevision?: number;
}

export interface ResolvedSourceWork {
  readonly threadId?: string;
  readonly messageId?: string;
  readonly ownerRevision?: number;
}

export type DeliverySourceResolution =
  | { readonly status: 'found'; readonly coordinates: ResolvedSourceWork }
  | { readonly status: 'missing' }
  | { readonly status: 'incomplete' };

export async function enrichDeliverySource<T extends DeliverySourceInput>(
  input: T,
  resolve: ((contentRef: string) => Promise<DeliverySourceResolution>) | undefined,
): Promise<T> {
  const contentRef = input.sourceWorkContentRef;
  if (!contentRef || !resolve) return input;
  const complete =
    input.sourceThreadId !== undefined &&
    input.sourceMessageId !== undefined &&
    input.sourceWorkOwnerRevision !== undefined;
  if (complete) return input;
  const resolution = await resolve(contentRef);
  if (resolution.status === 'incomplete') {
    throw new WorkTopicError(
      WORK_TOPIC_ERROR_CODES.SOURCE_LOOKUP_INCOMPLETE,
      'Source work lookup did not finish; the delivery was not saved',
    );
  }
  if (resolution.status === 'missing') return input;
  const resolved = resolution.coordinates;
  return {
    ...input,
    ...(input.sourceThreadId === undefined && resolved.threadId ? { sourceThreadId: resolved.threadId } : {}),
    ...(input.sourceMessageId === undefined && resolved.messageId ? { sourceMessageId: resolved.messageId } : {}),
    ...(input.sourceWorkOwnerRevision === undefined && resolved.ownerRevision !== undefined
      ? { sourceWorkOwnerRevision: resolved.ownerRevision }
      : {}),
  };
}
