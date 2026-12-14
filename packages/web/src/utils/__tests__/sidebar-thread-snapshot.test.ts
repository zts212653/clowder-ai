import { beforeEach, describe, expect, it, vi } from 'vitest';
import { markApiGetGeneration } from '@/utils/api-get-generation';
import { apiSessionIdentity, observeApiSessionOwner } from '@/utils/api-session-identity';

const mockApiFetch = vi.fn();
const mockEnsureApiSession = vi.fn();
const mockSetThreads = vi.fn();
const mockUpdateThreadTitle = vi.fn();
const mockInitThreadUnread = vi.fn();
const mockSetLoadingThreads = vi.fn();

vi.mock('@/utils/api-client', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
  ensureApiSession: () => mockEnsureApiSession(),
}));

vi.mock('@/utils/offline-store', () => ({
  loadSidebarSnapshot: () => Promise.resolve(null),
  saveSidebarSnapshot: () => Promise.resolve(),
}));

vi.mock('@/stores/chatStore', () => ({
  useChatStore: {
    getState: () => ({
      setThreads: mockSetThreads,
      updateThreadTitle: mockUpdateThreadTitle,
      initThreadUnread: mockInitThreadUnread,
      setLoadingThreads: mockSetLoadingThreads,
    }),
  },
}));

import { useSidebarProjectionStore } from '@/stores/sidebarProjectionStore';
import {
  __resetSidebarRefreshForTests,
  invalidateSidebarProjection,
  readEarlierSidebarThreads,
  refreshSidebarThreadSnapshot,
} from '../sidebar-thread-snapshot';

let nextMockGetGeneration = 0;

function snapshotResponse(threads: unknown[], hasOlderThreads?: boolean): Response {
  const response = new Response(JSON.stringify({ threads, hasOlderThreads }), { status: 200 });
  markApiGetGeneration(response, ++nextMockGetGeneration);
  return response;
}

describe('refreshSidebarThreadSnapshot', () => {
  it('shows owner pins before unread details finish and preserves them across a failed enrichment and local retry', async () => {
    const threads = [{ id: 'pin', pinned: true, title: 'Original pin' }];
    const directory = Response.json({ threads, detailsDeferred: true, hasOlderThreads: true, olderThreadCount: 6 });
    markApiGetGeneration(directory, ++nextMockGetGeneration);
    let finishDetails!: (response: Response) => void;
    mockApiFetch.mockResolvedValueOnce(directory).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishDetails = resolve;
        }),
    );
    const first = refreshSidebarThreadSnapshot({ directoryFirst: true });
    await vi.waitFor(() => expect(mockSetThreads).toHaveBeenCalledWith(threads, { persist: false }));
    expect(mockApiFetch.mock.calls[0][0]).toContain('details=deferred');
    expect(useSidebarProjectionStore.getState()).toMatchObject({
      hasDirectorySnapshot: true,
      hasCanonicalSnapshot: false,
      hasOlderThreads: true,
      olderThreadCount: 6,
    });
    expect(mockInitThreadUnread).not.toHaveBeenCalled();
    finishDetails(new Response(null, { status: 503 }));
    expect(await first).toBe(false);
    expect(useSidebarProjectionStore.getState()).toMatchObject({ readFailed: true, hasDirectorySnapshot: true });
    mockApiFetch.mockResolvedValueOnce(snapshotResponse([{ ...threads[0], unreadCount: 7 }]));
    expect(await refreshSidebarThreadSnapshot({ directoryFirst: true })).toBe(true);
    expect(mockApiFetch.mock.calls[2][0]).not.toContain('details=deferred');
    expect(useSidebarProjectionStore.getState()).toMatchObject({ hasCanonicalSnapshot: true, readFailed: false });
    expect(mockInitThreadUnread).toHaveBeenCalledWith('pin', 7, false);
  });
  beforeEach(() => {
    observeApiSessionOwner('sidebar-reader');
    vi.clearAllMocks();
    __resetSidebarRefreshForTests();
    nextMockGetGeneration = 0;
    useSidebarProjectionStore.setState({
      rows: [],
      appliedGeneration: 0,
      hasCanonicalSnapshot: false,
      hasDirectorySnapshot: false,
      hasOlderThreads: false,
      pendingThreadCommands: {},
      refreshing: false,
      readFailed: false,
    });
  });

  it('replaces the canonical projection through an ordinary coordinated GET', async () => {
    const canonicalThreads = [
      {
        id: 'thread-new',
        title: 'Created while disconnected',
        projectPath: 'default',
        participants: ['kimi'],
        lastActiveAt: 123,
        unreadCount: 2,
        hasUserMention: true,
        presence: { status: 'working', cats: ['kimi'] },
      },
    ];
    let resolveFetch!: (value: Response) => void;
    mockApiFetch.mockReturnValue(
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    );

    const first = refreshSidebarThreadSnapshot();
    expect(mockApiFetch).toHaveBeenCalledTimes(1);
    expect(mockApiFetch).toHaveBeenCalledWith(
      '/api/threads?view=sidebar&scope=startup',
      { signal: expect.any(AbortSignal) },
      {
        afterCurrentGet: false,
        sessionIdentity: apiSessionIdentity.getSnapshot(),
      },
    );

    resolveFetch(snapshotResponse(canonicalThreads));

    await expect(first).resolves.toBe(true);
    expect(useSidebarProjectionStore.getState().rows).toEqual([
      expect.objectContaining({
        id: 'thread-new',
        unreadCount: 2,
        hasUserMention: true,
        presence: { status: 'working', cats: ['kimi'] },
      }),
    ]);
    expect(mockSetThreads).toHaveBeenCalledWith(canonicalThreads, undefined);
    expect(mockInitThreadUnread).toHaveBeenCalledWith('thread-new', 2, true);
    expect(mockSetLoadingThreads).toHaveBeenCalledWith(false);
  });

  it('uses the single enriched response when an older API ignores the directory request', async () => {
    mockApiFetch.mockResolvedValueOnce(snapshotResponse([{ id: 'pin', unreadCount: 2 }]));
    expect(await refreshSidebarThreadSnapshot({ directoryFirst: true })).toBe(true);
    expect(mockApiFetch).toHaveBeenCalledTimes(1);
    expect(mockInitThreadUnread).toHaveBeenCalledWith('pin', 2, false);
  });

  it('discards a delayed directory after the account changes', async () => {
    let release!: () => void;
    mockApiFetch.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      const response = Response.json({ detailsDeferred: true, threads: [{ id: 'previous-owner-pin' }] });
      markApiGetGeneration(response, ++nextMockGetGeneration);
      return response;
    });
    const pending = refreshSidebarThreadSnapshot({ directoryFirst: true });
    observeApiSessionOwner('different-reader');
    release();
    expect(await pending).toBe(false);
    expect(mockSetThreads.mock.calls.every(([threads]) => threads.length === 0)).toBe(true);
    expect(useSidebarProjectionStore.getState().hasDirectorySnapshot).toBe(false);
  });

  it('keeps a pending rename on the live row without changing the canonical snapshot', async () => {
    const threads = [{ id: 'thread-a', title: 'Last server snapshot' }];
    useSidebarProjectionStore.getState().beginSidebarCommand('thread-a', 'title', 'Still pending');
    mockApiFetch.mockResolvedValue(snapshotResponse(threads));

    await expect(refreshSidebarThreadSnapshot()).resolves.toBe(true);

    expect(useSidebarProjectionStore.getState().rows[0]?.title).toBe('Last server snapshot');
    expect(mockSetThreads).toHaveBeenCalledWith(threads, undefined);
    expect(mockUpdateThreadTitle).toHaveBeenCalledWith('thread-a', 'Still pending');
  });

  it('expands older rows on demand and keeps a partial list out of the offline snapshot', async () => {
    const recent = { id: 'thread-recent' };
    const older = { id: 'thread-older' };
    const startup = Response.json({ threads: [recent], hasOlderThreads: true, olderThreadCount: 1 });
    markApiGetGeneration(startup, ++nextMockGetGeneration);
    let finishFull!: (response: Response) => void;
    mockApiFetch.mockResolvedValueOnce(startup).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finishFull = resolve;
        }),
    );

    await expect(refreshSidebarThreadSnapshot()).resolves.toBe(true);
    expect(useSidebarProjectionStore.getState()).toMatchObject({ hasOlderThreads: true, olderThreadCount: 1 });
    expect(mockSetThreads).toHaveBeenCalledWith([recent], { persist: false });
    const expanding = readEarlierSidebarThreads();
    expect(useSidebarProjectionStore.getState().loadingEarlier).toBe(true);
    finishFull(snapshotResponse([recent, older]));
    await expect(expanding).resolves.toBe(true);

    expect(mockApiFetch.mock.calls.map(([path]) => path)).toEqual([
      '/api/threads?view=sidebar&scope=startup',
      '/api/threads?view=sidebar',
    ]);
    expect(useSidebarProjectionStore.getState()).toMatchObject({
      hasOlderThreads: false,
      olderThreadCount: 0,
      loadingEarlier: false,
    });
    expect(mockSetThreads).toHaveBeenLastCalledWith([recent, older], undefined);
  });

  it('routes causal invalidation to a bounded trailing GET generation', async () => {
    mockApiFetch.mockResolvedValue(snapshotResponse([]));

    await expect(invalidateSidebarProjection()).resolves.toBe(true);

    expect(mockApiFetch).toHaveBeenCalledWith(
      '/api/threads?view=sidebar&scope=startup',
      { signal: expect.any(AbortSignal) },
      {
        afterCurrentGet: true,
        sessionIdentity: apiSessionIdentity.getSnapshot(),
      },
    );
  });

  it('waits for the browser session before reading a cold sidebar and reports a real bootstrap failure', async () => {
    observeApiSessionOwner(null);
    mockEnsureApiSession.mockRejectedValueOnce(new TypeError('offline'));
    await expect(refreshSidebarThreadSnapshot()).resolves.toBe(false);
    expect(mockApiFetch).not.toHaveBeenCalled();
    expect(useSidebarProjectionStore.getState().readFailed).toBe(true);

    mockEnsureApiSession.mockImplementationOnce(async () => observeApiSessionOwner('sidebar-reader'));
    mockApiFetch.mockResolvedValueOnce(snapshotResponse([]));
    await expect(refreshSidebarThreadSnapshot()).resolves.toBe(true);
    expect(mockApiFetch).toHaveBeenCalledTimes(1);
    expect(useSidebarProjectionStore.getState()).toMatchObject({
      readFailed: false,
      hasCanonicalSnapshot: true,
      rows: [],
    });
  });

  it('keeps a failed deep-link read retryable when the original directory hydration succeeds late', async () => {
    const location = { pathname: '/' };
    vi.stubGlobal('window', { location });
    try {
      const pin = { id: 'pin', pinned: true };
      const directory = Response.json({ threads: [pin], detailsDeferred: true, hasOlderThreads: true });
      markApiGetGeneration(directory, ++nextMockGetGeneration);
      const oldDetails = snapshotResponse([pin], true);
      const pendingDetails = Promise.withResolvers<Response>();
      mockApiFetch.mockResolvedValueOnce(directory).mockReturnValueOnce(pendingDetails.promise);
      const startup = refreshSidebarThreadSnapshot({ directoryFirst: true });
      await vi.waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(2));
      expect(mockApiFetch.mock.calls[1][0]).not.toContain('activeThreadId');

      location.pathname = '/thread/outside-directory';
      mockApiFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await expect(refreshSidebarThreadSnapshot()).resolves.toBe(false);
      expect(mockApiFetch.mock.calls[2][0]).toContain('activeThreadId=outside-directory');
      expect(useSidebarProjectionStore.getState().readFailed).toBe(true);

      pendingDetails.resolve(oldDetails);
      await expect(startup).resolves.toBe(true);
      expect(useSidebarProjectionStore.getState()).toMatchObject({
        rows: [{ id: 'pin' }],
        readFailed: true,
        refreshing: false,
      });

      mockApiFetch.mockResolvedValueOnce(snapshotResponse([pin, { id: 'outside-directory' }], true));
      await expect(refreshSidebarThreadSnapshot({ directoryFirst: true })).resolves.toBe(true);
      expect(useSidebarProjectionStore.getState().readFailed).toBe(false);
      expect(useSidebarProjectionStore.getState().rows.map((row) => row.id)).toEqual(['pin', 'outside-directory']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reports a non-array response as failed without replacing the last accepted rows', async () => {
    mockApiFetch.mockResolvedValueOnce(snapshotResponse([{ id: 'last-confirmed' }]));
    await expect(refreshSidebarThreadSnapshot()).resolves.toBe(true);
    mockApiFetch.mockResolvedValueOnce(Response.json({ error: 'missing snapshot' }));
    await expect(refreshSidebarThreadSnapshot()).resolves.toBe(false);
    expect(useSidebarProjectionStore.getState().readFailed).toBe(true);
    expect(useSidebarProjectionStore.getState().rows[0]?.id).toBe('last-confirmed');
  });

  it('keeps same-owner rows during revalidation and discards a body arriving after an account switch', async () => {
    mockApiFetch.mockResolvedValueOnce(snapshotResponse([{ id: 'alice-old' }]));
    await expect(refreshSidebarThreadSnapshot()).resolves.toBe(true);
    observeApiSessionOwner(null);
    observeApiSessionOwner('sidebar-reader');
    expect(useSidebarProjectionStore.getState().rows[0]?.id).toBe('alice-old');

    const old = snapshotResponse([{ id: 'alice-late' }]);
    let releaseBody!: (value: { threads: { id: string }[] }) => void;
    const readBody = vi.spyOn(old, 'json').mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseBody = resolve;
        }),
    );
    mockApiFetch.mockResolvedValueOnce(old);
    const stale = refreshSidebarThreadSnapshot();
    await vi.waitFor(() => expect(readBody).toHaveBeenCalledOnce());

    observeApiSessionOwner('another-account');
    expect(useSidebarProjectionStore.getState()).toMatchObject({ rows: [], hasCanonicalSnapshot: false });
    expect(mockSetThreads).toHaveBeenLastCalledWith([], { persist: false });
    mockApiFetch.mockResolvedValueOnce(snapshotResponse([{ id: 'bob' }]));
    await expect(refreshSidebarThreadSnapshot()).resolves.toBe(true);
    releaseBody({ threads: [{ id: 'alice-late' }] });
    await expect(stale).resolves.toBe(false);
    expect(useSidebarProjectionStore.getState().rows[0]?.id).toBe('bob');
    expect(useSidebarProjectionStore.getState().readFailed).toBe(false);
  });
});
