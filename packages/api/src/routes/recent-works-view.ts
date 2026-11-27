import type { GlobalArtifactDTO, GlobalArtifactsResponse, ThreadArtifactDTO } from '@cat-cafe/shared';
import { projectRecentWorks } from '@cat-cafe/shared/recent-works';
import {
  collectRecentGlobalWorkCandidates,
  collectRecentProjectWorkCandidates,
  type RecentProjectWorkPosition,
  type RecentWorkPosition,
} from '../domains/cats/services/agents/routing/recent-global-work-reader.js';
import type { WorkspaceLinkArtifactReader } from '../domains/cats/services/agents/routing/thread-artifacts-aggregator.js';
import type { IMessageStore, StoredMessage } from '../domains/cats/services/stores/ports/MessageStore.js';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import {
  type IndependentWorkCataloguePort,
  withIndependentWorksRead,
} from '../domains/collaborative-content/works/catalogue.js';

/** The homepage combines bounded sources; a per-thread traversal prefix proves no global latest frontier. */
export async function readRecentWorksView(input: {
  userId: string;
  limit: number;
  projectId?: string;
  cursor?: RecentWorkPosition | RecentProjectWorkPosition;
  threadStore: IThreadStore;
  messageStore: IMessageStore | undefined;
  independent: IndependentWorkCataloguePort | undefined;
  readLinked?: WorkspaceLinkArtifactReader;
  resolveLineage(artifacts: GlobalArtifactDTO[]): Promise<Pick<GlobalArtifactsResponse, 'artifacts' | 'workLineage'>>;
  readAccepted(
    threadId: string,
    messages: readonly StoredMessage[],
  ): Promise<{ artifacts: ThreadArtifactDTO[]; complete: boolean }>;
}): Promise<
  GlobalArtifactsResponse & { complete: boolean; nextScan?: RecentWorkPosition | RecentProjectWorkPosition }
> {
  const threads = (await input.threadStore.list(input.userId)).filter(
    (thread) =>
      (thread.createdBy === input.userId || thread.createdBy === 'system') &&
      (input.projectId === undefined || thread.projectPath === input.projectId),
  );
  if (input.projectId !== undefined && threads.length === 0)
    return { artifacts: [], total: 0, workLineage: 'resolved', complete: true };
  if (input.projectId !== undefined) {
    threads.sort((a, b) => b.lastActiveAt - a.lastActiveAt || b.id.localeCompare(a.id));
  }
  const threadTitles = new Map(threads.map((thread) => [thread.id, thread.title ?? thread.id]));
  const scan = await (async () => {
    if (input.messageStore) {
      try {
        const scanInput = {
          store: input.messageStore,
          userId: input.userId,
          threadTitles,
          includeWorkLinks: !!input.readLinked,
        };
        const cursor = input.cursor;
        return input.projectId === undefined
          ? await collectRecentGlobalWorkCandidates({
              ...scanInput,
              limit: input.limit,
              before: cursor && 'timestamp' in cursor ? cursor : undefined,
            })
          : await collectRecentProjectWorkCandidates({
              ...scanInput,
              before: cursor && 'pending' in cursor ? cursor : undefined,
            });
      } catch {
        /* An unavailable source cannot certify empty history. Other original sources remain useful. */
      }
    }
    return { artifacts: [], messages: [], complete: false, nextScan: undefined };
  })();
  const accepted: GlobalArtifactDTO[] = [];
  let acceptedComplete = true;
  // Receipts come from the same bounded raw scan, never another complete thread walk.
  const receiptThreads = new Set(
    scan.messages
      .filter((message) => message.extra?.systemKind === 'content_modification_receipt')
      .map((message) => message.threadId),
  );
  for (const threadId of receiptThreads) {
    const threadTitle = threadTitles.get(threadId);
    if (threadTitle === undefined) continue;
    const result = await input.readAccepted(
      threadId,
      scan.messages.filter((message) => message.threadId === threadId),
    );
    acceptedComplete &&= result.complete;
    accepted.push(...result.artifacts.map((artifact) => ({ ...artifact, threadId, threadTitle })));
  }
  if (input.readLinked) {
    for (const message of scan.messages) {
      const threadTitle = threadTitles.get(message.threadId);
      if (threadTitle === undefined) continue;
      const linked = await input.readLinked(message);
      accepted.push(...linked.map((artifact) => ({ ...artifact, threadId: message.threadId, threadTitle })));
    }
  }
  const project = async (owned: readonly GlobalArtifactDTO[], independentComplete: boolean) => {
    const candidates = [...scan.artifacts, ...accepted, ...owned];
    const bounded = projectRecentWorks(candidates, 'unavailable', 512);
    const projected = await input.resolveLineage(bounded);
    const artifacts = projectRecentWorks(projected.artifacts, projected.workLineage, input.limit);
    return {
      artifacts,
      total: artifacts.length,
      workLineage: projected.workLineage,
      ...(scan.nextScan !== undefined ? { nextScan: scan.nextScan } : {}),
      complete:
        scan.complete &&
        acceptedComplete &&
        independentComplete &&
        candidates.length <= 512 &&
        (projected.artifacts.length === 0 || projected.workLineage === 'resolved'),
    };
  };
  try {
    // Includes lineage projection: final canonical manifest/authorization validation happens before HTTP return.
    return await withIndependentWorksRead(input.independent, input.userId, async (reader) => {
      if (!reader?.readRecent) return project([], false);
      const owned = await reader.readRecent({ ownerUserId: input.userId, threadTitles, limit: input.limit });
      return project(owned.artifacts, owned.complete);
    });
  } catch {
    // Discard the failed owner snapshot, retaining only independently readable message/accepted cards.
    return project([], false);
  }
}
