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
import type { RecentWorkHistoryReady } from '../domains/cats/services/stores/redis/redis-recent-work-candidates.js';
import {
  type IndependentWorkCataloguePort,
  withIndependentWorksRead,
} from '../domains/collaborative-content/works/catalogue.js';
import { getWorktreeRoot, resolveWorkspaceFilesystemPath } from '../domains/workspace/workspace-security.js';

const RAW_WORKSPACE_URL = '/api/workspace/file/raw?';
const HISTORY_LINK_CHECK_LIMIT = 32;
const MISSING_WORKSPACE_LINK_TTL_MS = 30_000;
const MISSING_WORKSPACE_LINK_LIMIT = 1_024;
const missingWorkspaceLinks = new Map<string, number>();

async function availableRecentWorks(ordered: GlobalArtifactDTO[], limit: number) {
  const roots = new Map<string, Promise<string>>();
  const artifacts: GlobalArtifactDTO[] = [];
  const missingUrls = new Set<string>();
  let linkChecks = 0;
  let linksComplete = true;
  const available = async (url: string | undefined) => {
    if (!url?.startsWith(RAW_WORKSPACE_URL)) return true;
    const params = new URLSearchParams(url.slice(RAW_WORKSPACE_URL.length));
    const worktreeId = params.get('worktreeId');
    const path = params.get('path');
    if (!worktreeId || !path) return false;
    const key = JSON.stringify([worktreeId, path]);
    if ((missingWorkspaceLinks.get(key) ?? 0) > Date.now()) {
      missingUrls.add(url);
      return false;
    }
    missingWorkspaceLinks.delete(key);
    if (linkChecks === HISTORY_LINK_CHECK_LIMIT) {
      linksComplete = false;
      return false;
    }
    linkChecks += 1;
    const root = roots.get(worktreeId) ?? getWorktreeRoot(worktreeId);
    roots.set(worktreeId, root);
    const resolved = await root.then((value) => resolveWorkspaceFilesystemPath(value, path)).catch(() => undefined);
    if (!resolved) return false;
    return stat(resolved).then(
      (file) => file.isFile(),
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') return false;
        const oldest = missingWorkspaceLinks.keys().next();
        if (missingWorkspaceLinks.size >= MISSING_WORKSPACE_LINK_LIMIT && !oldest.done)
          missingWorkspaceLinks.delete(oldest.value);
        missingWorkspaceLinks.set(key, Date.now() + MISSING_WORKSPACE_LINK_TTL_MS);
        missingUrls.add(url);
        return false;
      },
    );
  };
  for (const artifact of ordered) {
    if (!(await available(artifact.url))) continue;
    artifacts.push(artifact);
    if (artifacts.length === limit) break;
  }
  return { artifacts, linksComplete, missingUrls };
}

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
  const readiness: RecentWorkHistoryReady = () => input.onHistoryReady?.();
  const readHistory = () =>
    Promise.resolve()
      .then(async () => input.messageStore?.getRecentOwnerWorkCandidates?.(input.userId, readiness))
      .catch(() => undefined);
  const scan = (await (async () => {
    if (!input.messageStore) return;
    const scanInput = { store: input.messageStore, userId: input.userId, threadTitles, readLinked: input.readLinked };
    const recent =
      input.projectId === undefined
        ? await collectRecentGlobalWorkCandidates({ ...scanInput, limit: input.limit })
        : await collectRecentProjectWorkCandidates(scanInput);
    const unaffected = recent.artifacts.filter((artifact) => !artifact.url?.startsWith(RAW_WORKSPACE_URL));
    if (recent.complete || unaffected.length >= input.limit) return recent;
    const history = await readHistory();
    if (history === 'pending') return { ...recent, historyPending: true as const };
    if (!history) return recent;
    const merged = await mergeRecentWorkHistory({ ...scanInput, recent, history }).catch(() => undefined);
    return merged ? { ...merged, historyIncomplete: !history.complete } : recent;
  })().catch(() => undefined)) ?? {
    artifacts: [],
    messages: [],
    unprojectedSourceIds: [],
    projectedSourceUrls: new Map<string, string[]>(),
    complete: false,
  };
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
    const ordered = projectRecentWorks(projected.artifacts, projected.workLineage, 512);
    const { artifacts, linksComplete, missingUrls } = await availableRecentWorks(ordered, input.limit);
    const historyPending = 'historyPending' in scan && scan.historyPending === true;
    return {
      artifacts,
      total: artifacts.length,
      workLineage: projected.workLineage,
      missingUrls,
      ...(artifacts.length < input.limit && (historyPending || !linksComplete)
        ? { historyPending: true as const }
        : {}),
      complete:
        scan.complete &&
        acceptedComplete &&
        linksComplete &&
        independentComplete &&
        candidates.length <= 512 &&
        (projected.artifacts.length === 0 || projected.workLineage === 'resolved'),
    };
  };
  // Includes lineage projection: final canonical manifest/authorization validation happens before HTTP return.
  const { missingUrls, ...result } = await withIndependentWorksRead(input.independent, input.userId, async (reader) => {
    if (!reader?.readRecent) return project([], false);
    const owned = await reader.readRecent({ ownerUserId: input.userId, threadTitles, limit: input.limit });
    return project(owned.artifacts, owned.complete);
  }).catch(() => project([], false));
  if (
    result.artifacts.length < input.limit &&
    'historyIncomplete' in scan &&
    scan.historyIncomplete &&
    readiness.generation !== undefined
  ) {
    // The owner snapshot also serves other projects and callers with access to workspace deliveries.
    const mayDiscard = input.projectId === undefined && input.readLinked;
    readiness.resume = mayDiscard
      ? {
          discardSourceIds: scan.unprojectedSourceIds,
          confirmedMissingSourceIds: [...scan.projectedSourceUrls].flatMap(([id, urls]) =>
            urls.every((url) => missingUrls.has(url)) ? [id] : [],
          ),
        }
      : { discardSourceIds: [] };
    const resumed = await readHistory();
    if (resumed === 'pending') return { ...result, historyPending: true };
  }
  return result;
}
