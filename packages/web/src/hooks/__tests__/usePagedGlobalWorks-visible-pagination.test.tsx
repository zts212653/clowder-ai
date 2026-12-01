import type { GlobalArtifactDTO, WorkTypeFilter } from '@cat-cafe/shared';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fetch = vi.hoisted(() => vi.fn());
vi.mock('@/utils/api-client', () => ({ apiFetch: fetch }));

import { usePagedGlobalWorks } from '../usePagedGlobalWorks';

const artifact = (id: number): GlobalArtifactDTO => ({
  shelf: 'work',
  type: 'file',
  name: `Work ${id}`,
  catId: null,
  createdAt: id,
  threadId: 'T',
  threadTitle: 'Thread',
  sourceMessageId: `M${id}`,
  url: `/uploads/${id}.pdf`,
  publicationItem: { kind: 'content-block', index: 0 },
});
const page = (
  artifacts: GlobalArtifactDTO[] = [],
  nextCursor?: string,
  workLineage = 'resolved',
  refreshCursor?: string,
) => Response.json({ view: 'works', artifacts, complete: !nextCursor, workLineage, nextCursor, refreshCursor });
let root: ReturnType<typeof createRoot>;
let result: ReturnType<typeof usePagedGlobalWorks>;
function Probe({
  paused = false,
  owner = 'owner',
  home = false,
  type = 'all',
  admission = true,
  shelf = 'work',
}: {
  paused?: boolean;
  owner?: string;
  home?: boolean;
  type?: WorkTypeFilter;
  admission?: boolean | number;
  shelf?: 'work' | 'material';
}) {
  result = usePagedGlobalWorks(admission, owner, paused, { home, type, shelf });
  return null;
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fetch.mockReset();
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it('reads past four sparse pages by itself and stops at the first displayable batch', async () => {
  Array.from({ length: 4 }, (_, i) => fetch.mockResolvedValueOnce(page([], `p${i + 2}`)));
  fetch.mockResolvedValueOnce(page(Array.from({ length: 16 }, (_, i) => artifact(i))));
  await act(async () => root.render(<Probe />));
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(result.artifacts).toHaveLength(16);
  expect(result.complete).toBe(true);
  expect(result.hasMore).toBe(false);
});

it('KD-10 reads past work-only pages to find materials, then rejects a late response after switching shelf', async () => {
  const material = {
    ...artifact(2),
    shelf: 'material' as const,
    type: 'code' as const,
    catId: 'codex',
    name: 'Reference diff',
    url: undefined,
  };
  fetch.mockResolvedValueOnce(page([artifact(1)], 'material-page')).mockResolvedValueOnce(page([material], 'later'));
  await act(async () => root.render(<Probe shelf="material" />));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(result.artifacts).toEqual([material, artifact(1)]);
  let finish: (value: Response) => void = () => {};
  fetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () => result.loadMore());
  const signal: AbortSignal = fetch.mock.calls[2][1].signal;
  fetch.mockResolvedValueOnce(page([artifact(10)]));
  await act(async () => root.render(<Probe shelf="work" />));
  expect(signal.aborted).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(fetch.mock.calls[3][0]).not.toContain('cursor=');
  await act(async () => finish(page([{ ...material, name: 'Late material' }])));
  expect(result.artifacts).toEqual([artifact(10)]);
});

it('reopens a previously complete empty catalogue and refreshes it from page one', async () => {
  fetch.mockResolvedValueOnce(page());
  await act(async () => root.render(<Probe />));
  expect(result.artifacts).toEqual([]);
  await act(async () => root.render(<Probe paused />));
  fetch.mockResolvedValueOnce(page([artifact(42)], 'next'));
  await act(async () => root.render(<Probe />));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1][0]).not.toContain('cursor=');
  expect(result.artifacts).toEqual([artifact(42)]);
  fetch.mockResolvedValueOnce(page([artifact(43)]));
  await act(async () => result.restart());
  expect(fetch.mock.calls[2][0]).not.toContain('cursor=');
  expect(result.artifacts).toEqual([artifact(43)]);
});

it('coalesces clicks, stops after 24 new displayable works and retains the whole last page', async () => {
  let finish: (value: Response) => void = () => {};
  fetch.mockResolvedValueOnce(page([artifact(0)], 'second')).mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () => root.render(<Probe />));
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => {
    result.loadMore();
    result.loadMore();
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  await act(async () =>
    finish(
      page(
        Array.from({ length: 40 }, (_, i) => artifact(i + 1)),
        'third',
      ),
    ),
  );
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(result.artifacts).toHaveLength(41);
  expect(result.loadingMore).toBe(false);
  expect(result.hasMore).toBe(true);
});

it('keeps the committed cursor through hide, retry and a failed refresh; refresh success replaces it', async () => {
  fetch.mockResolvedValueOnce(page([artifact(0)], 'old-cursor'));
  await act(async () => root.render(<Probe />));
  expect(fetch).toHaveBeenCalledTimes(1);
  let finish: (value: Response) => void = () => {};
  fetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () => result.loadMore());
  const signal: AbortSignal = fetch.mock.calls[1][1].signal;
  await act(async () => root.render(<Probe paused />));
  expect(signal.aborted).toBe(true);
  await act(async () => {
    finish(page([artifact(99)]));
  });
  await act(async () => root.render(<Probe />));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(result.artifacts.map((item) => item.name)).toEqual(['Work 0']);
  fetch.mockResolvedValueOnce(new Response('', { status: 503 }));
  await act(async () => result.restart());
  expect(result.error).toBe(true);
  expect(result.artifacts).toHaveLength(1);
  fetch
    .mockResolvedValueOnce(page([artifact(1)], 'retry-after-this'))
    .mockResolvedValueOnce(new Response('', { status: 503 }));
  await act(async () => result.loadMore());
  expect(fetch.mock.calls[3][0]).toContain('cursor=old-cursor');
  expect(fetch.mock.calls[4][0]).toContain('cursor=retry-after-this');
  fetch.mockResolvedValueOnce(page([artifact(10)], 'fresh-cursor'));
  await act(async () => result.restart());
  expect(fetch.mock.calls[5][0]).not.toContain('cursor=');
  expect(result.artifacts.map((item) => item.name)).toEqual(['Work 10']);
  fetch.mockResolvedValueOnce(page());
  await act(async () => result.loadMore());
  expect(fetch.mock.calls[6][0]).toContain('cursor=fresh-cursor');
});

it.each([400, 409, 401, 403])('discards the snapshot and cursor on continuation status %i', async (status) => {
  fetch.mockResolvedValueOnce(page([artifact(0)], 'old'));
  await act(async () => root.render(<Probe />));
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockResolvedValueOnce(new Response('', { status }));
  await act(async () => result.loadMore());
  expect(result.artifacts).toEqual([]);
  expect(result.hasMore).toBe(false);
  fetch.mockResolvedValueOnce(page([artifact(2)]));
  await act(async () => result.refetch());
  expect(fetch.mock.calls[2][0]).not.toContain('cursor=');
});

it('retries a failed explicit refresh from page one without mixing the retained cursor', async () => {
  fetch.mockResolvedValueOnce(page([artifact(0)], 'retained-cursor'));
  await act(async () => root.render(<Probe />));
  fetch.mockResolvedValueOnce(new Response('', { status: 503 }));
  await act(async () => result.restart());
  expect(result.artifacts.map((item) => item.name)).toEqual(['Work 0']);
  fetch.mockResolvedValueOnce(page([artifact(10)], 'fresh-cursor'));
  await act(async () => result.refetch());
  expect(fetch.mock.calls[2][0]).not.toContain('cursor=');
  expect(result.artifacts.map((item) => item.name)).toEqual(['Work 10']);
});

const homeFiles = (latest: number, count: number) =>
  Array.from({ length: count }, (_, index) => ({ ...artifact(latest - index), catId: 'codex61-sol' }));
const requestedCursor = (url: string) => new URL(url, 'http://test.local').searchParams.get('cursor');

it('refreshes a video added to the oldest already displayed message and retains the historical cursor', async () => {
  const newest = homeFiles(24, 12);
  const older = homeFiles(12, 12);
  const last = older[older.length - 1];
  const attachment: GlobalArtifactDTO = {
    ...last,
    type: 'video',
    name: 'Late video on an already-read message',
    url: '/uploads/late.mp4',
    publicationItem: { kind: 'content-block', index: 1 },
  };
  fetch
    .mockResolvedValueOnce(page(newest, 'old-second'))
    .mockResolvedValueOnce(page(older, 'old-tail'))
    .mockResolvedValueOnce(page(newest, 'refreshed-second'))
    .mockResolvedValueOnce(page(older, 'refreshed-attachment'))
    .mockResolvedValueOnce(page([attachment, ...homeFiles(0, 1)]))
    .mockResolvedValueOnce(page(homeFiles(0, 1)));
  await act(async () => root.render(<Probe home />));
  await act(async () => result.loadMore());
  expect(result.artifacts).toHaveLength(24);

  await act(async () => result.scheduleRefresh());
  expect(result.artifacts.map((item) => item.name)).toContain(attachment.name);
  expect(result.artifacts).toHaveLength(25);
  expect(result.hasMore).toBe(true);
  expect(result.complete).toBe(false);

  await act(async () => result.loadMore());
  expect(fetch.mock.calls.map(([url]) => requestedCursor(url))).toEqual([
    null,
    'old-second',
    null,
    'refreshed-second',
    'refreshed-attachment',
    'old-tail',
  ]);
  expect(result.artifacts).toHaveLength(26);
  expect(result.complete).toBe(true);
});

it('resumes a failed in-place refresh and shows all twenty new works without losing loaded history', async () => {
  const initial = homeFiles(12, 12);
  const firstNew = homeFiles(32, 12);
  const secondNew = homeFiles(20, 8);
  let initialRead = true;
  let secondAttempts = 0;
  fetch.mockImplementation(async (url: string) => {
    switch (requestedCursor(url)) {
      case 'new-2':
        return secondAttempts++ === 0 ? new Response(null, { status: 503 }) : page([...secondNew, ...initial]);
      case 'old-tail':
        return page(homeFiles(0, 1));
      default:
        if (initialRead) {
          initialRead = false;
          return page(initial, 'old-tail');
        }
        return page(firstNew, 'new-2');
    }
  });
  await act(async () => root.render(<Probe home />));
  await act(async () => result.scheduleRefresh());
  expect(result.error).toBe(true);
  expect(result.artifacts).toHaveLength(24);

  await act(async () => result.refetch());
  expect(result.error).toBe(false);
  await act(async () => result.loadMore());
  expect(result.artifacts.map((item) => item.name)).toEqual(homeFiles(32, 33).map((item) => item.name));
  expect(result.complete).toBe(true);
  expect(fetch.mock.calls.map(([url]) => requestedCursor(url))).toEqual([null, null, 'new-2', 'new-2', 'old-tail']);
});

it('finds a work added to earlier plain text after the homepage had finished reading history', async () => {
  const [file] = homeFiles(100, 1);
  const [older] = homeFiles(50, 1);
  const video: GlobalArtifactDTO = { ...older, type: 'video', name: 'Video added to former plain text' };
  fetch
    .mockResolvedValueOnce(page([file], undefined, 'resolved', 'complete-position'))
    .mockResolvedValueOnce(page([file, video]));
  await act(async () => root.render(<Probe home />));
  expect(result.artifacts).toEqual([file]);
  expect(result.complete).toBe(true);
  await act(async () => result.scheduleRefresh());
  expect(result.artifacts).toEqual([file, video]);
  expect(fetch.mock.calls[1][0]).toContain('&refresh=complete-position');
  expect(result.complete).toBe(true);
});

it('refreshes former plain text in a scanned gap while retaining the original older continuation', async () => {
  const [file] = homeFiles(100, 1);
  const [older] = homeFiles(50, 1);
  const video: GlobalArtifactDTO = { ...older, type: 'video', name: 'Video in an already scanned gap' };
  const originalTail = homeFiles(19, 1);
  fetch
    .mockResolvedValueOnce(page([file], 'old-tail', 'resolved', 'partial-position'))
    .mockResolvedValueOnce(page([file], 'refresh-2'))
    .mockResolvedValueOnce(page([video]))
    .mockResolvedValueOnce(page(originalTail));
  await act(async () => root.render(<Probe home />));
  await act(async () => result.scheduleRefresh());
  expect(result.artifacts).toEqual([file, video]);
  expect(fetch.mock.calls[1][0]).toContain('&refresh=partial-position');
  expect(fetch.mock.calls[2][0]).not.toContain('refresh=');
  expect(result.complete).toBe(false);
  await act(async () => result.loadMore());
  expect(fetch.mock.calls.map(([url]) => requestedCursor(url))).toEqual([null, null, 'refresh-2', 'old-tail']);
  expect(result.artifacts).toEqual([file, video, ...originalTail]);
});

it('bounds an absent-type read and leaves a truthful continuation for the unread history', async () => {
  fetch.mockImplementation(async (url: string) => {
    const depth = Number(requestedCursor(url) ?? 0);
    return depth < 10 ? page([], String(depth + 1)) : page();
  });
  await act(async () => root.render(<Probe type="audio" />));
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(result.artifacts).toEqual([]);
  expect(result.complete).toBe(false);
  expect(result.hasMore).toBe(true);
  expect(result.loading).toBe(false);
  await act(async () => result.loadMore());
  expect(fetch).toHaveBeenCalledTimes(9);
  expect(result.hasMore).toBe(true);
  expect(result.complete).toBe(false);
  expect(fetch.mock.calls.map(([url]) => new URL(url, 'http://test.local').searchParams.get('type'))).toEqual(
    Array.from({ length: 9 }, () => 'audio'),
  );
});

it('keeps the old cards and continuation when a manual refresh fails after an empty page', async () => {
  const original = [artifact(30)];
  fetch
    .mockResolvedValueOnce(page(original, 'old-tail'))
    .mockResolvedValueOnce(page([], 'sparse-fresh'))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(page([artifact(29)]));
  await act(async () => root.render(<Probe />));
  await act(async () => result.restart());
  expect(result.error).toBe(true);
  expect(result.artifacts).toEqual(original);
  expect(result.hasMore).toBe(true);
  await act(async () => result.loadMore());
  expect(requestedCursor(fetch.mock.calls[3][0])).toBe('old-tail');
  expect(result.artifacts).toEqual([artifact(30), artifact(29)]);
});

it('starts a fresh first page on a new PDL Works view admission', async () => {
  fetch.mockResolvedValueOnce(page([artifact(1)], 'prior-cursor'));
  await act(async () => root.render(<Probe admission={1} />));
  await act(async () => root.render(<Probe admission={1} />));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(result.artifacts).toEqual([artifact(1)]);

  fetch.mockResolvedValueOnce(page([artifact(2)]));
  await act(async () => root.render(<Probe admission={2} />));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1][0]).toBe('/api/artifacts?view=works&read=pages');
  expect(result.artifacts).toEqual([artifact(2)]);
});
