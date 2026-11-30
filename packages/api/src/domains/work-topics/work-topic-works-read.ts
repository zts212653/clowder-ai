import type {
  GlobalArtifactDTO,
  GlobalArtifactsResponse,
  ThreadArtifactDTO,
  WorkTopicDelivery,
} from '@cat-cafe/shared';
import { WORK_TOPIC_ERROR_CODES } from '@cat-cafe/shared';
import { readRecentWorksView } from '../../routes/recent-works-view.js';
import type { IMessageStore, StoredMessage } from '../cats/services/stores/ports/MessageStore.js';
import type { IThreadStore } from '../cats/services/stores/ports/ThreadStore.js';
import type { IndependentWorkCataloguePort } from '../collaborative-content/works/catalogue.js';
import type { IWorkTopicStore } from './store/WorkTopicStore.js';
import { WorkTopicError } from './work-topic-errors.js';
import type { WorkTopicService } from './work-topic-service.js';
import { computeWorkTopicWorksScope, mergeWorkTopicWorks, type WorkTopicWorkCard } from './work-topic-works.js';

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
 * not subject to `isRecentWork()`'s cat-authored filter.
 */
export async function readWorkTopicRecentWorks(input: {
  userId: string;
  workTopicId: string;
  limit: number;
  scope?: string;
  workTopicService: WorkTopicService;
  workTopicStore: IWorkTopicStore;
  threadStore: IThreadStore;
  messageStore: IMessageStore | undefined;
  independent: IndependentWorkCataloguePort | undefined;
  resolveLineage(artifacts: GlobalArtifactDTO[]): Promise<Pick<GlobalArtifactsResponse, 'artifacts' | 'workLineage'>>;
  readAccepted(
    threadId: string,
    messages: readonly StoredMessage[],
  ): Promise<{ artifacts: ThreadArtifactDTO[]; complete: boolean }>;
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
  const recent = await readRecentWorksView({
    userId: input.userId,
    limit: input.limit,
    memberThreadIds: members,
    threadStore: input.threadStore,
    messageStore: input.messageStore,
    independent: input.independent,
    resolveLineage: input.resolveLineage,
    readAccepted: input.readAccepted,
  });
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
