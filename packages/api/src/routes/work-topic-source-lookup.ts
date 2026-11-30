export interface SourceWorkCoordinates {
  readonly threadId?: string;
  readonly messageId?: string;
  readonly ownerRevision?: number;
}

/** The only fields the lookup needs from one artifact (F309 work + message anchor). */
export interface SourceWorkCandidate {
  readonly sourceMessageId?: string | null;
  readonly work?: { readonly contentRef: string; readonly ownerRevision: number } | null;
}

/** One bounded page of a conversation's works (the F309 catalogue shape). */
export interface SourceWorkPage {
  readonly artifacts: readonly SourceWorkCandidate[];
  readonly nextCursor?: string;
}

/** Pages scanned per conversation before giving up on that conversation. */
const MAX_PAGES_PER_THREAD = 5;

/**
 * Resolve a work's jump coordinates by scanning the owner's authorized
 * conversations for its fixed `contentRef`.
 *
 * The topic's history pages already prove these works are visible, so the lookup
 * must NOT be restricted to a "recent" window: it walks every member conversation
 * (paged) until the contentRef is found. `readPage` is the authenticated F309
 * catalogue read, so the coordinates stay owner-scoped.
 */
export async function findSourceWorkAcrossThreads(input: {
  threadIds: readonly string[];
  contentRef: string;
  readPage(threadId: string, after?: string): Promise<SourceWorkPage>;
}): Promise<SourceWorkCoordinates | null> {
  for (const threadId of input.threadIds) {
    const hit = await findInThread(threadId, input.contentRef, input.readPage);
    if (hit) return hit;
  }
  return null;
}

async function findInThread(
  threadId: string,
  contentRef: string,
  readPage: (threadId: string, after?: string) => Promise<SourceWorkPage>,
): Promise<SourceWorkCoordinates | null> {
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES_PER_THREAD; page += 1) {
    const pageResult = await readPage(threadId, after);
    const hit = pageResult.artifacts.find((artifact) => artifact.work?.contentRef === contentRef);
    if (hit) {
      return {
        threadId,
        ...(hit.sourceMessageId ? { messageId: hit.sourceMessageId } : {}),
        ...(hit.work?.ownerRevision !== undefined ? { ownerRevision: hit.work.ownerRevision } : {}),
      };
    }
    if (!pageResult.nextCursor) return null;
    after = pageResult.nextCursor;
  }
  return null;
}
