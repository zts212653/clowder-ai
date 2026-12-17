import { getThreadIdFromPathname } from '@/components/ThreadSidebar/thread-navigation';
import { type Thread, useChatStore } from '@/stores/chatStore';
import { parseSidebarSnapshotRows, useSidebarProjectionStore } from '@/stores/sidebarProjectionStore';
import { apiFetch, ensureApiSession } from '@/utils/api-client';
import { getApiGetGeneration } from '@/utils/api-get-generation';
import { apiSessionIdentity } from '@/utils/api-session-identity';
import { loadSidebarSnapshot } from '@/utils/offline-store';
import {
  __resetSidebarProjectionObservabilityForTests,
  recordSidebarInvalidationBatch,
} from '@/utils/sidebar-projection-observability';

type SidebarThread = Thread & {
  unreadCount?: number;
  hasUserMention?: boolean;
};

const fullSidebarPath = '/api/threads?view=sidebar';
const BACKGROUND_INVALIDATION_WINDOW_MS = 250;

type SidebarInvalidationEvent =
  | 'agent_message'
  | 'message_lifecycle_updated'
  | 'message_snapshot_updated'
  | 'thread_message_appended'
  | 'thread_updated'
  | 'thread_created'
  | 'active_execution.finalizing_changed'
  | 'intent_mode'
  | 'spawn_started'
  | 'queue_updated'
  | 'messages_queued'
  | 'messages_delivered'
  | 'read_latest';

interface SidebarInvalidationBatch {
  timer: ReturnType<typeof setTimeout>;
  eventCounts: Map<SidebarInvalidationEvent, number>;
}

function createReadScope() {
  return {
    identity: apiSessionIdentity.getSnapshot(),
    controller: new AbortController(),
    validators: { startup: null, full: null } as Record<'startup' | 'full', string | null>,
    active: 0,
    latest: 0,
    failedPath: null as string | null,
    expandingEarlier: 0,
    fullSnapshot: false,
    backgroundInvalidation: null as SidebarInvalidationBatch | null,
  };
}

let readScope = createReadScope();
let confirmedOwner = readScope.identity.ownerUserId;
apiSessionIdentity.subscribe(() => {
  const previous = readScope;
  readScope = createReadScope();
  previous.controller.abort();
  clearTimeout(previous.backgroundInvalidation?.timer);
  const owner = readScope.identity.ownerUserId;
  if (owner && confirmedOwner && owner !== confirmedOwner) {
    useSidebarProjectionStore.getState().resetForOwner();
    const chat = useChatStore.getState();
    chat.setThreads([], { persist: false });
    chat.setLoadingThreads(true);
  } else {
    if (previous.active) useSidebarProjectionStore.getState().setRefreshing(false);
    if (previous.expandingEarlier) useSidebarProjectionStore.setState({ loadingEarlier: false });
  }
  if (owner) confirmedOwner = owner;
});

function hydrateLegacyThreadStore(threads: SidebarThread[], skipPersistence: boolean): void {
  // Sidebar reads only the narrow projection above. Keep the wider response
  // hydrated for legacy Chat-owned surfaces until their separate migration.
  const chatStore = useChatStore.getState();
  chatStore.setThreads(threads, skipPersistence ? { persist: false } : undefined);
  // Keep a pending title in the live legacy view while the canonical snapshot is persisted unchanged.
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
  ifNoneMatch: string | null,
  scope: 'startup' | 'full',
  read: typeof readScope,
  directoryFirst: boolean,
): Promise<boolean | 'directory' | null> {
  if (read !== readScope) return null;
  const generation = getApiGetGeneration(response);
  const projection = useSidebarProjectionStore.getState();
  if (generation !== null && generation < projection.appliedGeneration) return null;
  const etag = response.headers.get('etag');
  if (response.status === 304 && ifNoneMatch) {
    if (etag) read.validators[scope] = etag;
    return true;
  }
  if (!response.ok) return false;
  if (etag && etag === read.validators[scope]) return true;
  const payload = (await response.json()) as {
    threads?: SidebarThread[];
    hasOlderThreads?: boolean;
    olderThreadCount?: number;
    detailsDeferred?: boolean;
  } | null;
  if (read !== readScope) return null;
  if (!Array.isArray(payload?.threads)) return false;
  const hasOlderThreads = scope === 'startup' && payload.hasOlderThreads === true;
  const olderThreadCount = Number.isSafeInteger(payload.olderThreadCount) ? payload.olderThreadCount : undefined;
  const threads = payload.threads;
  if (generation == null) return false;
  if (payload.detailsDeferred) {
    if (!directoryFirst) return false;
    const current = useSidebarProjectionStore.getState();
    if (current.hasCanonicalSnapshot) return true;
    if (!current.hasDirectorySnapshot) {
      hydrateLegacyThreadStore(threads, true);
      useSidebarProjectionStore.setState({ hasDirectorySnapshot: true, hasOlderThreads, olderThreadCount });
    }
    return 'directory';
  }
  const rows = parseSidebarSnapshotRows(threads);
  const applied = useSidebarProjectionStore.getState().applySidebarSnapshot(rows, generation, {
    hasOlderThreads,
    ...(olderThreadCount === undefined ? {} : { olderThreadCount }),
  });
  if (!applied) {
    // A peer consuming the same cloned physical response may have committed
    // this exact generation first. That caller still observed canonical truth.
    const observedByPeer = useSidebarProjectionStore.getState().appliedGeneration === generation;
    if (observedByPeer && etag) read.validators[scope] = etag;
    return observedByPeer ? true : null;
  }
  if (etag) read.validators[scope] = etag;
  hydrateLegacyThreadStore(threads, hasOlderThreads);
  return true;
}

async function fetchAndApplySidebarSnapshot(
  read: typeof readScope,
  path: string,
  afterCurrentGet: boolean,
  includeEarlier: boolean,
  directoryFirst = false,
): Promise<boolean | 'directory' | null> {
  try {
    const scope = path === fullSidebarPath ? 'full' : 'startup';
    const receipts = Object.values(useSidebarProjectionStore.getState().pendingThreadCommands).filter(
      (command) => command.field === 'title' && command.confirmed,
    );
    const projection = useSidebarProjectionStore.getState();
    const directory =
      directoryFirst && scope === 'startup' && !projection.hasCanonicalSnapshot && !projection.hasDirectorySnapshot;
    const ifNoneMatch = directory ? null : read.validators[scope];
    const response = await apiFetch(
      directory ? `${path}&details=deferred` : path,
      { signal: read.controller.signal },
      {
        // A read begun before these PATCH receipts may still carry the previous title.
        afterCurrentGet: afterCurrentGet || receipts.length > 0,
        ...(ifNoneMatch ? { ifNoneMatch } : {}),
        sessionIdentity: read.identity,
      },
    );
    const observed = await applySidebarResponse(response, ifNoneMatch, scope, read, directory);
    if (read !== readScope) return null;
    if (observed !== true) return observed;
    if (includeEarlier) read.fullSnapshot = true;
    if (receipts.length) {
      const projection = useSidebarProjectionStore.getState();
      const pendingIds = new Set(Object.values(projection.pendingThreadCommands).map((command) => command.id));
      for (const { id, threadId } of receipts) {
        if (!pendingIds.has(id)) continue;
        const row = projection.rows.find((thread) => thread.id === threadId);
        if (!row && projection.hasOlderThreads) continue;
        projection.failSidebarCommand(id);
        if (row) useChatStore.getState().updateThreadTitle(threadId, row.title ?? '');
      }
    }
    return true;
  } catch {
    return read === readScope ? false : null;
  }
}

function getSidebarReadPath(read: typeof readScope): string {
  if (read.expandingEarlier > 0 || read.fullSnapshot) return fullSidebarPath;
  const active = typeof window === 'undefined' ? 'default' : getThreadIdFromPathname(window.location.pathname);
  return `${fullSidebarPath}&scope=startup${active === 'default' ? '' : `&activeThreadId=${encodeURIComponent(active)}`}`;
}

async function runSidebarRefresh(
  afterCurrentGet: boolean,
  includeEarlier = false,
  directoryFirst = false,
): Promise<boolean> {
  if (!readScope.identity.ownerUserId) {
    const pending = readScope;
    await ensureApiSession().catch(() => {});
    if (!readScope.identity.ownerUserId) {
      if (pending === readScope) useSidebarProjectionStore.getState().setReadFailed(true);
      return false;
    }
  }
  const read = readScope;
  const attempt = ++read.latest;
  read.active += 1;
  if (includeEarlier) {
    read.expandingEarlier += 1;
    useSidebarProjectionStore.setState({ loadingEarlier: true });
  }
  useSidebarProjectionStore.getState().setRefreshing(true);
  try {
    let path = getSidebarReadPath(read);
    let result = await fetchAndApplySidebarSnapshot(read, path, afterCurrentGet, includeEarlier, directoryFirst);
    if (result === 'directory' && read === readScope) {
      path = getSidebarReadPath(read);
      result = await fetchAndApplySidebarSnapshot(read, path, afterCurrentGet, includeEarlier);
    }
    if (read === readScope) {
      // An earlier caller can observe the trailing GET for the same thread, but
      // a response for the old location cannot resolve a failed deep-link read.
      if (result === true && (attempt === read.latest || read.failedPath === null || read.failedPath === path)) {
        read.failedPath = null;
        useSidebarProjectionStore.getState().setReadFailed(false);
      } else if (result === false && attempt === read.latest) {
        read.failedPath = path;
        useSidebarProjectionStore.getState().setReadFailed(true);
      }
    }
    return result === true;
  } finally {
    read.active -= 1;
    if (includeEarlier) read.expandingEarlier -= 1;
    if (read === readScope) {
      if (includeEarlier && read.expandingEarlier === 0) useSidebarProjectionStore.setState({ loadingEarlier: false });
      if (read.active === 0) useSidebarProjectionStore.getState().setRefreshing(false);
    }
  }
}

/**
 * Replace the rebuildable Sidebar projection with the server's canonical snapshot.
 * The shared apiFetch exact-GET coordinator prevents concurrent mount/online/
 * reconnect callers from duplicating a Sidebar read.
 */
export async function refreshSidebarThreadSnapshot(options?: { directoryFirst: boolean }): Promise<boolean> {
  return runSidebarRefresh(false, false, options?.directoryFirst);
}

/** Edge events carry no truth; they only dirty the canonical Sidebar read. */
export function invalidateSidebarProjection(): Promise<boolean> {
  return runSidebarRefresh(true);
}

/** Group background hints before issuing a logical invalidation, not after a GET has already started. */
export function scheduleSidebarBackgroundInvalidation(event: SidebarInvalidationEvent): void {
  const read = readScope;
  const pending = read.backgroundInvalidation;
  if (pending) {
    pending.eventCounts.set(event, (pending.eventCounts.get(event) ?? 0) + 1);
    return;
  }

  const eventCounts = new Map([[event, 1]]);
  const timer = setTimeout(() => {
    read.backgroundInvalidation = null;
    if (read !== readScope) return;
    // Navigation or history expansion may have changed which snapshot can cover these hints.
    recordSidebarInvalidationBatch(getSidebarReadPath(read) === fullSidebarPath ? 'full' : 'startup', eventCounts);
    void invalidateSidebarProjection();
  }, BACKGROUND_INVALIDATION_WINDOW_MS);
  read.backgroundInvalidation = { timer, eventCounts };
}

/** Expand the canonical read only when navigation or a command needs older rows. */
export function readEarlierSidebarThreads(): Promise<boolean> {
  const { hasCanonicalSnapshot, hasOlderThreads } = useSidebarProjectionStore.getState();
  return hasCanonicalSnapshot && !hasOlderThreads ? Promise.resolve(true) : runSidebarRefresh(false, true);
}

export async function bootstrapSidebarThreadSnapshot(): Promise<boolean> {
  const read = readScope;
  try {
    const cached = await loadSidebarSnapshot();
    if (!cached || read !== readScope) return false;
    return useSidebarProjectionStore.getState().applySidebarSnapshot(cached, 0, { source: 'cache' });
  } catch {
    return false;
  }
}

export function __resetSidebarRefreshForTests(): void {
  clearTimeout(readScope.backgroundInvalidation?.timer);
  readScope = createReadScope();
  confirmedOwner = readScope.identity.ownerUserId;
  __resetSidebarProjectionObservabilityForTests();
}
