import { beforeEach, describe, expect, it, vi } from 'vitest';
import { markApiGetGeneration } from '@/utils/api-get-generation';

const mockApiFetch = vi.fn();
const mockSetThreads = vi.fn();
const mockUpdateThreadTitle = vi.fn();
const mockInitThreadUnread = vi.fn();
const mockSetLoadingThreads = vi.fn();

vi.mock('@/utils/api-client', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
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
  beforeEach(() => {
    vi.clearAllMocks();
    __resetSidebarRefreshForTests();
    nextMockGetGeneration = 0;
    useSidebarProjectionStore.setState({
      rows: [],
      appliedGeneration: 0,
      hasCanonicalSnapshot: false,
      hasOlderThreads: false,
      pendingThreadCommands: {},
      refreshing: false,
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
    expect(mockApiFetch).toHaveBeenCalledWith('/api/threads?view=sidebar&scope=startup', undefined, {
      afterCurrentGet: false,
    });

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
    mockApiFetch
      .mockResolvedValueOnce(snapshotResponse([recent], true))
      .mockResolvedValueOnce(snapshotResponse([recent, older]));

    await expect(refreshSidebarThreadSnapshot()).resolves.toBe(true);
    expect(useSidebarProjectionStore.getState().hasOlderThreads).toBe(true);
    expect(mockSetThreads).toHaveBeenCalledWith([recent], { persist: false });
    await expect(readEarlierSidebarThreads()).resolves.toBe(true);

    expect(mockApiFetch.mock.calls.map(([path]) => path)).toEqual([
      '/api/threads?view=sidebar&scope=startup',
      '/api/threads?view=sidebar',
    ]);
    expect(useSidebarProjectionStore.getState().hasOlderThreads).toBe(false);
    expect(mockSetThreads).toHaveBeenLastCalledWith([recent, older], undefined);
  });

  it('routes causal invalidation to a bounded trailing GET generation', async () => {
    mockApiFetch.mockResolvedValue(snapshotResponse([]));

    await expect(invalidateSidebarProjection()).resolves.toBe(true);

    expect(mockApiFetch).toHaveBeenCalledWith('/api/threads?view=sidebar&scope=startup', undefined, {
      afterCurrentGet: true,
    });
  });
});
