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
  const catalogueHit = catalogue.status === 'found' ? catalogue.coordinates : undefined;
  // Only a catalogue card that already carries a message anchor is a complete
  // answer; an unanchored card must not shortcut the message scan.
  if (catalogueHit?.messageId) return { status: 'found', coordinates: catalogueHit };
  const messages = await scanMessages(input.contentRef, input.threads, deps);
  if (messages.status === 'found') {
    return {
      status: 'found',
      coordinates: catalogueHit ? mergeHits(catalogueHit, messages.coordinates) : messages.coordinates,
    };
  }
  // An unfinished message scan cannot prove "there is no message anchor", so an
  // unanchored catalogue card must NOT be returned as if it were complete.
  if (messages.status === 'incomplete') return { status: 'incomplete' };
  if (catalogueHit) return { status: 'found', coordinates: catalogueHit };
  if (catalogue.status === 'incomplete') return { status: 'incomplete' };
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
  // Phase 1: the first page of EVERY member, so one deep conversation cannot
  // starve the rest.
  const pending: Array<{ threadId: string; after: string; snapshot: string }> = [];
  for (const threadId of threadIds) {
    const page = await deps.readCataloguePage({ threadId });
    const hit = page.artifacts.find((artifact) => artifact.work?.contentRef === contentRef);
    if (hit) return { status: 'found', coordinates: coordinates(threadId, hit) };
    if (page.nextCursor) pending.push({ threadId, after: page.nextCursor, snapshot: page.snapshot });
  }
  // Phase 2: continuation pages spend the shared allowance.
  const budget = { pages: CATALOGUE_CONTINUATION_PAGES };
  for (const entry of pending) {
    const result = await drainCatalogue(entry, contentRef, deps, budget);
    if (result.status !== 'missing') return result;
  }
  return { status: 'missing' };
}

async function drainCatalogue(
  entry: { threadId: string; after: string; snapshot: string },
  contentRef: string,
  deps: SourceScanDeps,
  budget: { pages: number },
): Promise<SourceLookupResult> {
  let after = entry.after;
  let snapshot = entry.snapshot;
  while (budget.pages > 0) {
    budget.pages -= 1;
    const page = await deps.readCataloguePage({ threadId: entry.threadId, after, snapshot });
    const hit = page.artifacts.find((artifact) => artifact.work?.contentRef === contentRef);
    if (hit) return { status: 'found', coordinates: coordinates(entry.threadId, hit) };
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
  // Phase 1: the first page of EVERY member, so one endless conversation cannot
  // consume the allowance before the others are even looked at.
  const pending: Array<{ threadId: string; title: string; before: { timestamp: number; id: string } }> = [];
  for (const thread of threads) {
    const page = await deps.readMessagePage({ threadId: thread.threadId });
    const hit = await findInMessages(page, thread.threadId, thread.title, contentRef, deps);
    if (hit) return { status: 'found', coordinates: hit };
    if (!page.exhausted && page.nextCursor) {
      pending.push({
        threadId: thread.threadId,
        title: thread.title,
        before: { timestamp: page.nextCursor.timestamp, id: page.nextCursor.id },
      });
    }
  }
  // Phase 2: continuation pages spend the shared allowance.
  const budget = { pages: MESSAGE_CONTINUATION_PAGES };
  for (const entry of pending) {
    const result = await drainMessages(entry, contentRef, deps, budget);
    if (result.status !== 'missing') return result;
  }
  return { status: 'missing' };
}

async function findInMessages(
  page: MessageSourcePage,
  threadId: string,
  threadTitle: string,
  contentRef: string,
  deps: SourceScanDeps,
): Promise<SourceWorkCoordinates | null> {
  const projected = await projectMessages(page.messages, threadId, threadTitle, deps);
  const hit = projected.find((artifact) => artifact.work?.contentRef === contentRef);
  return hit ? coordinates(threadId, hit) : null;
}

async function projectMessages(
  messages: readonly StoredMessage[],
  threadId: string,
  threadTitle: string,
  deps: SourceScanDeps,
): Promise<GlobalArtifactDTO[]> {
  return deps.projectLineage({
    artifacts: messages.flatMap((message) =>
      deps
        .projectMessage({ message, threadId, threadTitle })
        .map((artifact) => ({ ...artifact, threadId, threadTitle })),
    ),
  });
}

async function drainMessages(
  entry: { threadId: string; title: string; before: { timestamp: number; id: string } },
  contentRef: string,
  deps: SourceScanDeps,
  budget: { pages: number },
): Promise<SourceLookupResult> {
  let before: { timestamp: number; id: string } | undefined = entry.before;
  while (budget.pages > 0) {
    budget.pages -= 1;
    const page = await deps.readMessagePage({ threadId: entry.threadId, ...(before ? { before } : {}) });
    const hit = await findInMessages(page, entry.threadId, entry.title, contentRef, deps);
    if (hit) return { status: 'found', coordinates: hit };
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
