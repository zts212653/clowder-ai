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
  /** The same message -> artifact projection the works endpoint uses, for ONE message. */
  projectMessage(input: {
    message: StoredMessage;
    threadId: string;
    threadTitle: string;
  }): readonly ThreadArtifactDTO[];
  /** F309 work lineage projection (adds `work.contentRef`). */
  projectLineage(input: { artifacts: GlobalArtifactDTO[] }): Promise<GlobalArtifactDTO[]>;
}

/** Global safety bounds for one save's source lookup (not a recency window). */
const MAX_CATALOGUE_PAGES = 1_000;
const MAX_MESSAGE_PAGES = 200;

/**
 * Project every artifact of one message.
 *
 * The aggregator caps at `limit` and reports `total`; the works endpoint pages
 * with the page's artifact limit, so a message with more files than that limit can
 * still be fully listed on its history page. The save lookup must not silently
 * stop at a small fixed cap, so it re-projects at `total` when the first pass was
 * truncated.
 */
export function projectAllMessageArtifacts(
  message: StoredMessage,
  limit: number,
  project: (
    message: StoredMessage,
    limit: number,
  ) => {
    readonly artifacts: readonly ThreadArtifactDTO[];
    readonly total: number;
  },
): readonly ThreadArtifactDTO[] {
  const first = project(message, limit);
  if (first.total <= first.artifacts.length) return first.artifacts;
  return project(message, first.total).artifacts;
}

/**
 * Resolve a work's jump coordinates by its fixed `contentRef` across every member
 * conversation of a topic.
 *
 * Two sources must be covered because the works endpoint shows both:
 *  - the F309 catalogue (independent works), paged with its own snapshot contract;
 *  - message-origin works, which only carry `work.contentRef` after lineage
 *    projection, so messages are scanned and projected here too.
 *
 * A catalogue card may have no message anchor; the message scan carries one, so a
 * message hit wins over a message-less catalogue hit.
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
  const catalogueHit = await scanCatalogue(input.contentRef, input.catalogueThreadIds, deps);
  // A catalogue card with a real message anchor is already the best answer.
  if (catalogueHit?.messageId) return catalogueHit;
  const messageHit = await scanMessages(input.contentRef, input.threads, deps);
  return mergeHits(catalogueHit, messageHit);
}

function mergeHits(
  catalogue: SourceWorkCoordinates | null,
  messages: SourceWorkCoordinates | null,
): SourceWorkCoordinates | null {
  if (!catalogue) return messages;
  if (!messages) return catalogue;
  return {
    threadId: messages.threadId ?? catalogue.threadId,
    ...pick('messageId', messages, catalogue),
    ...pick('ownerRevision', messages, catalogue),
  };
}

function pick<K extends 'messageId' | 'ownerRevision'>(
  key: K,
  messages: SourceWorkCoordinates,
  catalogue: SourceWorkCoordinates,
): { [P in K]?: SourceWorkCoordinates[P] } {
  const fromMessages = messages[key];
  if (fromMessages !== undefined) return { [key]: fromMessages } as { [P in K]?: SourceWorkCoordinates[P] };
  const fromCatalogue = catalogue[key];
  return fromCatalogue !== undefined ? ({ [key]: fromCatalogue } as { [P in K]?: SourceWorkCoordinates[P] }) : {};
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
  deps: SourceScanDeps,
): Promise<SourceWorkCoordinates | null> {
  let budget = MAX_MESSAGE_PAGES;
  for (const thread of threads) {
    let before: { timestamp: number; id?: string } | undefined;
    while (budget > 0) {
      budget -= 1;
      const page = await deps.readMessagePage({ threadId: thread.threadId, ...(before ? { before } : {}) });
      const projected = await deps.projectLineage({
        artifacts: page.messages.flatMap((message) =>
          deps
            .projectMessage({ message, threadId: thread.threadId, threadTitle: thread.title })
            .map((artifact) => ({ ...artifact, threadId: thread.threadId, threadTitle: thread.title })),
        ),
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
