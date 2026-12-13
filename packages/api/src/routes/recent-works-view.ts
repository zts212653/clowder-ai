import { stat } from 'node:fs/promises';
import type { GlobalArtifactDTO, GlobalArtifactsResponse, ThreadArtifactDTO } from '@cat-cafe/shared';
import { projectRecentWorks } from '@cat-cafe/shared/recent-works';
import {
  collectRecentGlobalWorkCandidates,
  collectRecentProjectWorkCandidates,
  hasRecentWorkPublication,
  mergeRecentWorkHistory,
  type RecentGlobalWorkScanResult,
  type RecentWorkHistoryBatch,
} from '../domains/cats/services/agents/routing/recent-global-work-reader.js';
import type { WorkspaceLinkArtifactReader } from '../domains/cats/services/agents/routing/thread-artifacts-aggregator.js';
import type { IMessageStore, StoredMessage } from '../domains/cats/services/stores/ports/MessageStore.js';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import type { RecentWorkHistoryReady } from '../domains/cats/services/stores/redis/redis-recent-work-candidates.js';
import {
  type IndependentWorkCataloguePort,
  withIndependentWorksRead,
} from '../domains/collaborative-content/works/catalogue.js';
import {
  invalidateWorkspaceLinkArtifactCache,
  workspaceLinkArtifactGeneration,
} from '../domains/workspace/artifacts/workspace-link-artifact-cache.js';
import { gitWorktreeProbeCount } from '../domains/workspace/git-worktree-probe.js';
import {
  createWorkspaceRootRead,
  getWorktreeRoot,
  resolveWorkspaceFilesystemPath,
} from '../domains/workspace/workspace-security.js';
import { createModuleLogger } from '../infrastructure/logger.js';

const log = createModuleLogger('recent-works');
const RAW_WORKSPACE_URL = '/api/workspace/file/raw?';
const HISTORY_LINK_CHECK_LIMIT = 32;
const SCAN_ARTIFACT_LIMIT = 512;
const MISSING_WORKSPACE_LINK_TTL_MS = 30_000;
const MISSING_WORKSPACE_LINK_LIMIT = 1_024;
const missingWorkspaceLinks = new Map<string, number>();
const RECENT_WORKS_VIEW_TTL_MS = 30_000;
const RECENT_WORKS_VIEW_LIMIT = 128;
const recentWorkScans = new Map<
  string,
  { userId: string; source: IMessageStore; expiresAt: number; value: RecentGlobalWorkScanResult }
>();
const inFlightScans = new Map<
  string,
  { source: IMessageStore; generation: number; work: Promise<RecentGlobalWorkScanResult> }
>();
const threadSources = new WeakMap<IThreadStore, number>();
let nextThreadSource = 0;
let linkGeneration = 0;
let viewGeneration = 0;

export const recentWorkReadGeneration = () => viewGeneration;

// A processing response can publish its first file in place without advancing thread.lastActiveAt.
export function observeRecentWorkPublication(message: StoredMessage): boolean {
  const worksChanged = hasRecentWorkPublication(message);
  if (worksChanged || message.extra?.systemKind === 'content_modification_receipt') {
    if (worksChanged) invalidateWorkspaceLinkArtifactCache();
    invalidateRecentWorksViewCache(message.userId);
  }
  return worksChanged;
}

export function invalidateRecentWorksViewCache(userId?: string): void {
  viewGeneration += 1;
  if (!userId) {
    recentWorkScans.clear();
    return;
  }
  for (const [key, entry] of recentWorkScans) {
    if (entry.userId === userId) recentWorkScans.delete(key);
  }
}

function checkRecentWorksAvailability() {
  const rootRead = createWorkspaceRootRead();
  const roots = new Map<string, Promise<string>>();
  const checks = new Map<string, Promise<boolean>>();
  const missingUrls = new Set<string>();
  const startedAtGeneration = workspaceLinkArtifactGeneration();
  let linksComplete = true;
  async function available(worktreeId: string, path: string, key: string) {
    const root = roots.get(worktreeId) ?? getWorktreeRoot(worktreeId, undefined, rootRead);
    roots.set(worktreeId, root);
    const resolved = await root.then((value) => resolveWorkspaceFilesystemPath(value, path)).catch(() => undefined);
    if (!resolved) return false;
    return stat(resolved).then(
      (file) => file.isFile(),
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT' || workspaceLinkArtifactGeneration() !== startedAtGeneration) return false;
        const oldest = missingWorkspaceLinks.keys().next();
        if (missingWorkspaceLinks.size >= MISSING_WORKSPACE_LINK_LIMIT && !oldest.done)
          missingWorkspaceLinks.delete(oldest.value);
        missingWorkspaceLinks.set(key, Date.now() + MISSING_WORKSPACE_LINK_TTL_MS);
        return false;
      },
    );
  }

  const observed = async (url: string | undefined) => {
    if (!url?.startsWith(RAW_WORKSPACE_URL)) return true;
    const params = new URLSearchParams(url.slice(RAW_WORKSPACE_URL.length));
    const worktreeId = params.get('worktreeId');
    const path = params.get('path');
    if (!worktreeId || !path) return false;
    const key = JSON.stringify([worktreeId, path]);
    // Cached ENOENT results do not spend this request's filesystem budget.
    if ((missingWorkspaceLinks.get(key) ?? 0) > Date.now()) {
      missingUrls.add(url);
      return false;
    }
    missingWorkspaceLinks.delete(key);
    let check = checks.get(key);
    if (!check) {
      if (checks.size === HISTORY_LINK_CHECK_LIMIT) {
        linksComplete = false;
        return false;
      }
      check = available(worktreeId, path, key);
      checks.set(key, check);
    }
    const found = await check;
    if (!found && missingWorkspaceLinks.has(key)) missingUrls.add(url);
    return found;
  };
  return { observed, missingUrls, complete: () => linksComplete };
}

function selectedWorkRevisionsAreCurrent(artifacts: readonly GlobalArtifactDTO[]) {
  return artifacts.every(({ work }) => !work || work.ownerRevision === work.currentOwnerRevision);
}

type WorkHistory = {
  messages: readonly StoredMessage[];
  complete: boolean;
  batches?: (excludeIds: ReadonlySet<string>) => AsyncIterable<RecentWorkHistoryBatch>;
};

/** The homepage combines bounded sources; a per-thread traversal prefix proves no global latest frontier. */
type RecentWorksViewInput = {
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
  cacheView?: boolean;
};

export async function readRecentWorksView(
  input: RecentWorksViewInput,
): Promise<GlobalArtifactsResponse & { complete: boolean; historyPending?: true }> {
  const currentLinkGeneration = workspaceLinkArtifactGeneration();
  if (linkGeneration !== currentLinkGeneration) {
    linkGeneration = currentLinkGeneration;
    missingWorkspaceLinks.clear();
    invalidateRecentWorksViewCache();
  }
  const startedAtGeneration = viewGeneration;
  const started = performance.now();
  const initialGitProbes = gitWorktreeProbeCount();
  const timing = {
    threadsMs: 0,
    recentScanMs: 0,
    historyHydrateMs: 0,
    readLinkedMs: 0,
    independentWorksMs: 0,
    lineageMs: 0,
    statCheckMs: 0,
    historyBatches: 0,
    earlyStopBatches: 0,
  };
  async function measure<T>(
    phase: Exclude<keyof typeof timing, 'historyBatches' | 'earlyStopBatches'>,
    work: () => Promise<T>,
  ) {
    const from = performance.now();
    try {
      return await work();
    } finally {
      timing[phase] += performance.now() - from;
    }
  }
  const threads = await measure('threadsMs', async () =>
    (await input.threadStore.list(input.userId)).filter(
      (thread) =>
        (thread.createdBy === input.userId || thread.createdBy === 'system') &&
        (input.projectId === undefined || thread.projectPath === input.projectId),
    ),
  );
  if (input.projectId !== undefined && threads.length === 0)
    return { artifacts: [], total: 0, workLineage: 'resolved', complete: true };
  if (input.projectId !== undefined) {
    threads.sort((a, b) => b.lastActiveAt - a.lastActiveAt || b.id.localeCompare(a.id));
  }
  const threadTitles = new Map(threads.map((thread) => [thread.id, thread.title ?? thread.id]));
  const readiness: RecentWorkHistoryReady = () => input.onHistoryReady?.();
  const historyOptions = input.projectId === undefined ? undefined : { threadIds: threads.map((thread) => thread.id) };
  const readHistory = () =>
    measure(
      'historyHydrateMs',
      async (): Promise<WorkHistory | 'pending' | undefined> =>
        input.messageStore?.getRecentOwnerWorkCandidates?.(input.userId, readiness, historyOptions),
    ).catch(() => undefined);
  const linkReads = new Map<string, Promise<ThreadArtifactDTO[]>>();
  const readLinked: WorkspaceLinkArtifactReader | undefined =
    input.readLinked &&
    ((message) => {
      const existing = linkReads.get(message.id);
      if (existing) return existing;
      const next = measure('readLinkedMs', () => input.readLinked!(message));
      linkReads.set(message.id, next);
      return next;
    });
  const scanInput = { userId: input.userId, threadTitles, readLinked };
  const initialScan = measure('recentScanMs', async () => {
    if (!input.messageStore) return;
    // Cache only message discovery. Each request still checks canonical Work manifests,
    // accepted file receipts and lineage against their current owners.
    let threadSource = threadSources.get(input.threadStore);
    if (threadSource === undefined) {
      threadSource = ++nextThreadSource;
      threadSources.set(input.threadStore, threadSource);
    }
    const key = JSON.stringify([
      threadSource,
      input.userId,
      input.projectId,
      input.limit,
      Boolean(readLinked),
      [...threadTitles],
    ]);
    const cached = input.cacheView ? recentWorkScans.get(key) : undefined;
    if (cached) {
      recentWorkScans.delete(key);
      if (cached.source === input.messageStore && cached.expiresAt > Date.now()) {
        recentWorkScans.set(key, cached);
        return cached.value;
      }
    }
    const inFlight = input.cacheView ? inFlightScans.get(key) : undefined;
    if (inFlight?.source === input.messageStore && inFlight.generation === startedAtGeneration) return inFlight.work;
    const work =
      input.projectId === undefined
        ? collectRecentGlobalWorkCandidates({
            ...scanInput,
            store: input.messageStore,
            limit: input.limit,
            // One page window plus family-collapse headroom; the scan stops at a complete
            // timeline boundary once the newest window already yields enough families, instead
            // of always reading the full 512-message budget for a 3-card view.
            artifactLimit: Math.min(SCAN_ARTIFACT_LIMIT, Math.max(input.limit * 4, 12)),
          })
        : collectRecentProjectWorkCandidates({ ...scanInput, store: input.messageStore });
    const pending = { source: input.messageStore, generation: startedAtGeneration, work };
    if (input.cacheView && (inFlight || inFlightScans.size < RECENT_WORKS_VIEW_LIMIT)) inFlightScans.set(key, pending);
    const scan = await work.finally(() => {
      if (inFlightScans.get(key) === pending) inFlightScans.delete(key);
    });
    if (
      input.cacheView &&
      scan.complete &&
      viewGeneration === startedAtGeneration &&
      workspaceLinkArtifactGeneration() === currentLinkGeneration
    ) {
      if (recentWorkScans.size >= RECENT_WORKS_VIEW_LIMIT) {
        const oldest = recentWorkScans.keys().next();
        if (!oldest.done) recentWorkScans.delete(oldest.value);
      }
      recentWorkScans.set(key, {
        userId: input.userId,
        source: input.messageStore,
        expiresAt: Date.now() + RECENT_WORKS_VIEW_TTL_MS,
        value: {
          ...scan,
          messages: scan.messages.filter((message) => message.extra?.systemKind === 'content_modification_receipt'),
        },
      });
    }
    return scan;
  }).catch(() => undefined);
  const availability = checkRecentWorksAvailability();
  // Expand the top window when family collapse leaves too few cards or a selected revision is stale.
  const windowSize = Math.max(input.limit * 4, 24);
  const lineageBudget = windowSize * 4;
  const lineageByArtifact = new WeakMap<GlobalArtifactDTO, { artifact: GlobalArtifactDTO; resolved: boolean }>();
  const acceptedById = new Map<string, Promise<{ artifacts: GlobalArtifactDTO[]; complete: boolean }>>();

  const project = async (scan: RecentGlobalWorkScanResult, owned: readonly GlobalArtifactDTO[]) => {
    const receipts = scan.messages.filter((message) => message.extra?.systemKind === 'content_modification_receipt');
    const accepted = await Promise.all(
      receipts.map((message) => {
        const existing = acceptedById.get(message.id);
        if (existing) return existing;
        const threadTitle = threadTitles.get(message.threadId);
        if (threadTitle === undefined) return { artifacts: [], complete: true };
        const next = input.readAccepted(message.threadId, [message]).then((result) => ({
          complete: result.complete,
          artifacts: result.artifacts.map((artifact) => ({ ...artifact, threadId: message.threadId, threadTitle })),
        }));
        acceptedById.set(message.id, next);
        return next;
      }),
    );
    const candidates = [...scan.artifacts, ...accepted.flatMap((group) => group.artifacts), ...owned];
    const ordered = projectRecentWorks(candidates, 'unavailable', SCAN_ARTIFACT_LIMIT);
    const eligible: GlobalArtifactDTO[] = [];
    const projected: GlobalArtifactDTO[] = [];
    let workLineage: GlobalArtifactsResponse['workLineage'] = 'resolved';
    let artifacts: GlobalArtifactDTO[] = [];
    let rank = 0;
    do {
      eligible.length = 0;
      await measure('statCheckMs', async () => {
        while (
          rank < ordered.length &&
          eligible.length < windowSize &&
          projected.length + eligible.length < lineageBudget
        ) {
          const artifact = ordered[rank++]!;
          if (await availability.observed(artifact.url)) eligible.push(artifact);
        }
      });
      const uncached = eligible.filter((artifact) => !lineageByArtifact.has(artifact));
      if (uncached.length || (rank === 0 && !projected.length)) {
        const lineage = await measure('lineageMs', () => input.resolveLineage(uncached));
        if (lineage.workLineage !== 'resolved') workLineage = lineage.workLineage;
        if (lineage.artifacts.length === uncached.length) {
          uncached.forEach((artifact, index) =>
            lineageByArtifact.set(artifact, {
              artifact: lineage.artifacts[index]!,
              resolved: lineage.workLineage === 'resolved',
            }),
          );
        }
      }
      for (const artifact of eligible) {
        const enriched = lineageByArtifact.get(artifact);
        if (!enriched?.resolved) workLineage = 'unavailable';
        projected.push(enriched?.artifact ?? artifact);
      }
      artifacts = projectRecentWorks(projected, workLineage, input.limit);
    } while (
      rank < ordered.length &&
      projected.length < lineageBudget &&
      (artifacts.length < input.limit || (workLineage === 'resolved' && !selectedWorkRevisionsAreCurrent(artifacts)))
    );
    return {
      artifacts,
      total: artifacts.length,
      workLineage,
      complete:
        accepted.every((group) => group.complete) &&
        availability.complete() &&
        candidates.length <= SCAN_ARTIFACT_LIMIT &&
        (rank === ordered.length || (artifacts.length >= input.limit && selectedWorkRevisionsAreCurrent(artifacts))) &&
        (artifacts.length === 0 || workLineage === 'resolved'),
    };
  };

  const consume = async (owned: readonly GlobalArtifactDTO[], independentComplete: boolean) => {
    let scan: RecentGlobalWorkScanResult = (await initialScan) ?? {
      artifacts: [],
      messages: [],
      unprojectedSourceIds: [],
      projectedSourceUrls: new Map<string, string[]>(),
      complete: false,
      scannedMessages: 0,
    };
    // Older independent Works can fill display cards while newer message deliveries are still unhydrated.
    const recentCoverage = scan.artifacts.filter((artifact) => !artifact.url?.startsWith(RAW_WORKSPACE_URL));
    let result = scan.complete || recentCoverage.length >= input.limit ? await project(scan, owned) : undefined;
    let historyPending = false;
    let historyIncomplete = false;
    if (
      !scan.complete &&
      (!result || result.artifacts.length < input.limit || !selectedWorkRevisionsAreCurrent(result.artifacts))
    ) {
      const history = await readHistory();
      if (history === 'pending') historyPending = true;
      else if (history) {
        let historyPrefixProven = false;
        try {
          if (!history.batches) {
            scan = await mergeRecentWorkHistory({ ...scanInput, recent: scan, history });
            result = await project(scan, owned);
          } else {
            const batches = history
              .batches(new Set(scan.messages.map((message) => message.id)))
              [Symbol.asyncIterator]();
            let projectionsComplete = true;
            try {
              while (true) {
                const next = await measure('historyHydrateMs', () => batches.next());
                if (next.done) {
                  scan = { ...scan, complete: history.complete && projectionsComplete };
                  break;
                }
                timing.historyBatches++;
                const page = next.value;
                scan = await mergeRecentWorkHistory({
                  ...scanInput,
                  recent: scan,
                  history: { messages: page.messages, complete: history.complete },
                });
                projectionsComplete &&= scan.complete;
                result = await project(scan, owned);
                if (
                  page.endsTimelineGroup &&
                  result.artifacts.length >= input.limit &&
                  result.artifacts.at(-1)!.createdAt > page.oldestTime &&
                  result.workLineage === 'resolved' &&
                  selectedWorkRevisionsAreCurrent(result.artifacts)
                ) {
                  timing.earlyStopBatches = timing.historyBatches;
                  historyPrefixProven = true;
                  // Older source timestamps cannot replace a selected family's current owner revision.
                  scan = { ...scan, complete: false };
                  break;
                }
              }
            } finally {
              await batches.return?.();
            }
          }
          historyIncomplete = !history.complete && !historyPrefixProven;
        } catch (error) {
          log.warn({ err: error }, '[Task229] recent works history read failed');
          historyIncomplete = true;
          scan = { ...scan, complete: false };
        }
      }
    }
    result ??= await project(scan, owned);
    return {
      scan,
      historyIncomplete,
      result: {
        ...result,
        ...(historyPending || (result.artifacts.length < input.limit && !availability.complete())
          ? { historyPending: true as const }
          : {}),
        complete: result.complete && scan.complete && independentComplete,
      },
    };
  };
  // Includes projection before the catalogue rechecks canonical manifests and authorization.
  const { scan, historyIncomplete, result } = await withIndependentWorksRead(
    input.independent,
    input.userId,
    async (reader) => {
      if (!reader?.readRecent) return consume([], false);
      const owned = await measure('independentWorksMs', () =>
        reader.readRecent!({
          ownerUserId: input.userId,
          threadTitles,
          limit: input.limit,
        }),
      );
      return consume(owned.artifacts, owned.complete);
    },
  ).catch(() => consume([], false));
  if (historyIncomplete && readiness.generation !== undefined) {
    // The owner snapshot also serves other projects and callers with access to workspace deliveries.
    readiness.resume =
      input.projectId === undefined && input.readLinked
        ? {
            discardSourceIds: scan.unprojectedSourceIds,
            confirmedMissingSourceIds: [...scan.projectedSourceUrls].flatMap(([id, urls]) =>
              urls.every((url) => availability.missingUrls.has(url)) ? [id] : [],
            ),
          }
        : { discardSourceIds: [] };
    const resumed = await readHistory();
    if (resumed === 'pending') result.historyPending = true;
  }
  log.info(
    { ...timing, gitProbes: gitWorktreeProbeCount() - initialGitProbes, totalMs: performance.now() - started },
    '[Task229] recent works read diagnostic',
  );
  return result;
}
