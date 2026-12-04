import { getThreadIdFromPathname } from '@/components/ThreadSidebar/thread-navigation';
import { type Thread, useChatStore } from '@/stores/chatStore';
import { parseSidebarSnapshotRows, useSidebarProjectionStore } from '@/stores/sidebarProjectionStore';
import { apiFetch } from '@/utils/api-client';
import { getApiGetGeneration } from '@/utils/api-get-generation';
import { apiSessionIdentity } from '@/utils/api-session-identity';
import { loadSidebarSnapshot } from '@/utils/offline-store';
import { __resetSidebarProjectionObservabilityForTests } from '@/utils/sidebar-projection-observability';

type SidebarThread = Thread & {
  unreadCount?: number;
  hasUserMention?: boolean;
};

let activeRefreshCallers = 0;
let expandingEarlier = 0;
const validators: Record<'startup' | 'full', string | null> = { startup: null, full: null };
let validatorOwner = apiSessionIdentity.getSnapshot();
let fullSnapshotOwner: string | null = null;

function isUnchangedSnapshot(response: Response, responseEtag: string | null, scope: 'startup' | 'full'): boolean {
  if (response.status === 304) {
    if (responseEtag) validators[scope] = responseEtag;
    return true;
  }
  return Boolean(responseEtag && responseEtag === validators[scope]);
}

function hydrateLegacyThreadStore(threads: SidebarThread[], hasOlderThreads: boolean): void {
  // Sidebar reads only the narrow projection above. Keep the wider response
  // hydrated for legacy Chat-owned surfaces until their separate migration.
  const chatStore = useChatStore.getState();
  chatStore.setThreads(threads, hasOlderThreads ? { persist: false } : undefined);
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
  responseEtag: string | null,
  scope: 'startup' | 'full',
): Promise<boolean> {
  const payload = (await response.json()) as { threads?: SidebarThread[]; hasOlderThreads?: boolean };
  const hasOlderThreads = scope === 'startup' && payload.hasOlderThreads === true;
  const threads = Array.isArray(payload.threads) ? payload.threads : [];
  const rows = parseSidebarSnapshotRows(threads);
  const generation = getApiGetGeneration(response);
  if (generation == null) return false;
  const applied = useSidebarProjectionStore.getState().applySidebarSnapshot(rows, generation, { hasOlderThreads });
  if (!applied) {
    // A peer consuming the same cloned physical response may have committed
    // this exact generation first. That caller still observed canonical truth.
    const observedByPeer = useSidebarProjectionStore.getState().appliedGeneration === generation;
    if (observedByPeer && responseEtag) validators[scope] = responseEtag;
    return observedByPeer;
  }
  if (responseEtag) validators[scope] = responseEtag;
  hydrateLegacyThreadStore(threads, hasOlderThreads);
  return true;
}

async function fetchAndApplySidebarSnapshot(afterCurrentGet: boolean, includeEarlier: boolean): Promise<boolean> {
  try {
    const owner = apiSessionIdentity.getSnapshot();
    if (validatorOwner !== owner) {
      validatorOwner = owner;
      validators.startup = validators.full = null;
      fullSnapshotOwner = null;
    }
    const scope =
      expandingEarlier > 0 || (owner.ownerUserId !== null && fullSnapshotOwner === owner.ownerUserId)
        ? 'full'
        : 'startup';
    const receipts = Object.values(useSidebarProjectionStore.getState().pendingThreadCommands).filter(
      (command) => command.field === 'title' && command.confirmed,
    );
    const ifNoneMatch = validators[scope];
    const active = typeof window === 'undefined' ? 'default' : getThreadIdFromPathname(window.location.pathname);
    const path =
      scope === 'full'
        ? '/api/threads?view=sidebar'
        : '/api/threads?view=sidebar&scope=startup' +
          (active === 'default' ? '' : '&activeThreadId=' + encodeURIComponent(active));
    const response = await apiFetch(path, undefined, {
      // A read begun before these PATCH receipts may still carry the previous title.
      afterCurrentGet: afterCurrentGet || receipts.length > 0,
      ...(ifNoneMatch ? { ifNoneMatch } : {}),
    });
    if (owner.ownerUserId !== null && apiSessionIdentity.getSnapshot() !== owner) return false;
    if (!response.ok && response.status !== 304) return false;
    const responseEtag = response.headers.get('etag');
    const observed =
      isUnchangedSnapshot(response, responseEtag, scope) ||
      (response.ok && (await applySidebarResponse(response, responseEtag, scope)));
    if (!observed) return false;
    if (includeEarlier) fullSnapshotOwner = apiSessionIdentity.getSnapshot().ownerUserId;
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
    return false;
  }
}

async function runSidebarRefresh(afterCurrentGet: boolean, includeEarlier = false): Promise<boolean> {
  activeRefreshCallers += 1;
  if (includeEarlier) expandingEarlier += 1;
  useSidebarProjectionStore.getState().setRefreshing(true);
  try {
    return await fetchAndApplySidebarSnapshot(afterCurrentGet, includeEarlier);
  } finally {
    activeRefreshCallers -= 1;
    if (includeEarlier) expandingEarlier -= 1;
    if (activeRefreshCallers === 0) useSidebarProjectionStore.getState().setRefreshing(false);
  }
}

/**
 * Replace the rebuildable Sidebar projection with the server's canonical snapshot.
 * The shared apiFetch exact-GET coordinator prevents concurrent mount/online/
 * reconnect callers from duplicating a Sidebar read.
 */
export async function refreshSidebarThreadSnapshot(): Promise<boolean> {
  return runSidebarRefresh(false);
}

/** Edge events carry no truth; they only dirty the canonical Sidebar read. */
export function invalidateSidebarProjection(): Promise<boolean> {
  return runSidebarRefresh(true);
}

/** Expand the canonical read only when navigation or a command needs older rows. */
export function readEarlierSidebarThreads(): Promise<boolean> {
  const { hasCanonicalSnapshot, hasOlderThreads } = useSidebarProjectionStore.getState();
  return hasCanonicalSnapshot && !hasOlderThreads ? Promise.resolve(true) : runSidebarRefresh(false, true);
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
  activeRefreshCallers = expandingEarlier = 0;
  validators.startup = validators.full = null;
  fullSnapshotOwner = null;
  validatorOwner = apiSessionIdentity.getSnapshot();
  __resetSidebarProjectionObservabilityForTests();
}
