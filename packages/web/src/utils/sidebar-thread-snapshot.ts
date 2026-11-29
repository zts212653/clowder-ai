import { type Thread, useChatStore } from '@/stores/chatStore';
import {
  parseSidebarSnapshotRows,
  type SidebarSnapshotMeta,
  type SidebarSnapshotRow,
  useSidebarProjectionStore,
} from '@/stores/sidebarProjectionStore';
import { apiFetch } from '@/utils/api-client';
import { getApiGetGeneration } from '@/utils/api-get-generation';
import { apiSessionIdentity } from '@/utils/api-session-identity';
import { loadSidebarSnapshot } from '@/utils/offline-store';
import { __resetSidebarProjectionObservabilityForTests } from '@/utils/sidebar-projection-observability';

function parseMeta(value: unknown): SidebarSnapshotMeta | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const rawCounts =
    raw.tabCounts && typeof raw.tabCounts === 'object' ? (raw.tabCounts as Record<string, unknown>) : null;
  if (!rawCounts) return null;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);
  return {
    totalCount: num(raw.totalCount),
    returnedCount: num(raw.returnedCount),
    hasMore: raw.hasMore === true,
    nextOffset: num(raw.nextOffset),
    tabCounts: {
      pinned: num(rawCounts.pinned),
      recent: num(rawCounts.recent),
      project: num(rawCounts.project),
      system: num(rawCounts.system),
      favorites: num(rawCounts.favorites),
    },
    uncategorizedCount: num(raw.uncategorizedCount),
    projectPaths: Array.isArray(raw.projectPaths)
      ? raw.projectPaths.filter((entry): entry is string => typeof entry === 'string')
      : [],
  };
}

type SidebarThread = Thread & {
  unreadCount?: number;
  hasUserMention?: boolean;
};

const SIDEBAR_BASE_PATH = '/api/threads?view=sidebar';
const SIDEBAR_ALL_PATH = '/api/threads?view=sidebar&scope=all';
const DEFAULT_LOAD_MORE_LIMIT = 100;
const MAX_SIDEBAR_PAGE_LIMIT = 500;
const MAX_HYDRATE_IDS = 200;
const GROUP_QUERY_PREFIX = '&includeThreadIds=';
// Keep the URL below common request-line limits.
const MAX_GROUP_QUERY_LENGTH = 7500;

let activeRefreshCallers = 0;
let sidebarSnapshotEtag: string | null = null;
let sidebarSnapshotEtagUrl: string | null = null;
let fullScopeLoaded = false;
let loadedRegularLimit = 0;
let loadMoreInFlight: Promise<boolean> | null = null;
let loadAllInFlight: Promise<boolean> | null = null;
let sidebarGroupScope: { query: string | null; ownerGeneration: number } = { query: '', ownerGeneration: 0 };
let appliedGroupQuery = '';

export function setSidebarGroupThreadIds(ids: readonly string[]): void {
  const encoded = [...new Set(ids)]
    .filter((id) => id && id !== 'default')
    .sort()
    .map((id) => encodeURIComponent(id))
    .join(',');
  // Use the full snapshot if the group cannot fit; its ETag must cover every member.
  sidebarGroupScope = {
    query: encoded.length > MAX_GROUP_QUERY_LENGTH ? null : encoded && GROUP_QUERY_PREFIX + encoded,
    ownerGeneration: apiSessionIdentity.getSnapshot().generation,
  };
}

interface SidebarIdReadScope {
  batches: Map<string, Promise<boolean>>;
  tail: Promise<boolean>;
}

function newSidebarIdReadScope(): SidebarIdReadScope {
  return { batches: new Map(), tail: Promise.resolve(true) };
}

let sidebarIdReadScope = newSidebarIdReadScope();

function currentSnapshotPath(): string {
  const groups =
    sidebarGroupScope.ownerGeneration === apiSessionIdentity.getSnapshot().generation ? sidebarGroupScope.query : '';
  if (fullScopeLoaded || groups === null) return SIDEBAR_ALL_PATH;
  const limit = loadedRegularLimit > 0 ? `&limit=${loadedRegularLimit}` : '';
  return SIDEBAR_BASE_PATH + limit + groups;
}

function isUnchangedSnapshot(response: Response, responseEtag: string | null, requestPath: string): boolean {
  if (response.status === 304) {
    if (responseEtag) {
      sidebarSnapshotEtag = responseEtag;
      sidebarSnapshotEtagUrl = requestPath;
    }
    return true;
  }
  return Boolean(responseEtag && sidebarSnapshotEtagUrl === requestPath && responseEtag === sidebarSnapshotEtag);
}

function hydrateLegacyThreadStore(threads: SidebarThread[], mode: 'replace' | 'append' = 'replace'): void {
  // Sidebar reads only the narrow projection above. Keep the wider response
  // hydrated for legacy Chat-owned surfaces until their separate migration.
  const chatStore = useChatStore.getState();
  if (mode === 'append' && Array.isArray(chatStore.threads) && chatStore.threads.length > 0) {
    const existing = [...chatStore.threads];
    const indexById = new Map(existing.map((thread, index) => [thread.id, index] as const));
    for (const thread of threads) {
      const idx = indexById.get(thread.id);
      if (idx !== undefined) {
        existing[idx] = thread;
      } else {
        indexById.set(thread.id, existing.length);
        existing.push(thread);
      }
    }
    chatStore.setThreads(existing);
  } else {
    chatStore.setThreads(threads);
  }
  // Keep pending titles visible while canonical rows remain available for reconciliation.
  for (const command of Object.values(useSidebarProjectionStore.getState().pendingThreadCommands)) {
    if (command.field === 'title') chatStore.updateThreadTitle(command.threadId, command.value as string);
  }
  for (const thread of threads) {
    if ((thread.unreadCount ?? 0) > 0 || thread.hasUserMention) {
      chatStore.initThreadUnread(thread.id, thread.unreadCount ?? 0, !!thread.hasUserMention);
    }
  }
  chatStore.setLoadingThreads(false);
}

async function applySidebarResponse(
  response: Response,
  responseEtag: string | null,
  requestPath: string,
): Promise<boolean> {
  const payload = (await response.json()) as { threads?: SidebarThread[]; sidebarMeta?: unknown };
  const threads = Array.isArray(payload.threads) ? payload.threads : [];
  const rows = parseSidebarSnapshotRows(threads);
  const meta = parseMeta(payload.sidebarMeta);
  const generation = getApiGetGeneration(response);
  if (generation == null) return false;
  const store = useSidebarProjectionStore.getState();
  const applied =
    meta !== null
      ? store.applySidebarSnapshot(rows, generation, { meta })
      : store.applySidebarSnapshot(rows, generation);
  if (!applied) {
    // A peer consuming the same cloned physical response may have committed
    // this exact generation first. That caller still observed canonical truth.
    const observedByPeer = useSidebarProjectionStore.getState().appliedGeneration === generation;
    if (observedByPeer && responseEtag) {
      sidebarSnapshotEtag = responseEtag;
      sidebarSnapshotEtagUrl = requestPath;
    }
    return observedByPeer;
  }
  if (responseEtag) {
    sidebarSnapshotEtag = responseEtag;
    sidebarSnapshotEtagUrl = requestPath;
  }
  // A new first screen replaces its rows. Recheck deferred groups against
  // that snapshot, but keep their coverage across unchanged reads and renders.
  sidebarIdReadScope = newSidebarIdReadScope();
  const groupStart = requestPath.indexOf(GROUP_QUERY_PREFIX);
  appliedGroupQuery = groupStart === -1 ? '' : requestPath.slice(groupStart);
  const included = new URLSearchParams(appliedGroupQuery.slice(1)).get('includeThreadIds');
  if (included) {
    const covered = Promise.resolve(true);
    for (const id of included.split(',')) sidebarIdReadScope.batches.set(id, covered);
  }
  hydrateLegacyThreadStore(threads, 'replace');
  return true;
}

async function fetchAndApplySidebarSnapshot(afterCurrentGet: boolean): Promise<boolean> {
  try {
    const session = apiSessionIdentity.getSnapshot();
    const receipts = Object.values(useSidebarProjectionStore.getState().pendingThreadCommands).filter(
      (command) => command.field === 'title' && command.confirmed,
    );
    const requestPath = currentSnapshotPath();
    const ifNoneMatch = sidebarSnapshotEtagUrl === requestPath ? sidebarSnapshotEtag : null;
    const response = await apiFetch(requestPath, undefined, {
      afterCurrentGet: afterCurrentGet || receipts.length > 0,
      ...(ifNoneMatch ? { ifNoneMatch } : {}),
    });
    if (!response.ok && response.status !== 304) return false;
    const responseEtag = response.headers.get('etag');
    if (apiSessionIdentity.getSnapshot() !== session) return false;
    const observed =
      isUnchangedSnapshot(response, responseEtag, requestPath) ||
      (response.ok && (await applySidebarResponse(response, responseEtag, requestPath)));
    if (!observed) return false;
    // A page's 304 says nothing about rows hydrated by ID outside that page.
    // Reconcile receipts and the active old-link row through bounded ID reads; the page ETag cannot validate them.
    const freshRows = new Map<string, SidebarSnapshotRow>();
    const activeId = useChatStore.getState().currentThreadId;
    const ids = [
      ...new Set([
        ...receipts.map((receipt) => receipt.threadId),
        ...(activeId && activeId !== 'default' && requestPath !== SIDEBAR_ALL_PATH ? [activeId] : []),
      ]),
    ];
    for (let offset = 0; offset < ids.length; offset += MAX_HYDRATE_IDS) {
      const scope = sidebarIdReadScope;
      const read = scope.tail.then(() =>
        readSidebarIdBatch(
          scope,
          ids.slice(offset, offset + MAX_HYDRATE_IDS),
          afterCurrentGet || receipts.length > 0,
          (rows) => {
            for (const row of rows) freshRows.set(row.id, row);
          },
        ),
      );
      scope.tail = read;
      const applied = await read;
      if (!applied || apiSessionIdentity.getSnapshot() !== session) return false;
    }
    const projection = useSidebarProjectionStore.getState();
    const pendingIds = new Set(Object.values(projection.pendingThreadCommands).map((command) => command.id));
    for (const { id, threadId } of receipts) {
      if (!pendingIds.has(id)) continue;
      projection.failSidebarCommand(id);
      const row = freshRows.get(threadId);
      if (row) useChatStore.getState().updateThreadTitle(threadId, row.title ?? '');
    }
    return true;
  } catch {
    return false;
  }
}

async function runSidebarRefresh(afterCurrentGet: boolean): Promise<boolean> {
  activeRefreshCallers += 1;
  useSidebarProjectionStore.getState().setRefreshing(true);
  try {
    return await fetchAndApplySidebarSnapshot(afterCurrentGet);
  } finally {
    activeRefreshCallers -= 1;
    if (activeRefreshCallers === 0) useSidebarProjectionStore.getState().setRefreshing(false);
  }
}

/**
 * Replace the rebuildable Sidebar projection with the server's canonical snapshot.
 * The shared apiFetch exact-GET coordinator prevents concurrent mount/online/
 * reconnect callers from amplifying physical full-list reads.
 */
export async function refreshSidebarThreadSnapshot(): Promise<boolean> {
  return runSidebarRefresh(false);
}

/** Edge events carry no truth; they only dirty the canonical snapshot read. */
export function invalidateSidebarProjection(): Promise<boolean> {
  return runSidebarRefresh(true);
}

async function readSidebarIdBatch(
  scope: SidebarIdReadScope,
  ids: readonly string[],
  afterCurrentGet = false,
  onApplied?: (rows: readonly SidebarSnapshotRow[]) => void,
): Promise<boolean> {
  if (scope !== sidebarIdReadScope) return false;
  try {
    const path = `${SIDEBAR_BASE_PATH}&ids=${encodeURIComponent(ids.join(','))}`;
    const response = await apiFetch(path, undefined, { afterCurrentGet });
    if (!response.ok) return false;
    const { threads } = (await response.json()) as { threads?: SidebarThread[] };
    if (scope !== sidebarIdReadScope || !Array.isArray(threads)) return false;
    if (threads.length === 0) {
      for (const id of ids) scope.batches.set(id, Promise.resolve(true));
      onApplied?.([]);
      return true;
    }
    const rows = parseSidebarSnapshotRows(threads);
    const generation = getApiGetGeneration(response);
    if (generation == null) return false;
    const applied = useSidebarProjectionStore.getState().applySidebarSnapshot(rows, generation, { mode: 'append' });
    if (applied) hydrateLegacyThreadStore(threads, 'append');
    const observed = applied || useSidebarProjectionStore.getState().appliedGeneration === generation;
    if (observed) {
      for (const id of ids) scope.batches.set(id, Promise.resolve(true));
      onApplied?.(rows);
    }
    return observed;
  } catch {
    return false;
  }
}

/** Hydrate specific deferred thread IDs (e.g. currently open old thread or group members). */
export async function ensureSidebarThreadIdsLoaded(ids: readonly string[]): Promise<boolean> {
  const existingIds = new Set(useSidebarProjectionStore.getState().rows.map((row) => row.id));
  const scope = sidebarIdReadScope;
  const requests = new Set<Promise<boolean>>();
  const unread: string[] = [];
  for (const id of new Set(ids)) {
    if (!id || id === 'default' || existingIds.has(id)) continue;
    const known = scope.batches.get(id);
    if (known) requests.add(known);
    else unread.push(id);
  }

  // Keep batches in generation order so distinct appends cannot supersede
  // one another. A successful batch also covers IDs the API withheld or did not find.
  for (let offset = 0; offset < unread.length; offset += MAX_HYDRATE_IDS) {
    const batch = unread.slice(offset, offset + MAX_HYDRATE_IDS);
    const request = scope.tail.then(async () => {
      const read = await readSidebarIdBatch(scope, batch);
      if (!read) {
        for (const id of batch) scope.batches.delete(id);
      }
      return read;
    });
    scope.tail = request;
    for (const id of batch) scope.batches.set(id, request);
    requests.add(request);
  }
  return (await Promise.all(requests)).every(Boolean);
}

/** Fetch the next page of deferred older threads on scroll / explicit load-more. */
export function loadMoreSidebarThreads(pageSize = DEFAULT_LOAD_MORE_LIMIT): Promise<boolean> {
  if (loadMoreInFlight) return loadMoreInFlight;
  const store = useSidebarProjectionStore.getState();
  const meta = store.sidebarMeta;
  if (!meta?.hasMore) return Promise.resolve(false);

  const run = (async () => {
    store.setLoadingMore?.(true);
    try {
      const path = `${SIDEBAR_BASE_PATH}&offset=${meta.nextOffset}&limit=${pageSize}${appliedGroupQuery}`;
      const response = await apiFetch(path, undefined, { afterCurrentGet: false });
      if (!response.ok) return false;
      const payload = (await response.json()) as { threads?: SidebarThread[]; sidebarMeta?: unknown };
      const threads = Array.isArray(payload.threads) ? payload.threads : [];
      const rows = parseSidebarSnapshotRows(threads);
      const nextMeta = parseMeta(payload.sidebarMeta);
      const generation = getApiGetGeneration(response);
      if (generation == null) return false;
      const applied = useSidebarProjectionStore.getState().applySidebarSnapshot(rows, generation, {
        mode: 'append',
        ...(nextMeta !== null ? { meta: nextMeta } : {}),
      });
      if (applied) {
        const nextLoadedLimit = Math.max(loadedRegularLimit, nextMeta?.nextOffset ?? meta.nextOffset + rows.length);
        if (nextLoadedLimit > MAX_SIDEBAR_PAGE_LIMIT) {
          fullScopeLoaded = true;
        } else if (nextLoadedLimit > 0) {
          loadedRegularLimit = nextLoadedLimit;
        }
        hydrateLegacyThreadStore(threads, 'append');
      }
      return applied;
    } catch {
      return false;
    } finally {
      useSidebarProjectionStore.getState().setLoadingMore?.(false);
      loadMoreInFlight = null;
    }
  })();

  loadMoreInFlight = run;
  return run;
}

/** Expand the sidebar projection to all active threads on demand (e.g. Project tab, label filter, organizer). */
export function ensureAllSidebarThreadsLoaded(options: { force?: boolean } = {}): Promise<boolean> {
  const meta = useSidebarProjectionStore.getState().sidebarMeta;
  if (!options.force && (!meta || !meta.hasMore)) return Promise.resolve(true);
  if (loadAllInFlight) return loadAllInFlight;
  fullScopeLoaded = true;
  const run = runSidebarRefresh(false).finally(() => {
    loadAllInFlight = null;
  });
  loadAllInFlight = run;
  return run;
}

/** Server-side sidebar search across all threads when only the first-screen slice is loaded. */
export async function searchSidebarThreads(query: string, signal?: AbortSignal): Promise<SidebarSnapshotRow[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const response = await apiFetch(`${SIDEBAR_BASE_PATH}&q=${encodeURIComponent(trimmed)}`, { signal });
  if (!response.ok) return [];
  const payload = (await response.json()) as { threads?: unknown };
  return parseSidebarSnapshotRows(payload.threads);
}

export async function bootstrapSidebarThreadSnapshot(): Promise<boolean> {
  try {
    const cached = await loadSidebarSnapshot();
    if (!cached) return false;
    return useSidebarProjectionStore.getState().applySidebarSnapshot(cached, 0, { source: 'cache' });
  } catch {
    return false;
  }
}

export function __resetSidebarRefreshForTests(): void {
  activeRefreshCallers = 0;
  sidebarSnapshotEtag = null;
  sidebarSnapshotEtagUrl = null;
  fullScopeLoaded = false;
  loadedRegularLimit = 0;
  loadMoreInFlight = null;
  loadAllInFlight = null;
  setSidebarGroupThreadIds([]);
  appliedGroupQuery = '';
  sidebarIdReadScope = newSidebarIdReadScope();
  __resetSidebarProjectionObservabilityForTests();
}
