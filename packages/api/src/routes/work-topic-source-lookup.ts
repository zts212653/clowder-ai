import type { GlobalArtifactDTO, ThreadArtifactDTO } from '@cat-cafe/shared';
import type { StoredMessage } from '../domains/cats/services/stores/ports/MessageStore.js';

export interface SourceWorkCoordinates {
  readonly threadId?: string;
  readonly messageId?: string;
  readonly ownerRevision?: number;
}

export type SourceLookupResult =
  | { readonly status: 'found'; readonly coordinates: SourceWorkCoordinates }
  | { readonly status: 'missing' }
  /** The scan budget ran out, so "missing" cannot be claimed. */
  | { readonly status: 'incomplete' };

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

/** Extra continuation pages beyond the guaranteed first page of every member. */
const CATALOGUE_CONTINUATION_PAGES = 1_000;
const MESSAGE_CONTINUATION_PAGES = 1_000;
/** Hard cap so one pathological save cannot scan forever. */
const MAX_TOTAL_PAGES = 5_000;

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
 * The FIRST page of every member is always scanned (the topic supports hundreds of
 * members); continuation pages get a fixed allowance. If that allowance runs out
 * before the work is found, the result is `incomplete` — never a silent "missing".
 */
export async function findSourceWorkAcrossTopic(
  input: {
    contentRef: string;
    threads: readonly { readonly threadId: string; readonly title: string }[];
    catalogueThreadIds: readonly string[];
  },
  deps: SourceScanDeps,
): Promise<SourceLookupResult> {
  const catalogue = await scanCatalogue(input.contentRef, input.catalogueThreadIds, deps);
  if (catalogue.status === 'found' && catalogue.coordinates.messageId) return catalogue;
  const messages = await scanMessages(input.contentRef, input.threads, deps);
  if (catalogue.status === 'found' && messages.status === 'found') {
    return { status: 'found', coordinates: mergeHits(catalogue.coordinates, messages.coordinates) };
  }
  if (messages.status === 'found') return messages;
  if (catalogue.status === 'found') return catalogue;
  if (catalogue.status === 'incomplete' || messages.status === 'incomplete') return { status: 'incomplete' };
  return { status: 'missing' };
}

function mergeHits(catalogue: SourceWorkCoordinates, messages: SourceWorkCoordinates): SourceWorkCoordinates {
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
): Promise<SourceLookupResult> {
  const budget = { pages: Math.min(threadIds.length + CATALOGUE_CONTINUATION_PAGES, MAX_TOTAL_PAGES) };
  for (const threadId of threadIds) {
    const hit = await findInCatalogue(threadId, contentRef, deps, budget);
    if (hit.status !== 'missing') return hit;
  }
  return budget.pages <= 0 ? { status: 'incomplete' } : { status: 'missing' };
}

async function findInCatalogue(
  threadId: string,
  contentRef: string,
  deps: SourceScanDeps,
  budget: { pages: number },
): Promise<SourceLookupResult> {
  let after: string | undefined;
  let snapshot: string | undefined;
  while (budget.pages > 0) {
    budget.pages -= 1;
    const page = await deps.readCataloguePage({
      threadId,
      ...(after ? { after } : {}),
      ...(snapshot ? { snapshot } : {}),
    });
    const hit = page.artifacts.find((artifact) => artifact.work?.contentRef === contentRef);
    if (hit) return { status: 'found', coordinates: coordinates(threadId, hit) };
    if (!page.nextCursor) return { status: 'missing' };
    after = page.nextCursor;
    snapshot = page.snapshot;
  }
  return { status: 'incomplete' };
}

async function scanMessages(
  contentRef: string,
  threads: readonly { readonly threadId: string; readonly title: string }[],
  deps: SourceScanDeps,
): Promise<SourceLookupResult> {
  const budget = { pages: Math.min(threads.length + MESSAGE_CONTINUATION_PAGES, MAX_TOTAL_PAGES) };
  for (const thread of threads) {
    const hit = await findInMessages(thread.threadId, thread.title, contentRef, deps, budget);
    if (hit.status !== 'missing') return hit;
  }
  return budget.pages <= 0 ? { status: 'incomplete' } : { status: 'missing' };
}

async function findInMessages(
  threadId: string,
  threadTitle: string,
  contentRef: string,
  deps: SourceScanDeps,
  budget: { pages: number },
): Promise<SourceLookupResult> {
  let before: { timestamp: number; id?: string } | undefined;
  while (budget.pages > 0) {
    budget.pages -= 1;
    const page = await deps.readMessagePage({ threadId, ...(before ? { before } : {}) });
    const projected = await deps.projectLineage({
      artifacts: page.messages.flatMap((message) =>
        deps
          .projectMessage({ message, threadId, threadTitle })
          .map((artifact) => ({ ...artifact, threadId, threadTitle })),
      ),
    });
    const hit = projected.find((artifact) => artifact.work?.contentRef === contentRef);
    if (hit) return { status: 'found', coordinates: coordinates(threadId, hit) };
    if (page.exhausted || !page.nextCursor) return { status: 'missing' };
    before = { timestamp: page.nextCursor.timestamp, id: page.nextCursor.id };
  }
  return { status: 'incomplete' };
}

function coordinates(threadId: string, artifact: SourceWorkCandidate): SourceWorkCoordinates {
  return {
    threadId,
    ...(artifact.sourceMessageId ? { messageId: artifact.sourceMessageId } : {}),
    ...(artifact.work?.ownerRevision !== undefined ? { ownerRevision: artifact.work.ownerRevision } : {}),
  };
}
