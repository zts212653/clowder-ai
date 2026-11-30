import type { GlobalArtifactDTO, GlobalArtifactsResponse, WorkTopicDelivery } from '@cat-cafe/shared';
import { WORK_TOPIC_ERROR_CODES } from '@cat-cafe/shared';
import type { IWorkTopicStore } from './store/WorkTopicStore.js';
import { WorkTopicError } from './work-topic-errors.js';
import type { WorkTopicService } from './work-topic-service.js';
import {
  computeWorkTopicWorksScope,
  mergeWorkTopicWorks,
  paginateWorkTopicCards,
  type WorkTopicWorkCard,
  type WorkTopicWorksPage,
  type WorkTopicWorksPosition,
} from './work-topic-works.js';

/** Upper bound on works inspected per topic page; `complete:false` states truncation. */
export const WORK_TOPIC_WORKS_SCAN_LIMIT = 200;
/** Cards per topic page (both tracks share this one page unit). */
export const WORK_TOPIC_WORKS_PAGE_SIZE = 20;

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

export interface WorkTopicWorksPageResponse extends WorkTopicWorksPage {
  readonly workLineage: GlobalArtifactsResponse['workLineage'];
  readonly complete: boolean;
  readonly membershipVersion: number;
  readonly scope: string;
}

/**
 * One page of the merged topic works stream.
 *
 * Both tracks are merged by work identity (F309 `contentRef`) BEFORE paging, so a
 * delivery whose source work lands on a later page cannot appear as a second card:
 * the merged card is emitted once, at its own sorted position. The cursor is the
 * last delivered card position (keyset), and `pageTotal` is that page's card count.
 */
export async function readWorkTopicWorksPage(input: {
  userId: string;
  workTopicId: string;
  /** Scope from the cursor; a mismatch means membership changed under the pager. */
  cursorScope?: string;
  after?: WorkTopicWorksPosition;
  pageSize?: number;
  workTopicService: WorkTopicService;
  workTopicStore: IWorkTopicStore;
  readRecent(memberThreadIds: ReadonlySet<string>): Promise<GlobalArtifactsResponse & { complete: boolean }>;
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
  const members = new Set(await input.workTopicStore.listMembers(input.userId, topic.id));
  const recent = await input.readRecent(members);
  const deliveries = await input.workTopicStore.listDeliveries(topic.id);
  const cards = mergeWorkTopicWorks(recent.artifacts, deliveries);
  const page = paginateWorkTopicCards(cards, input.after, input.pageSize ?? WORK_TOPIC_WORKS_PAGE_SIZE);
  return {
    ...page,
    workLineage: recent.workLineage,
    complete: recent.complete,
    membershipVersion,
    scope,
  };
}
