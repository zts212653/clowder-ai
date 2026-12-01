import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiFetch } from '@/utils/api-client';
import { useRecentWorks } from '../useRecentWorks';
import { fixtureData } from './chat-fixture';
import { act, cleanup, renderHook, waitFor } from './hook-host';
import { useOwnerProjection } from './owner-console';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));
beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);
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
it('uses the existing list error/retry state for both an error envelope and an incomplete owner read', async () => {
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ error: 'owner refused' }));
  const hook = renderHook(() => useOwnerProjection('recentWorks', useRecentWorks(fixtureData(), true)));
  await waitFor(() => expect(hook.result.current.project().recentWorks.rw.load).toBe('error'));
  expect(hook.result.current.project().recentWorks.rw.works.items).toEqual([]);
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ artifacts: [], workLineage: 'unavailable', complete: false }));
  await act(() => hook.result.current.action('cafeRwRetry'));
  await waitFor(() => expect(hook.result.current.project().recentWorks.rw.load).toBe('error'));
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
it('reads the active topic works page and appends the next page', async () => {
  const work = (name: string) => ({
    type: 'image',
    name,
    ref: 'content:topic',
    catId: 'codex',
    createdAt: 1,
    threadId: 'member',
    sourceMessageId: 'member-message',
    threadTitle: 'Member',
  });
  vi.mocked(apiFetch).mockResolvedValueOnce(
    Response.json({ artifacts: [work('topic.png')], nextCursor: 'page-2', complete: false }),
  );
  const hook = renderHook(() => useRecentWorks(fixtureData(), true, { workTopicId: 'wtopic_1' }));
  await waitFor(() =>
    expect(vi.mocked(apiFetch)).toHaveBeenCalledWith(
      '/api/artifacts?view=works&read=pages&workTopicId=wtopic_1',
      expect.objectContaining({ signal: expect.anything() }),
      undefined,
    ),
  );
  await waitFor(() => expect(hook.result.current.owners[0]?.name).toBe('topic.png'));

  vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ artifacts: [work('next.png')], complete: true }));
  await act(() => hook.result.current.action('cafeRwMore'));
  await waitFor(() => expect(hook.result.current.owners.map((owner) => owner.name)).toEqual(['topic.png', 'next.png']));
  expect(vi.mocked(apiFetch)).toHaveBeenLastCalledWith(
    '/api/artifacts?view=works&read=pages&workTopicId=wtopic_1&cursor=page-2',
    undefined,
    undefined,
  );
});
it('shows a saved delivery card even when the works lane returns no artifacts', async () => {
  // The Host returns saved deliveries through `cards`; artifacts can be empty.
  vi.mocked(apiFetch).mockResolvedValue(
    Response.json({
      artifacts: [],
      cards: [
        {
          kind: 'topic-delivery',
          delivery: {
            deliveryId: 'wtdel_1',
            title: 'report.pdf',
            sourceThreadId: 'member',
            sourceMessageId: 'member-message',
            target: { kind: 'topic-file', relativePath: 'files/report.pdf' },
          },
        },
      ],
      complete: false,
    }),
  );
  const hook = renderHook(() => useRecentWorks(fixtureData(), true, { workTopicId: 'wtopic_1' }));
  await waitFor(() => expect(hook.result.current.data.cards[0]?.name).toBe('report.pdf'));
  expect(hook.result.current.data.load).toBe('');
  expect(hook.result.current.data.cards[0]?.kind).toBe('delivery');
  expect(hook.result.current.data.cards[0]?.sourceMessageId).toBe('member-message');
  expect(hook.result.current.data.cards[0]?.deliveryPath).toBe('files/report.pdf');
});
it('refreshes the first page when the next-page cursor is rejected', async () => {
  let page = 0;
  vi.mocked(apiFetch).mockImplementation(async (url: string) => {
    if (String(url).includes('cursor=')) {
      return Response.json({ error: 'Works ledger changed', code: 'CURSOR_SCOPE_CHANGED' }, { status: 409 });
    }
    page += 1;
    const name = page === 1 ? 'first.png' : 'refreshed.png';
    return Response.json({
      artifacts: [],
      cards: [{ kind: 'thread-work', artifact: { name, ref: `content:${name}` } }],
      nextCursor: page === 1 ? 'page-2' : undefined,
      complete: page !== 1,
    });
  });
  const hook = renderHook(() => useRecentWorks(fixtureData(), true, { workTopicId: 'wtopic_1' }));
  await waitFor(() => expect(hook.result.current.data.cards[0]?.name).toBe('first.png'));
  const more = await act(() => hook.result.current.action('cafeRwMore'));
  expect(more).toBe(false);
  expect(hook.result.current.data.notice).toContain('刷新第一页');
  // The dead cursor is dropped and the first page is re-read.
  await waitFor(() => expect(hook.result.current.data.cards[0]?.name).toBe('refreshed.png'));
  expect(hook.result.current.data.cursor).toBeUndefined();
  // The reason for the reset stays visible until the next user action.
  expect(hook.result.current.data.notice).toContain('刷新第一页');
  await act(() => hook.result.current.action('cafeRwRetry'));
  expect(hook.result.current.data.notice).toBe('');
});

it('keeps the originating directories and messages for two same-name topic works', async () => {
  const directories = ['G:/isolated/host', 'G:/isolated/plugins'];
  vi.mocked(apiFetch).mockResolvedValueOnce(
    Response.json({
      artifacts: [],
      cards: directories.map((sourceProjectPath, index) => ({
        kind: 'thread-work',
        artifact: {
          threadId: `thread-${index}`,
          threadTitle: 'Same title',
          name: 'report.html',
          url: `/uploads/report-${index}.html`,
          sourceProjectPath,
          sourceMessageId: `message-${index}`,
        },
      })),
    }),
  );
  const hook = renderHook(() => useRecentWorks(fixtureData(), true, { workTopicId: 'wtopic_1' }));
  await waitFor(() => expect(hook.result.current.data.cards).toHaveLength(2));
  const cards = hook.result.current.data.cards;
  expect(cards.map((card) => card.sourceProjectPath)).toEqual(directories);
  expect(cards.map((card) => card.sourceMessageId)).toEqual(['message-0', 'message-1']);
  expect(cards[0]?.id).not.toBe(cards[1]?.id);
});
