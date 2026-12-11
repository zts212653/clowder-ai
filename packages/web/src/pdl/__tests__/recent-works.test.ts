import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiFetch } from '@/utils/api-client';
import { observeApiSessionOwner } from '@/utils/api-session-identity';
import { useRecentWorks } from '../useRecentWorks';
import { fixtureData } from './chat-fixture';
import { act, cleanup, renderHook, waitFor } from './hook-host';
import { useOwnerProjection } from './owner-console';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));
beforeEach(() => {
  observeApiSessionOwner('recent-works-owner');
  vi.clearAllMocks();
});
afterEach(async () => {
  await cleanup();
  observeApiSessionOwner(null);
  vi.useRealTimers();
});
it.each([0, 61_000])('keeps its scoped snapshot on remount after %d ms and revalidates', async (age) => {
  vi.useFakeTimers();
  const data = fixtureData();
  data.threadId = 'default';
  data.newProjectId = '/cached-project';
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(
      Response.json({
        artifacts: [
          {
            type: 'image',
            name: 'cached.png',
            ref: 'content:cached',
            catId: 'codex',
            createdAt: 1,
            threadId: 'source',
            sourceMessageId: 'source-message',
            threadTitle: 'Source',
          },
        ],
        workLineage: 'resolved',
        complete: true,
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        artifacts: [
          {
            type: 'image',
            name: 'fresh.png',
            ref: 'content:fresh',
            catId: 'codex',
            createdAt: 2,
            threadId: 'source',
            sourceMessageId: 'fresh-message',
            threadTitle: 'Source',
          },
        ],
        workLineage: 'resolved',
        complete: true,
      }),
    );
  const first = renderHook(() => useOwnerProjection('recentWorks', useRecentWorks(data, true), { data }));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  await waitFor(() => expect(first.result.current.project().recentWorks.rw.works.items[0]?.name).toBe('cached.png'));
  await cleanup();
  await act(async () => vi.advanceTimersByTimeAsync(age));

  const second = renderHook(() => useOwnerProjection('recentWorks', useRecentWorks(data, true), { data }));
  expect(second.result.current.project().recentWorks.rw.works.items[0]?.name).toBe('cached.png');
  await act(async () => vi.advanceTimersByTimeAsync(100));
  await waitFor(() => expect(second.result.current.project().recentWorks.rw.works.items[0]?.name).toBe('fresh.png'));
  expect(apiFetch).toHaveBeenCalledTimes(2);
});
it('loads global works in the lobby and keeps explicit project results scoped', async () => {
  const data = fixtureData();
  data.threadId = 'default';
  const projectRead = Promise.withResolvers<void>();
  vi.mocked(apiFetch).mockImplementation(async (url) => {
    if (url.endsWith('projectId=%2Ftarget')) await projectRead.promise;
    return Response.json({
      artifacts: [
        {
          type: 'image',
          name: url.includes('projectId=') ? 'project.png' : 'lobby.png',
          ref: 'content:owner',
          catId: 'codex',
          createdAt: 1,
          threadId: 'source',
          sourceMessageId: 'source-message',
          threadTitle: 'Source',
        },
      ],
      workLineage: 'resolved',
      complete: true,
    });
  });
  const hook = renderHook(() => useOwnerProjection('recentWorks', useRecentWorks(data, true), { data }));
  await waitFor(() => expect(hook.result.current.project().recentWorks.rw.works.items[0]?.name).toBe('lobby.png'));
  expect(apiFetch).toHaveBeenLastCalledWith('/api/artifacts?view=recent-works&limit=3', expect.anything(), undefined);

  data.newProjectId = '/target';
  await act(hook.rerender);
  expect(hook.result.current.project().recentWorks.rw).toEqual({ load: 'loading', works: { items: [] } });
  projectRead.resolve();
  await waitFor(() => expect(hook.result.current.project().recentWorks.rw.works.items[0]?.name).toBe('project.png'));
  expect(apiFetch).toHaveBeenLastCalledWith(
    '/api/artifacts?view=recent-works&limit=3&projectId=%2Ftarget',
    expect.anything(),
    undefined,
  );
  data.newProjectId = 'default';
  await act(() => hook.result.current.action('cafeRwRetry'));
  expect(apiFetch).toHaveBeenLastCalledWith(
    '/api/artifacts?view=recent-works&limit=3&projectId=default',
    expect.anything(),
    undefined,
  );

  data.threadId = 'pdl-test';
  await act(() => hook.result.current.action('cafeRwRetry'));
  await waitFor(() =>
    expect(apiFetch).toHaveBeenLastCalledWith(
      '/api/artifacts?view=recent-works&limit=3&projectId=%2Fproject',
      expect.anything(),
      undefined,
    ),
  );
  await waitFor(() => expect(hook.result.current.project().recentWorkOwners[0]?.threadId).toBe('source'));
});
it('keeps a failed request retryable and distinguishes partial from verified empty', async () => {
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ error: 'owner refused' }));
  const hook = renderHook(() => useOwnerProjection('recentWorks', useRecentWorks(fixtureData(), true)));
  await waitFor(() => expect(hook.result.current.project().recentWorks.rw.load).toBe('error'));
  expect(hook.result.current.project().recentWorks.rw.works.items).toEqual([]);
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ artifacts: [], workLineage: 'unavailable', complete: false }));
  await act(() => hook.result.current.action('cafeRwRetry'));
  await waitFor(() => expect(hook.result.current.project().recentWorks.rw.load).toBe('partial'));
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ artifacts: [], workLineage: 'resolved', complete: true }));
  await act(() => hook.result.current.action('cafeRwRetry'));
  await waitFor(() => expect(hook.result.current.project().recentWorks.rw.load).toBe('empty'));
});
it('shows the works a bounded read found even when it could not reach the end of history', async () => {
  const work = {
    type: 'image',
    name: 'found.png',
    ref: 'content:found',
    catId: 'codex',
    createdAt: 1,
    threadId: 'source',
    sourceMessageId: 'source-message',
    threadTitle: 'Source',
  };
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ artifacts: [work], workLineage: 'resolved', complete: false }));
  const hook = renderHook(() => useOwnerProjection('recentWorks', useRecentWorks(fixtureData(), true)));
  await waitFor(() => expect(hook.result.current.project().recentWorks.rw.works.items[0]?.name).toBe('found.png'));
  expect(hook.result.current.project().recentWorks.rw.load).toBe('');
});

it('keeps the homepage to one read even if an older server advertises a next cursor', async () => {
  vi.useFakeTimers();
  const data = fixtureData();
  data.threadId = 'default';
  vi.mocked(apiFetch).mockResolvedValue(
    Response.json({ artifacts: [], workLineage: 'resolved', complete: false, nextCursor: 'older' }),
  );
  const hook = renderHook(() => useOwnerProjection('recentWorks', useRecentWorks(data, true), { data }));
  await act(async () => vi.advanceTimersByTimeAsync(90_000));
  expect(hook.result.current.project().recentWorks.rw.load).toBe('partial');
  expect(hook.result.current.project().recentWorks.rw.retry).toBeUndefined();
  expect(apiFetch).toHaveBeenCalledTimes(1);
});

it('backs off while the server is preparing owner history and stops when it is ready', async () => {
  vi.useFakeTimers();
  vi.mocked(apiFetch).mockImplementation(async () =>
    Response.json({ artifacts: [], complete: false, historyPending: true }),
  );
  const hook = renderHook(() => useOwnerProjection('recentWorks', useRecentWorks(fixtureData(), true)));

  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(hook.result.current.project().recentWorks.rw.load).toBe('partial');
  expect(apiFetch).toHaveBeenCalledTimes(1);

  await act(async () => vi.advanceTimersByTimeAsync(3_000));
  expect(apiFetch).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(7_000));
  expect(apiFetch).toHaveBeenCalledTimes(3);
  await act(async () => vi.advanceTimersByTimeAsync(29_999));
  expect(apiFetch).toHaveBeenCalledTimes(3);

  vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ artifacts: [], complete: true }));
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(hook.result.current.project().recentWorks.rw.load).toBe('empty');
  await act(async () => vi.advanceTimersByTimeAsync(90_000));
  expect(apiFetch).toHaveBeenCalledTimes(4);
});

it('cancels the HTTP fallback when the realtime history notification reloads the works', async () => {
  vi.useFakeTimers();
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(Response.json({ artifacts: [], complete: false, historyPending: true }))
    .mockResolvedValueOnce(Response.json({ artifacts: [], complete: true }));
  const hook = renderHook(() => useOwnerProjection('recentWorks', useRecentWorks(fixtureData(), true)));

  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(hook.result.current.project().recentWorks.rw.load).toBe('partial');
  await act(() => {
    window.dispatchEvent(
      new CustomEvent('cat-cafe:entrusted-work-projection-invalidated', { detail: { reason: 'works_changed' } }),
    );
  });
  expect(hook.result.current.project().recentWorks.rw.load).toBe('empty');
  await act(async () => vi.advanceTimersByTimeAsync(20_000));
  expect(apiFetch).toHaveBeenCalledTimes(2);
});

it('keeps the first work visible and fills the remaining cards after an HTTP fallback', async () => {
  vi.useFakeTimers();
  const works = [1, 2, 3].map((id) => ({
    type: 'image',
    name: `work-${id}.png`,
    ref: `content:${id}`,
    catId: 'codex',
    createdAt: id,
    threadId: 'source',
    sourceMessageId: `message-${id}`,
    threadTitle: 'Source',
  }));
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(Response.json({ artifacts: works.slice(0, 1), complete: false, historyPending: true }))
    .mockResolvedValueOnce(Response.json({ artifacts: works, complete: true }));
  const hook = renderHook(() => useOwnerProjection('recentWorks', useRecentWorks(fixtureData(), true)));

  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(hook.result.current.project().recentWorks.rw.works.items).toMatchObject([{ name: 'work-1.png' }]);
  await act(async () => vi.advanceTimersByTimeAsync(3_000));
  expect(hook.result.current.project().recentWorks.rw.works.items).toHaveLength(3);
  await act(async () => vi.advanceTimersByTimeAsync(20_000));
  expect(apiFetch).toHaveBeenCalledTimes(2);
});

it('cancels a pending history read when the works surface is no longer needed', async () => {
  vi.useFakeTimers();
  vi.mocked(apiFetch).mockImplementation(async () =>
    Response.json({ artifacts: [], complete: false, historyPending: true }),
  );
  let needed = true;
  const hook = renderHook(() => useOwnerProjection('recentWorks', useRecentWorks(fixtureData(), needed)));

  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(hook.result.current.project().recentWorks.rw.load).toBe('partial');
  needed = false;
  await act(hook.rerender);
  await act(async () => vi.advanceTimersByTimeAsync(90_000));
  expect(apiFetch).toHaveBeenCalledTimes(1);
});
