import { stat } from 'node:fs/promises';
import type { GlobalArtifactDTO, GlobalArtifactsResponse, ThreadArtifactDTO } from '@cat-cafe/shared';
import { projectRecentWorks } from '@cat-cafe/shared/recent-works';
import {
  collectRecentGlobalWorkCandidates,
  collectRecentProjectWorkCandidates,
  mergeRecentWorkHistory,
} from '../domains/cats/services/agents/routing/recent-global-work-reader.js';
import type { WorkspaceLinkArtifactReader } from '../domains/cats/services/agents/routing/thread-artifacts-aggregator.js';
import type { IMessageStore, StoredMessage } from '../domains/cats/services/stores/ports/MessageStore.js';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import {
  type IndependentWorkCataloguePort,
  withIndependentWorksRead,
} from '../domains/collaborative-content/works/catalogue.js';
import { getWorktreeRoot, resolveWorkspaceFilesystemPath } from '../domains/workspace/workspace-security.js';

const RAW_WORKSPACE_URL = '/api/workspace/file/raw?';
const HISTORY_LINK_CHECK_LIMIT = 32;

/** The homepage combines bounded sources; a per-thread traversal prefix proves no global latest frontier. */
export async function readRecentWorksView(input: {
  userId: string;
  limit: number;
  projectId?: string;
  threadStore: IThreadStore;
  messageStore: IMessageStore | undefined;
  independent: IndependentWorkCataloguePort | undefined;
  onHistoryReady?: () => void;
  readLinked?: WorkspaceLinkArtifactReader;
  resolveLineage(artifacts: GlobalArtifactDTO[]): Promise<Pick<GlobalArtifactsResponse, 'artifacts' | 'workLineage'>>;
  readAccepted(
    threadId: string,
    messages: readonly StoredMessage[],
  ): Promise<{ artifacts: ThreadArtifactDTO[]; complete: boolean }>;
}): Promise<GlobalArtifactsResponse & { complete: boolean; historyPending?: true }> {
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
          readLinked: input.readLinked,
        };
        const recent =
          input.projectId === undefined
            ? await collectRecentGlobalWorkCandidates({ ...scanInput, limit: input.limit })
            : await collectRecentProjectWorkCandidates(scanInput);
        if (recent.complete || recent.artifacts.length >= input.limit) return recent;
        try {
          const history = await input.messageStore.getRecentOwnerWorkCandidates?.(input.userId, input.onHistoryReady);
          if (history === 'pending') return { ...recent, historyPending: true as const };
          if (!history) return recent;
          return {
            ...(await mergeRecentWorkHistory({
              recent,
              history,
              userId: input.userId,
              threadTitles,
              readLinked: input.readLinked,
            })),
            checkWorkspaceLinks: true,
          };
        } catch {
          return recent;
        }
      } catch {
        /* An unavailable source cannot certify empty history. Other original sources remain useful. */
      }
    }
    return { artifacts: [], messages: [], complete: false };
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
  const project = async (owned: readonly GlobalArtifactDTO[], independentComplete: boolean) => {
    const candidates = [...scan.artifacts, ...accepted, ...owned];
    const bounded = projectRecentWorks(candidates, 'unavailable', 512);
    const projected = await input.resolveLineage(bounded);
    const checkWorkspaceLinks = 'checkWorkspaceLinks' in scan;
    const ordered = projectRecentWorks(
      projected.artifacts,
      projected.workLineage,
      checkWorkspaceLinks ? 512 : input.limit,
    );
    const artifacts: GlobalArtifactDTO[] = [];
    const roots = new Map<string, Promise<string>>();
    let linkChecks = 0;
    let linksComplete = true;
    for (const artifact of ordered) {
      if (checkWorkspaceLinks && artifact.url?.startsWith(RAW_WORKSPACE_URL)) {
        if (linkChecks === HISTORY_LINK_CHECK_LIMIT) {
          linksComplete = false;
          break;
        }
        linkChecks += 1;
        const params = new URLSearchParams(artifact.url.slice(RAW_WORKSPACE_URL.length));
        const worktreeId = params.get('worktreeId');
        const path = params.get('path');
        if (!worktreeId || !path) continue;
        const root = roots.get(worktreeId) ?? getWorktreeRoot(worktreeId);
        roots.set(worktreeId, root);
        const exists = await root
          .then((value) => resolveWorkspaceFilesystemPath(value, path))
          .then((resolved) => stat(resolved))
          .then(
            (file) => file.isFile(),
            () => false,
          );
        if (!exists) continue;
      }
      artifacts.push(artifact);
      if (artifacts.length === input.limit) break;
    }
    return {
      artifacts,
      total: artifacts.length,
      workLineage: projected.workLineage,
      ...('historyPending' in scan && artifacts.length < input.limit ? { historyPending: scan.historyPending } : {}),
      complete:
        scan.complete &&
        acceptedComplete &&
        linksComplete &&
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
