import { createHash } from 'node:crypto';
import type { GlobalArtifactDTO, GlobalArtifactsResponse, WorkTopicDelivery } from '@cat-cafe/shared';
import { WORK_TOPIC_ERROR_CODES } from '@cat-cafe/shared';
import type { IWorkTopicStore } from './store/WorkTopicStore.js';
import { WorkTopicError } from './work-topic-errors.js';
import type { WorkTopicService } from './work-topic-service.js';
import {
  compareWorkTopicPositions,
  computeWorkTopicWorksScope,
  isAfterDeliveryPosition,
  mergeWorkTopicWorks,
  positionOf,
  type WorkTopicDeliveryPosition,
  type WorkTopicWorkCard,
  type WorkTopicWorksPhase,
} from './work-topic-works.js';

/** Cards per topic page (both lanes share this one page unit). */
export const WORK_TOPIC_WORKS_PAGE_SIZE = 20;
/**
 * Artifact pages materialized into ONE works window. The window is always read to
 * this fixed depth (or until history ends), so `(artifactCursor, offset)` is a
 * deterministic coordinate: a retry rebuilds exactly the same window.
 */
const MAX_ARTIFACT_PAGES_PER_WINDOW = 5;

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
  readonly phase: WorkTopicWorksPhase;
  readonly deliveryAfter?: WorkTopicDeliveryPosition;
  readonly artifactCursor?: string;
  readonly offset?: number;
  /** Ledger snapshot to carry into the next works-lane request. */
  readonly ledgerToken?: string;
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

interface WorksWindow {
  readonly cards: WorkTopicWorkCard[];
  readonly nextArtifactCursor?: string;
  readonly exhausted: boolean;
  readonly workLineage: GlobalArtifactsResponse['workLineage'];
}

/** Content refs already represented by the delivery ledger (never repeated as works). */
function deliveredContentRefs(deliveries: readonly WorkTopicDelivery[]): Set<string> {
  return new Set(
    deliveries
      .map((delivery) => delivery.sourceWorkContentRef)
      .filter((ref): ref is string => typeof ref === 'string' && ref.length > 0),
  );
}

/**
 * Materialize one works window at a FIXED depth so `(cursor, offset)` is stable.
 *
 * Nothing here filters by time: a later batch may legitimately contain newer works
 * (the underlying scan is not globally time-ordered), and dropping them would lose
 * cards silently. Works already represented by the delivery ledger are suppressed
 * here, which is what keeps every work to exactly one card without any per-delivery
 * bookkeeping in the cursor.
 */
async function materializeWindow(
  artifactCursor: string | undefined,
  suppressed: ReadonlySet<string>,
  readArtifactPage: (cursor?: string) => Promise<WorkTopicArtifactPage>,
): Promise<WorksWindow> {
  let cursor = artifactCursor;
  const artifacts: GlobalArtifactDTO[] = [];
  let nextArtifactCursor: string | undefined;
  let exhausted = false;
  let workLineage: GlobalArtifactsResponse['workLineage'] = 'resolved';
  for (let fetched = 0; fetched < MAX_ARTIFACT_PAGES_PER_WINDOW; fetched++) {
    const historyPage = await readArtifactPage(cursor);
    artifacts.push(...historyPage.artifacts);
    workLineage = historyPage.workLineage;
    nextArtifactCursor = historyPage.nextCursor;
    exhausted = !historyPage.nextCursor;
    if (exhausted) break;
    cursor = historyPage.nextCursor;
  }
  const cards: WorkTopicWorkCard[] = [];
  for (const artifact of artifacts) {
    const contentRef = artifact.work?.contentRef;
    if (contentRef && suppressed.has(contentRef)) continue;
    cards.push({ kind: 'thread-work', artifact, createdAt: artifact.createdAt });
  }
  cards.sort((left, right) => compareWorkTopicPositions(positionOf(left), positionOf(right)));
  return {
    cards,
    ...(nextArtifactCursor ? { nextArtifactCursor } : {}),
    exhausted,
    workLineage,
  };
}

/**
 * One page of the topic works stream.
 *
 * Two lanes share one page unit: the delivery ledger is paged first with a small
 * offset (so any number of deliveries is fully reachable, independent of the
 * artifact history), then the artifact stream, where already-delivered works are
 * suppressed. A work is therefore shown exactly once, the cursor has a fixed small
 * shape, and `complete` is true only when both lanes are exhausted.
 */
export async function readWorkTopicWorksPage(input: {
  userId: string;
  workTopicId: string;
  /** Scope from the cursor; a mismatch means membership changed under the pager. */
  cursorScope?: string;
  phase?: WorkTopicWorksPhase;
  /** Last delivered ledger entry; entries added after it can never re-emit a card. */
  deliveryAfter?: WorkTopicDeliveryPosition;
  /** Artifact-page cursor to start the works window from (empty = newest page). */
  artifactCursor?: string;
  /** Position inside the current works window. */
  offset?: number;
  /** Ledger snapshot carried from the first page; a change invalidates the cursor. */
  ledgerToken?: string;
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
  const ledger = await input.workTopicStore.listDeliveries(topic.id);
  const ledgerToken = snapshotOf(ledger);
  const pageSize = input.pageSize ?? WORK_TOPIC_WORKS_PAGE_SIZE;
  // The ledger snapshot is fixed at the FIRST page and carried through BOTH lanes;
  // any change mid-pagination invalidates the cursor instead of losing cards.
  if (input.ledgerToken && input.ledgerToken !== ledgerToken) {
    throw new WorkTopicError(
      WORK_TOPIC_ERROR_CODES.CURSOR_SCOPE_CHANGED,
      'Works ledger changed; reload the first page',
      { reason: 'ledger_changed' },
    );
  }

  if ((input.phase ?? 'deliveries') === 'deliveries' && ledger.length > 0) {
    return deliveriesPage(ledger, input.deliveryAfter, pageSize, scope, membershipVersion, ledgerToken);
  }
  return worksPage(input, ledger, pageSize, scope, membershipVersion, ledgerToken);
}

/** Stable snapshot of the ledger; a changed set invalidates an old works cursor. */
function snapshotOf(ledger: readonly WorkTopicDelivery[]): string {
  return createHash('sha256')
    .update(ledger.map((delivery) => delivery.deliveryId).join('|'))
    .digest('hex')
    .slice(0, 16);
}

/** Delivery lane: a bounded offset over the ledger, independent of artifact history. */
function deliveriesPage(
  ledger: readonly WorkTopicDelivery[],
  after: WorkTopicDeliveryPosition | undefined,
  pageSize: number,
  scope: string,
  membershipVersion: number,
  ledgerToken: string,
): WorkTopicWorksPageResponse {
  const remaining = after ? ledger.filter((delivery) => isAfterDeliveryPosition(after, delivery)) : [...ledger];
  const deliveries = remaining.slice(0, pageSize);
  const last = deliveries.at(-1);
  const cards: WorkTopicWorkCard[] = deliveries.map((delivery) => ({
    kind: 'topic-delivery',
    delivery,
    createdAt: delivery.createdAt,
  }));
  return {
    cards,
    artifacts: [],
    deliveries,
    pageTotal: cards.length,
    next:
      remaining.length > deliveries.length && last
        ? { phase: 'deliveries', deliveryAfter: { at: last.createdAt, id: last.deliveryId }, ledgerToken }
        : { phase: 'works', offset: 0, ledgerToken },
    workLineage: 'resolved',
    complete: false,
    membershipVersion,
    scope,
  };
}

/** Works lane: delivered works are suppressed, so each work appears exactly once. */
async function worksPage(
  input: {
    artifactCursor?: string;
    offset?: number;
    ledgerToken?: string;
    readArtifactPage(cursor?: string): Promise<WorkTopicArtifactPage>;
  },
  ledger: readonly WorkTopicDelivery[],
  pageSize: number,
  scope: string,
  membershipVersion: number,
  ledgerToken: string,
): Promise<WorkTopicWorksPageResponse> {
  const startedAt = input.artifactCursor;
  const window = await materializeWindow(startedAt, deliveredContentRefs(ledger), input.readArtifactPage);
  const offset = Math.min(input.offset ?? 0, window.cards.length);
  const cards = window.cards.slice(offset, offset + pageSize);
  const index = offset + cards.length;
  const windowConsumed = index >= window.cards.length;
  const hasMore = !windowConsumed || !window.exhausted;
  const nextArtifactCursor = windowConsumed ? window.nextArtifactCursor : startedAt;
  return {
    cards,
    artifacts: cards.flatMap((card) => (card.kind === 'thread-work' ? [card.artifact] : [])),
    deliveries: [],
    pageTotal: cards.length,
    ...(hasMore
      ? {
          next: {
            phase: 'works' as const,
            ...(nextArtifactCursor ? { artifactCursor: nextArtifactCursor } : {}),
            offset: windowConsumed ? 0 : index,
            ledgerToken,
          },
        }
      : {}),
    workLineage: window.workLineage,
    complete: !hasMore,
    membershipVersion,
    scope,
  };
}
