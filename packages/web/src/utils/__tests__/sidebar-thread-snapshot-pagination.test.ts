import { beforeEach, describe, expect, it, vi } from 'vitest';
import { markApiGetGeneration } from '@/utils/api-get-generation';

const mockApiFetch = vi.fn();
const mockSetThreads = vi.fn();
const mockInitThreadUnread = vi.fn();
const mockSetLoadingThreads = vi.fn();
const mockChatState = {
  currentThreadId: 'default',
  threads: [] as unknown[],
  setThreads: mockSetThreads,
  initThreadUnread: mockInitThreadUnread,
  setLoadingThreads: mockSetLoadingThreads,
};

vi.mock('@/utils/api-client', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
}));

vi.mock('@/utils/offline-store', () => ({
  loadSidebarSnapshot: () => Promise.resolve(null),
  saveSidebarSnapshot: () => Promise.resolve(),
}));

vi.mock('@/stores/chatStore', () => ({
  useChatStore: {
    getState: () => mockChatState,
  },
}));

import { useSidebarProjectionStore } from '@/stores/sidebarProjectionStore';
import {
  __resetSidebarRefreshForTests,
  ensureAllSidebarThreadsLoaded,
  ensureSidebarThreadIdsLoaded,
  invalidateSidebarProjection,
  loadMoreSidebarThreads,
  refreshSidebarThreadSnapshot,
  searchSidebarThreads,
  setSidebarGroupThreadIds,
} from '../sidebar-thread-snapshot';

let nextGen = 0;

function makeRow(id: string, lastActiveAt: number) {
  return {
    id,
    title: `Thread ${id}`,
    participants: [],
    pinned: false,
    favorited: false,
    labels: [],
    preferredCats: [],
    projectPath: '/projects/cat-cafe',
    lastActiveAt,
    systemKind: null,
    isHubThread: false,
    unreadCount: 0,
    hasUserMention: false,
    presence: { status: 'idle' as const },
  };
}

function jsonResponse(payload: unknown, etag?: string): Response {
  const res = new Response(JSON.stringify(payload), {
    status: 200,
    headers: etag ? { etag } : undefined,
  });
  markApiGetGeneration(res, ++nextGen);
  return res;
}

describe('sidebar snapshot pagination, active thread hydration, full expansion, and server search', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetSidebarRefreshForTests();
    nextGen = 0;
    mockChatState.currentThreadId = 'default';
    mockChatState.threads = [];
    useSidebarProjectionStore.setState({
      rows: [],
      appliedGeneration: 0,
      hasCanonicalSnapshot: false,
      pendingThreadCommands: {},
      refreshing: false,
    });
  });

  it('remembers group reads, including absent members, until the canonical snapshot changes', async () => {
    const members = Array.from({ length: 281 }, (_, i) => `member-${i}`);
    mockApiFetch.mockImplementation(async (path: string) =>
      path.includes('&ids=')
        ? jsonResponse({
            threads: new URL(path, 'http://sidebar.test').searchParams
              .get('ids')
              ?.split(',')
              .filter((id) => id !== members[0])
              .map((id) => makeRow(id, 10)),
          })
        : jsonResponse({ threads: [makeRow('first-screen', 100)] }, '"second-version"'),
    );

    await expect(
      Promise.all([ensureSidebarThreadIdsLoaded(members), ensureSidebarThreadIdsLoaded(members)]),
    ).resolves.toEqual([true, true]);
    expect(useSidebarProjectionStore.getState().rows.length).toBe(280);
    await ensureSidebarThreadIdsLoaded(members);
    expect(mockApiFetch).toHaveBeenCalledTimes(2);

    await refreshSidebarThreadSnapshot();
    await ensureSidebarThreadIdsLoaded(members);
    expect(mockApiFetch).toHaveBeenCalledTimes(5);
    expect(useSidebarProjectionStore.getState().rows.length).toBe(281);
  });

  it('keeps saved group members in the canonical window without repeating the supplemental request', async () => {
    setSidebarGroupThreadIds(['missing', 'older']);
    mockApiFetch
      .mockResolvedValueOnce(jsonResponse({ threads: [makeRow('older', 10)] }, '"first"'))
      .mockResolvedValueOnce(new Response(null, { status: 304, headers: { etag: '"first"' } }));
    await expect(refreshSidebarThreadSnapshot()).resolves.toBe(true);
    await expect(ensureSidebarThreadIdsLoaded(['older', 'missing'])).resolves.toBe(true);
    await expect(refreshSidebarThreadSnapshot()).resolves.toBe(true);
    expect(mockApiFetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/threads?view=sidebar&includeThreadIds=missing,older',
      '/api/threads?view=sidebar&includeThreadIds=missing,older',
    ]);
    expect(mockApiFetch.mock.calls[1]?.[2]).toMatchObject({ ifNoneMatch: '"first"' });
  });

  it('refreshes a renamed group member beyond the query budget and returns to a window when the group shrinks', async () => {
    const target = makeRow('thread_0000000000000499', 10);
    const members = [
      ...Array.from({ length: 499 }, (_, index) => makeRow(`thread_${String(index).padStart(16, '0')}`, 10)),
      target,
    ];
    const recent = makeRow('recent', 100);
    mockApiFetch.mockImplementation(async (path: string, _init: unknown, options: { ifNoneMatch?: string }) => {
      const query = new URL(path, 'http://sidebar.test').searchParams;
      const requestedIds = query.get('ids');
      if (requestedIds) {
        const ids = new Set(requestedIds.split(','));
        return jsonResponse({ threads: members.filter((row) => ids.has(row.id)) });
      }
      const included = new Set(query.get('includeThreadIds')?.split(','));
      const selected = query.get('scope') === 'all' ? members : members.filter((row) => included.has(row.id));
      const etag = selected.includes(target) ? JSON.stringify(target.title) : '"window"';
      return options.ifNoneMatch === etag
        ? new Response(null, { status: 304, headers: { etag } })
        : jsonResponse({ threads: [recent, ...selected] }, etag);
    });
    const ids = members.map((row) => row.id);
    const title = () => useSidebarProjectionStore.getState().rows.find((row) => row.id === target.id)?.title;

    setSidebarGroupThreadIds(ids);
    await expect(refreshSidebarThreadSnapshot()).resolves.toBe(true);
    await expect(ensureSidebarThreadIdsLoaded(ids)).resolves.toBe(true);
    expect(title()).toBe(target.title);

    target.title = 'Renamed in another tab';
    await expect(invalidateSidebarProjection()).resolves.toBe(true);
    await expect(ensureSidebarThreadIdsLoaded(ids)).resolves.toBe(true);
    expect(title()).toBe(target.title);

    const generation = useSidebarProjectionStore.getState().appliedGeneration;
    await expect(invalidateSidebarProjection()).resolves.toBe(true);
    expect(useSidebarProjectionStore.getState().appliedGeneration).toBe(generation);
    expect(mockApiFetch.mock.calls.map(([path]) => path)).toEqual(
      Array.from({ length: 3 }, () => '/api/threads?view=sidebar&scope=all'),
    );

    setSidebarGroupThreadIds([target.id]);
    await expect(invalidateSidebarProjection()).resolves.toBe(true);
    expect(mockApiFetch).toHaveBeenLastCalledWith(
      `/api/threads?view=sidebar&includeThreadIds=${target.id}`,
      undefined,
      { afterCurrentGet: true },
    );
    expect(title()).toBe(target.title);
  });

  it('stores sidebarMeta, hydrates a missing active thread, appends next pages without duplicates, and preserves scope=all on invalidation', async () => {
    mockChatState.currentThreadId = 'thread-deep-open';
    const initialMeta = {
      totalCount: 5,
      returnedCount: 2,
      hasMore: true,
      nextOffset: 2,
      tabCounts: { pinned: 0, recent: 5, project: 5, system: 0, favorites: 0 },
      uncategorizedCount: 5,
      projectPaths: ['/projects/cat-cafe', '/projects/archived'],
    };

    mockApiFetch
      .mockResolvedValueOnce(
        jsonResponse({ threads: [makeRow('t1', 500), makeRow('t2', 400)], sidebarMeta: initialMeta }, '"etag-1"'),
      )
      // Active thread hydration because thread-deep-open wasn't in initial batch
      .mockResolvedValueOnce(jsonResponse({ threads: [makeRow('thread-deep-open', 100)] }))
      // Next page via loadMoreSidebarThreads
      .mockResolvedValueOnce(
        jsonResponse({
          threads: [makeRow('t3', 300), makeRow('t4', 200)],
          sidebarMeta: { ...initialMeta, returnedCount: 2, hasMore: false, nextOffset: 4 },
        }),
      )
      // Explicit scope=all expansion
      .mockResolvedValueOnce(
        jsonResponse(
          {
            threads: [
              makeRow('t1', 500),
              makeRow('t2', 400),
              makeRow('t3', 300),
              makeRow('t4', 200),
              makeRow('thread-deep-open', 100),
            ],
            sidebarMeta: { ...initialMeta, returnedCount: 5, hasMore: false, nextOffset: 5 },
          },
          '"etag-all"',
        ),
      )
      // Subsequent invalidation keeps scope=all
      .mockResolvedValueOnce(new Response(null, { status: 304, headers: { etag: '"etag-all"' } }));

    await expect(refreshSidebarThreadSnapshot()).resolves.toBe(true);
    // Allow automatic active-thread hydration microtask to settle
    await Promise.resolve();
    await Promise.resolve();

    expect(mockApiFetch).toHaveBeenNthCalledWith(1, '/api/threads?view=sidebar', undefined, {
      afterCurrentGet: false,
    });
    expect(mockApiFetch).toHaveBeenNthCalledWith(2, '/api/threads?view=sidebar&ids=thread-deep-open', undefined, {
      afterCurrentGet: false,
    });
    expect(useSidebarProjectionStore.getState().rows.map((r) => r.id)).toEqual(['t1', 't2', 'thread-deep-open']);
    expect(useSidebarProjectionStore.getState().sidebarMeta?.hasMore).toBe(true);

    await expect(loadMoreSidebarThreads()).resolves.toBe(true);
    expect(mockApiFetch).toHaveBeenNthCalledWith(3, '/api/threads?view=sidebar&offset=2&limit=100', undefined, {
      afterCurrentGet: false,
    });
    expect(useSidebarProjectionStore.getState().rows.map((r) => r.id)).toEqual([
      't1',
      't2',
      'thread-deep-open',
      't3',
      't4',
    ]);
    expect(useSidebarProjectionStore.getState().sidebarMeta?.hasMore).toBe(false);

    // Trigger full scope expansion explicitly (e.g. project tab / organizer)
    await expect(ensureAllSidebarThreadsLoaded({ force: true })).resolves.toBe(true);
    expect(mockApiFetch).toHaveBeenNthCalledWith(4, '/api/threads?view=sidebar&scope=all', undefined, {
      afterCurrentGet: false,
    });

    await expect(invalidateSidebarProjection()).resolves.toBe(true);
    expect(mockApiFetch).toHaveBeenNthCalledWith(5, '/api/threads?view=sidebar&scope=all', undefined, {
      afterCurrentGet: true,
      ifNoneMatch: '"etag-all"',
    });
  });

  it('queries server-side sidebar search via /api/threads?view=sidebar&q=...', async () => {
    mockApiFetch.mockResolvedValueOnce(jsonResponse({ threads: [makeRow('old-match', 50)] }));

    const rows = await searchSidebarThreads('F311');
    expect(mockApiFetch).toHaveBeenCalledWith('/api/threads?view=sidebar&q=F311', { signal: undefined });
    expect(rows.map((r) => r.id)).toEqual(['old-match']);
  });

  it('preserves already-loaded scroll pages across subsequent invalidation refreshes and promotes >500 to scope=all', async () => {
    const metaFor = (overrides: Record<string, unknown>) => ({
      totalCount: 6,
      returnedCount: 2,
      hasMore: true,
      nextOffset: 2,
      tabCounts: { pinned: 0, recent: 6, project: 6, system: 0, favorites: 0 },
      uncategorizedCount: 6,
      projectPaths: ['/projects/cat-cafe'],
      ...overrides,
    });

    let changed = false;
    mockApiFetch.mockImplementation(async (url: string) => {
      const q = new URL(url, 'http://x').searchParams;
      const limit = Number(q.get('limit') ?? 0);
      if (q.get('offset') === '2') {
        changed = true;
        return jsonResponse({
          threads: [makeRow('t3', 400), makeRow('t4', 300)],
          sidebarMeta: metaFor({ nextOffset: 4 }),
        });
      }
      if (q.get('offset') === '4') {
        return jsonResponse({
          threads: [makeRow('t5', 200)],
          sidebarMeta: metaFor({ returnedCount: 1, hasMore: false, nextOffset: 520 }),
        });
      }
      if (q.get('scope') === 'all') {
        return jsonResponse(
          {
            threads: [
              makeRow('t2', 700),
              makeRow('t1', 600),
              makeRow('t3', 400),
              makeRow('t4', 300),
              makeRow('t5', 200),
            ],
            sidebarMeta: metaFor({ returnedCount: 5, hasMore: false, nextOffset: 520 }),
          },
          '"e-all"',
        );
      }
      if (!q.has('offset') && limit >= 4) {
        return jsonResponse(
          {
            threads: [makeRow('t2', 700), makeRow('t1', 600), makeRow('t3', 400), makeRow('t4', 300)],
            sidebarMeta: metaFor({ returnedCount: 4, hasMore: true, nextOffset: 4 }),
          },
          '"e-wide"',
        );
      }
      return changed
        ? jsonResponse({ threads: [makeRow('t2', 700), makeRow('t1', 600)], sidebarMeta: metaFor({}) }, '"e2"')
        : jsonResponse({ threads: [makeRow('t1', 600), makeRow('t2', 500)], sidebarMeta: metaFor({}) }, '"e1"');
    });

    await refreshSidebarThreadSnapshot();
    await loadMoreSidebarThreads();
    expect(useSidebarProjectionStore.getState().rows.map((r) => r.id)).toEqual(['t1', 't2', 't3', 't4']);

    // Refresh after load-more keeps expanded window instead of collapsing back to first page
    await invalidateSidebarProjection();
    expect(useSidebarProjectionStore.getState().rows.map((r) => r.id)).toEqual(['t2', 't1', 't3', 't4']);
    expect(useSidebarProjectionStore.getState().sidebarMeta?.nextOffset).toBe(4);
    expect(mockApiFetch).toHaveBeenLastCalledWith('/api/threads?view=sidebar&limit=4', undefined, {
      afterCurrentGet: true,
    });

    // Loading past MAX_SIDEBAR_PAGE_LIMIT (500) promotes subsequent refreshes to scope=all
    await loadMoreSidebarThreads();
    await invalidateSidebarProjection();
    expect(mockApiFetch).toHaveBeenLastCalledWith('/api/threads?view=sidebar&scope=all', undefined, {
      afterCurrentGet: true,
    });
  });
});
