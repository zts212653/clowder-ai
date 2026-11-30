import type { GlobalArtifactDTO, GlobalArtifactsResponse, WorkTopicDelivery } from '@cat-cafe/shared';
import { WORK_TOPIC_ERROR_CODES } from '@cat-cafe/shared';
import type { IWorkTopicStore } from './store/WorkTopicStore.js';
import { WorkTopicError } from './work-topic-errors.js';
import type { WorkTopicService } from './work-topic-service.js';
import {
  computeWorkTopicWorksScope,
  deliverySeenDigest,
  mergeWorkTopicWorks,
  WORK_TOPIC_CURSOR_SEEN_CAP,
  type WorkTopicWorkCard,
} from './work-topic-works.js';

/** Cards per topic page (both tracks share this one page unit). */
export const WORK_TOPIC_WORKS_PAGE_SIZE = 20;
/**
 * Artifact pages materialized into ONE merged window. The window is always read
 * to this fixed depth (or until history ends), so `(artifactCursor, offset)` is a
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
  readonly artifactCursor?: string;
  readonly offset: number;
  /** Delivery digests already delivered (bounded). */
  readonly seen: readonly string[];
  readonly overflow?: boolean;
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
 * Deliveries that may be shown without risking a second card later.
 *
 * A delivery naming a work that has not been seen yet is HELD: its source work may
 * still appear in a later artifact batch, where it belongs to a merged card. Once
 * the history is exhausted, every remaining delivery is shown (its source work is
 * genuinely outside the topic's collected works).
 */
function visibleDeliveries(
  deliveries: readonly WorkTopicDelivery[],
  artifacts: readonly GlobalArtifactDTO[],
  historyExhausted: boolean,
  digestOverflow: boolean,
): WorkTopicDelivery[] {
  if (historyExhausted) {
    // When the digest set had to drop entries, a standalone card could duplicate a
    // merged one; the bounded cursor prefers one card over a duplicate.
    return digestOverflow ? deliveries.filter((delivery) => !delivery.sourceWorkContentRef) : [...deliveries];
  }
  const known = new Set(
    artifacts.map((artifact) => artifact.work?.contentRef).filter((ref): ref is string => Boolean(ref)),
  );
  return deliveries.filter((delivery) => !delivery.sourceWorkContentRef || known.has(delivery.sourceWorkContentRef));
}

interface MergedWindow {
  readonly cards: WorkTopicWorkCard[];
  readonly nextArtifactCursor?: string;
  readonly exhausted: boolean;
  readonly workLineage: GlobalArtifactsResponse['workLineage'];
}

/**
 * Materialize one merged window at a FIXED depth so `(cursor, offset)` is stable.
 *
 * Nothing here filters by time: a later batch may legitimately contain newer works
 * (the underlying scan is not globally time-ordered), and dropping them would lose
 * cards silently. Ordering and de-duplication are applied to the whole read via
 * the window offset and the delivered-delivery set.
 */
async function materializeWindow(
  artifactCursor: string | undefined,
  deliveries: readonly WorkTopicDelivery[],
  digestOverflow: boolean,
  readArtifactPage: (cursor?: string) => Promise<WorkTopicArtifactPage>,
): Promise<MergedWindow> {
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
  return {
    cards: mergeWorkTopicWorks(artifacts, visibleDeliveries(deliveries, artifacts, exhausted, digestOverflow)),
    ...(nextArtifactCursor ? { nextArtifactCursor } : {}),
    exhausted,
    workLineage,
  };
}

/**
 * One page of the merged topic works stream.
 *
 * The cursor carries the window's artifact-page cursor, the position inside that
 * window, and the delivery ids already delivered. A window that yields no cards
 * still advances (empty batches cannot strand the pager), newer works arriving in
 * a later batch are never time-filtered away, and a delivery merged in one window
 * is never emitted again as a standalone card in the next.
 */
export async function readWorkTopicWorksPage(input: {
  userId: string;
  workTopicId: string;
  /** Scope from the cursor; a mismatch means membership changed under the pager. */
  cursorScope?: string;
  /** Artifact-page cursor to start the window from (empty = newest page). */
  artifactCursor?: string;
  /** Position inside the current window. */
  offset?: number;
  /** Delivery digests already delivered before this page (bounded by the cursor cap). */
  seen?: readonly string[];
  /** Prior cursor hit the digest cap; standalone delivery cards are then suppressed. */
  overflow?: boolean;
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
  const deliveryLedger = await input.workTopicStore.listDeliveries(topic.id);
  const pageSize = input.pageSize ?? WORK_TOPIC_WORKS_PAGE_SIZE;
  const startedAt = input.artifactCursor;
  const seen = new Set(input.seen ?? []);
  const digestOverflow = input.overflow === true || seen.size >= WORK_TOPIC_CURSOR_SEEN_CAP;
  const window = await materializeWindow(startedAt, deliveryLedger, digestOverflow, input.readArtifactPage);
  const { cards, index } = takeCards(window.cards, input.offset ?? 0, pageSize, seen);
  const windowConsumed = index >= window.cards.length;
  const hasMore = !windowConsumed || !window.exhausted;
  const nextSeen = [
    ...seen,
    ...cards.filter((card) => card.kind !== 'thread-work').map((card) => deliverySeenDigest(deliveryIdOf(card))),
  ];
  const nextOverflow = digestOverflow || nextSeen.length > WORK_TOPIC_CURSOR_SEEN_CAP;
  return {
    ...splitCards(cards),
    ...(hasMore
      ? { next: nextOf({ windowConsumed, index, window, startedAt, seen: nextSeen, overflow: nextOverflow }) }
      : {}),
    workLineage: window.workLineage,
    complete: !hasMore,
    membershipVersion,
    scope,
  };
}

/** Take up to `pageSize` cards from `offset`, skipping deliveries already shown. */
function takeCards(
  cards: readonly WorkTopicWorkCard[],
  offset: number,
  pageSize: number,
  seen: ReadonlySet<string>,
): { cards: WorkTopicWorkCard[]; index: number } {
  const page: WorkTopicWorkCard[] = [];
  let index = Math.min(offset, cards.length);
  while (index < cards.length && page.length < pageSize) {
    const card = cards[index];
    index += 1;
    // A delivery already delivered (merged or standalone) is never shown twice.
    if (card.kind !== 'thread-work' && seen.has(deliverySeenDigest(card.delivery.deliveryId))) continue;
    page.push(card);
  }
  return { cards: page, index };
}

function nextOf(input: {
  windowConsumed: boolean;
  index: number;
  window: MergedWindow;
  startedAt?: string;
  seen: readonly string[];
  overflow: boolean;
}): WorkTopicWorksPageNext {
  const { windowConsumed, window } = input;
  return {
    ...(windowConsumed && window.nextArtifactCursor ? { artifactCursor: window.nextArtifactCursor } : {}),
    ...(!windowConsumed && input.startedAt ? { artifactCursor: input.startedAt } : {}),
    offset: windowConsumed ? 0 : input.index,
    seen: input.seen,
    ...(input.overflow ? { overflow: true } : {}),
  };
}

function splitCards(cards: readonly WorkTopicWorkCard[]): {
  cards: WorkTopicWorkCard[];
  artifacts: GlobalArtifactDTO[];
  deliveries: WorkTopicDelivery[];
  pageTotal: number;
} {
  const artifacts: GlobalArtifactDTO[] = [];
  const deliveries: WorkTopicDelivery[] = [];
  for (const card of cards) {
    if (card.kind === 'thread-work') artifacts.push(card.artifact);
    else if (card.kind === 'topic-delivery') deliveries.push(card.delivery);
    else {
      artifacts.push(card.artifact);
      deliveries.push(card.delivery);
    }
  }
  return { cards: [...cards], artifacts, deliveries, pageTotal: cards.length };
}

function deliveryIdOf(card: WorkTopicWorkCard): string {
  return card.kind === 'thread-work' ? '' : card.delivery.deliveryId;
}
