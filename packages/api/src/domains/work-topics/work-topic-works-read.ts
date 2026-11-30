import type { GlobalArtifactDTO, GlobalArtifactsResponse, WorkTopicDelivery } from '@cat-cafe/shared';
import { WORK_TOPIC_ERROR_CODES } from '@cat-cafe/shared';
import type { IWorkTopicStore } from './store/WorkTopicStore.js';
import { WorkTopicError } from './work-topic-errors.js';
import type { WorkTopicService } from './work-topic-service.js';
import {
  compareWorkTopicPositions,
  computeWorkTopicWorksScope,
  mergeWorkTopicWorks,
  positionOf,
  type WorkTopicWorkCard,
  type WorkTopicWorksPosition,
} from './work-topic-works.js';

/** Cards per topic page (both tracks share this one page unit). */
export const WORK_TOPIC_WORKS_PAGE_SIZE = 20;
/** Artifact pages inspected per request while filling one card page. */
const MAX_ARTIFACT_PAGES_PER_REQUEST = 5;

export interface WorkTopicRecentWorksResponse {
  readonly artifacts: GlobalArtifactDTO[];
  readonly cards: WorkTopicWorkCard[];
  readonly deliveries: WorkTopicDelivery[];
  readonly workLineage: GlobalArtifactsResponse['workLineage'];
  readonly complete: boolean;
  readonly total: number;
  readonly membershipVersion: number;
  readonly scope: string;
}

/** One bounded history page, supplied by the caller's proven artifact reader. */
export interface WorkTopicArtifactPage {
  readonly artifacts: GlobalArtifactDTO[];
  readonly nextCursor?: string;
  readonly complete: boolean;
  readonly workLineage: GlobalArtifactsResponse['workLineage'];
}

export interface WorkTopicWorksPageNext {
  readonly after: WorkTopicWorksPosition;
  /** Cursor the next request must start its artifact read from. */
  readonly artifactCursor?: string;
}

export interface WorkTopicWorksPageResponse {
  readonly cards: WorkTopicWorkCard[];
  readonly artifacts: GlobalArtifactDTO[];
  readonly deliveries: WorkTopicDelivery[];
  readonly pageTotal: number;
  readonly next?: WorkTopicWorksPageNext;
  readonly workLineage: GlobalArtifactsResponse['workLineage'];
  readonly complete: boolean;
  readonly membershipVersion: number;
  readonly scope: string;
}

/**
 * Track A + track B read for one work topic.
 *
 * Track A only admits member conversations (a same-directory thread that is not a
 * member is never collected); track B is the explicit delivery ledger, which is
 * not subject to `isRecentWork()`'s cat-authored filter. The caller supplies the
 * bounded recent-works reader, so this domain module never imports the route
 * layer.
 */
export async function readWorkTopicRecentWorks(input: {
  userId: string;
  workTopicId: string;
  limit: number;
  scope?: string;
  workTopicService: WorkTopicService;
  workTopicStore: IWorkTopicStore;
  readRecent(memberThreadIds: ReadonlySet<string>): Promise<GlobalArtifactsResponse & { complete: boolean }>;
}): Promise<WorkTopicRecentWorksResponse> {
  const topic = await input.workTopicService.requireTopic(input.userId, input.workTopicId, { allowArchived: true });
  const membershipVersion = await input.workTopicStore.getMembershipVersion(topic.id);
  const scope = computeWorkTopicWorksScope({
    userId: input.userId,
    workTopicId: topic.id,
    membershipVersion,
  });
  if (input.scope && input.scope !== scope) {
    throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.CURSOR_SCOPE_CHANGED, 'Works cursor scope changed');
  }
  const members = new Set(await input.workTopicStore.listMembers(input.userId, topic.id));
  const recent = await input.readRecent(members);
  const deliveries = await input.workTopicStore.listDeliveries(topic.id);
  const cards = mergeWorkTopicWorks(recent.artifacts, deliveries);
  return {
    artifacts: recent.artifacts,
    cards: cards.slice(0, input.limit),
    deliveries,
    workLineage: recent.workLineage,
    complete: recent.complete,
    total: recent.total + deliveries.length,
    membershipVersion,
    scope,
  };
}

/**
 * Deliveries that may be shown without risking a second card on a later page.
 *
 * A delivery naming a work that has not been seen yet is HELD: its source work may
 * still appear on a later artifact page, where it belongs to a merged card. Once
 * the history is exhausted, every remaining delivery is shown (its source work is
 * genuinely outside the topic's collected works).
 */
function visibleDeliveries(
  deliveries: readonly WorkTopicDelivery[],
  artifacts: readonly GlobalArtifactDTO[],
  historyExhausted: boolean,
): WorkTopicDelivery[] {
  if (historyExhausted) return [...deliveries];
  const known = new Set(
    artifacts.map((artifact) => artifact.work?.contentRef).filter((ref): ref is string => Boolean(ref)),
  );
  return deliveries.filter((delivery) => !delivery.sourceWorkContentRef || known.has(delivery.sourceWorkContentRef));
}

/**
 * One page of the merged topic works stream.
 *
 * Both tracks are merged by work identity (F309 `contentRef`) BEFORE paging. The
 * cursor carries BOTH the last delivered card position and the artifact-page
 * cursor, so each request advances the bounded history read: page N+1 can reach
 * works older than the first page's window. Ordering, pagination and the cursor
 * comparison share one comparator, so a same-timestamp tie can never be dropped.
 */
async function collectHistoryWindow(
  input: { after?: WorkTopicWorksPosition; artifactCursor?: string; pageSize: number },
  deliveries: readonly WorkTopicDelivery[],
  readArtifactPage: (cursor?: string) => Promise<WorkTopicArtifactPage>,
): Promise<{
  artifacts: GlobalArtifactDTO[];
  startCursor?: string;
  nextArtifactCursor?: string;
  exhausted: boolean;
  workLineage: GlobalArtifactsResponse['workLineage'];
  remaining: WorkTopicWorkCard[];
}> {
  const startCursor = input.artifactCursor;
  let cursor = startCursor;
  let artifacts: GlobalArtifactDTO[] = [];
  let nextArtifactCursor: string | undefined;
  let exhausted = false;
  let workLineage: GlobalArtifactsResponse['workLineage'] = 'resolved';
  for (let fetched = 0; fetched < MAX_ARTIFACT_PAGES_PER_REQUEST; fetched++) {
    const historyPage = await readArtifactPage(cursor);
    artifacts = [...artifacts, ...historyPage.artifacts];
    workLineage = historyPage.workLineage;
    nextArtifactCursor = historyPage.nextCursor;
    exhausted = !historyPage.nextCursor;
    if (exhausted) break;
    const candidate = mergeWorkTopicWorks(artifacts, visibleDeliveries(deliveries, artifacts, false));
    if (after(candidate, input.after).length > input.pageSize) break;
    cursor = historyPage.nextCursor;
  }
  const merged = mergeWorkTopicWorks(artifacts, visibleDeliveries(deliveries, artifacts, exhausted));
  return {
    artifacts,
    ...(startCursor ? { startCursor } : {}),
    ...(nextArtifactCursor ? { nextArtifactCursor } : {}),
    exhausted,
    workLineage,
    remaining: after(merged, input.after),
  };
}

export async function readWorkTopicWorksPage(input: {
  userId: string;
  workTopicId: string;
  /** Scope from the cursor; a mismatch means membership changed under the pager. */
  cursorScope?: string;
  after?: WorkTopicWorksPosition;
  /** Artifact-page cursor to start from (empty = newest page). */
  artifactCursor?: string;
  pageSize?: number;
  workTopicService: WorkTopicService;
  workTopicStore: IWorkTopicStore;
  readArtifactPage(cursor?: string): Promise<WorkTopicArtifactPage>;
}): Promise<WorkTopicWorksPageResponse> {
  const topic = await input.workTopicService.requireTopic(input.userId, input.workTopicId, { allowArchived: true });
  const membershipVersion = await input.workTopicStore.getMembershipVersion(topic.id);
  const scope = computeWorkTopicWorksScope({
    userId: input.userId,
    workTopicId: topic.id,
    membershipVersion,
  });
  if (input.cursorScope && input.cursorScope !== scope) {
    throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.CURSOR_SCOPE_CHANGED, 'Works cursor scope changed');
  }
  const deliveries = await input.workTopicStore.listDeliveries(topic.id);
  const pageSize = input.pageSize ?? WORK_TOPIC_WORKS_PAGE_SIZE;
  const window = await collectHistoryWindow({ ...input, pageSize }, deliveries, input.readArtifactPage);
  const page = window.remaining.slice(0, pageSize);
  const moreBuffered = window.remaining.length > page.length;
  const hasMore = moreBuffered || !window.exhausted;
  const last = page.at(-1);
  const pageArtifacts: GlobalArtifactDTO[] = [];
  const pageDeliveries: WorkTopicDelivery[] = [];
  for (const card of page) {
    if (card.kind === 'thread-work') pageArtifacts.push(card.artifact);
    else if (card.kind === 'topic-delivery') pageDeliveries.push(card.delivery);
    else {
      pageArtifacts.push(card.artifact);
      pageDeliveries.push(card.delivery);
    }
  }
  const nextArtifactCursor = moreBuffered ? window.startCursor : window.nextArtifactCursor;
  return {
    cards: page,
    artifacts: pageArtifacts,
    deliveries: pageDeliveries,
    pageTotal: page.length,
    ...(last && hasMore
      ? { next: { after: positionOf(last), ...(nextArtifactCursor ? { artifactCursor: nextArtifactCursor } : {}) } }
      : {}),
    workLineage: window.workLineage,
    complete: !hasMore,
    membershipVersion,
    scope,
  };
}
function after(cards: readonly WorkTopicWorkCard[], position: WorkTopicWorksPosition | undefined): WorkTopicWorkCard[] {
  if (!position) return [...cards];
  return cards.filter((card) => compareWorkTopicPositions(positionOf(card), position) > 0);
}
