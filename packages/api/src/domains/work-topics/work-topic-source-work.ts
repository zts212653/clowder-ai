/**
 * Fill a delivery's source-work coordinates.
 *
 * A save may name only `sourceWorkContentRef`; the delivery card is the single
 * presentation for that work, so it must still keep the original conversation /
 * message jump and the saved version. The Host resolves them from the topic's own
 * collected works at save time (owner-scoped), never from client-supplied labels.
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

export async function enrichDeliverySource<T extends DeliverySourceInput>(
  input: T,
  resolve: ((contentRef: string) => Promise<ResolvedSourceWork | null>) | undefined,
): Promise<T> {
  const contentRef = input.sourceWorkContentRef;
  if (!contentRef || !resolve) return input;
  const complete =
    input.sourceThreadId !== undefined &&
    input.sourceMessageId !== undefined &&
    input.sourceWorkOwnerRevision !== undefined;
  if (complete) return input;
  const resolved = await resolve(contentRef);
  if (!resolved) return input;
  return {
    ...input,
    ...(input.sourceThreadId === undefined && resolved.threadId ? { sourceThreadId: resolved.threadId } : {}),
    ...(input.sourceMessageId === undefined && resolved.messageId ? { sourceMessageId: resolved.messageId } : {}),
    ...(input.sourceWorkOwnerRevision === undefined && resolved.ownerRevision !== undefined
      ? { sourceWorkOwnerRevision: resolved.ownerRevision }
      : {}),
  };
}
