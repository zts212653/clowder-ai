import type { GlobalArtifactDTO, ThreadArtifactDTO } from '@cat-cafe/shared';
import type { StoredMessage } from '../domains/cats/services/stores/ports/MessageStore.js';

export interface SourceWorkCoordinates {
  readonly threadId?: string;
  readonly messageId?: string;
  readonly ownerRevision?: number;
}

/** The only fields the lookup needs from one artifact. */
export interface SourceWorkCandidate {
  readonly sourceMessageId?: string | null;
  readonly work?: { readonly contentRef: string; readonly ownerRevision: number } | null;
}

export interface CatalogueSourcePage {
  readonly artifacts: readonly SourceWorkCandidate[];
  readonly snapshot: string;
  readonly nextCursor?: string;
}

export interface MessageSourcePage {
  readonly messages: readonly StoredMessage[];
  readonly nextCursor?: { readonly timestamp: number; readonly id: string };
  readonly exhausted: boolean;
}

export interface SourceScanDeps {
  readCataloguePage(input: {
    threadId: string;
    after?: string;
    /** Required by the F309 catalogue whenever `after` is present. */
    snapshot?: string;
  }): Promise<CatalogueSourcePage>;
  readMessagePage(input: {
    threadId: string;
    before?: { readonly timestamp: number; readonly id?: string };
  }): Promise<MessageSourcePage>;
  /** The same message -> artifact projection the works endpoint uses. */
  projectMessages(input: {
    messages: readonly StoredMessage[];
    threadId: string;
    threadTitle: string;
  }): ThreadArtifactDTO[];
  /** F309 work lineage projection (adds `work.contentRef`). */
  projectLineage(input: { artifacts: GlobalArtifactDTO[] }): Promise<GlobalArtifactDTO[]>;
}

/** Global safety bounds for one save's source lookup (not a recency window). */
const MAX_CATALOGUE_PAGES = 1_000;
const MAX_MESSAGE_PAGES = 200;

/**
 * Resolve a work's jump coordinates by its fixed `contentRef` across every member
 * conversation of a topic.
 *
 * Two sources must be covered because the works endpoint shows both:
 *  - the F309 catalogue (independent works), paged with its own snapshot contract;
 *  - message-origin works, which only carry `work.contentRef` after lineage
 *    projection, so messages are scanned and projected here too.
 */
export async function findSourceWorkAcrossTopic(
  input: {
    contentRef: string;
    threads: readonly { readonly threadId: string; readonly title: string }[];
    /** Threads that may expose the work through the F309 catalogue. */
    catalogueThreadIds: readonly string[];
  },
  deps: SourceScanDeps,
): Promise<SourceWorkCoordinates | null> {
  const titles = new Map(input.threads.map((thread) => [thread.threadId, thread.title]));
  const catalogueHit = await scanCatalogue(input.contentRef, input.catalogueThreadIds, deps);
  if (catalogueHit) return catalogueHit;
  return scanMessages(input.contentRef, input.threads, titles, deps);
}

async function scanCatalogue(
  contentRef: string,
  threadIds: readonly string[],
  deps: SourceScanDeps,
): Promise<SourceWorkCoordinates | null> {
  let budget = MAX_CATALOGUE_PAGES;
  for (const threadId of threadIds) {
    let after: string | undefined;
    let snapshot: string | undefined;
    while (budget > 0) {
      budget -= 1;
      const page = await deps.readCataloguePage({
        threadId,
        ...(after ? { after } : {}),
        ...(snapshot ? { snapshot } : {}),
      });
      const hit = page.artifacts.find((artifact) => artifact.work?.contentRef === contentRef);
      if (hit) return coordinates(threadId, hit);
      if (!page.nextCursor) break;
      after = page.nextCursor;
      snapshot = page.snapshot;
    }
  }
  return null;
}

async function scanMessages(
  contentRef: string,
  threads: readonly { readonly threadId: string; readonly title: string }[],
  titles: ReadonlyMap<string, string>,
  deps: SourceScanDeps,
): Promise<SourceWorkCoordinates | null> {
  let budget = MAX_MESSAGE_PAGES;
  for (const thread of threads) {
    let before: { timestamp: number; id?: string } | undefined;
    while (budget > 0) {
      budget -= 1;
      const page = await deps.readMessagePage({ threadId: thread.threadId, ...(before ? { before } : {}) });
      const projected = await deps.projectLineage({
        artifacts: deps
          .projectMessages({
            messages: page.messages,
            threadId: thread.threadId,
            threadTitle: titles.get(thread.threadId) ?? thread.threadId,
          })
          .map((artifact) => ({ ...artifact, threadId: thread.threadId, threadTitle: thread.title })),
      });
      const hit = projected.find((artifact) => artifact.work?.contentRef === contentRef);
      if (hit) return coordinates(thread.threadId, hit);
      if (page.exhausted || !page.nextCursor) break;
      before = { timestamp: page.nextCursor.timestamp, id: page.nextCursor.id };
    }
  }
  return null;
}

function coordinates(threadId: string, artifact: SourceWorkCandidate): SourceWorkCoordinates {
  return {
    threadId,
    ...(artifact.sourceMessageId ? { messageId: artifact.sourceMessageId } : {}),
    ...(artifact.work?.ownerRevision !== undefined ? { ownerRevision: artifact.work.ownerRevision } : {}),
  };
}
