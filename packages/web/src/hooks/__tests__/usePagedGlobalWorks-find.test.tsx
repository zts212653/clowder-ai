import { type GlobalArtifactDTO, resolveWorksPanelPolicy } from '@cat-cafe/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fetch = vi.hoisted(() => vi.fn());
vi.mock('@/utils/api-client', () => ({ apiFetch: fetch }));

import { useGlobalArtifacts } from '../useGlobalArtifacts';

const artifact = (name: string, shelf: 'work' | 'material' = 'work'): GlobalArtifactDTO => ({
  type: 'image',
  shelf,
  name,
  catId: 'codex61-sol',
  threadId: 'T',
  threadTitle: 'Thread',
  createdAt: 1,
  sourceMessageId: `msg-${name}`,
  url: `/uploads/${name}.png`,
  publicationItem: { kind: 'content-block', index: 0 },
});
const page = (artifacts: GlobalArtifactDTO[], nextCursor?: string) =>
  Response.json({
    view: 'works',
    artifacts,
    complete: !nextCursor,
    workLineage: 'resolved',
    ...(nextCursor ? { nextCursor } : {}),
  });
let host: HTMLDivElement;
let root: Root;
let result: ReturnType<typeof useGlobalArtifacts>;
const Probe = ({
  enabled = true,
  paused = false,
  shelf,
}: {
  enabled?: boolean | number;
  paused?: boolean;
  shelf?: 'work' | 'material';
}) => {
  result = useGlobalArtifacts(enabled, { view: 'works', shelf }, undefined, { paused });
  return null;
};
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fetch.mockReset();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('submitted term triggers a bounded batch, pauses with explicit progress, and never touches loaded pages again', async () => {
  fetch
    .mockResolvedValueOnce(page([artifact('a')], 'c2'))
    .mockResolvedValueOnce(page([artifact('b')], 'c3'))
    .mockResolvedValueOnce(page([artifact('c')], 'c4'))
    .mockResolvedValueOnce(page([artifact('d')], 'c5'))
    .mockResolvedValueOnce(page([artifact('e')], 'c6'));
  await act(async () => root.render(<Probe />));
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => result.findWorks?.('target'));
  // First find batch read the remaining four of the 4-page continuation budget.
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(result.find).toEqual({ term: 'target', pages: 4, hit: false, done: false, running: false });
  expect(result.artifacts.map((item) => item.name)).toEqual(['a', 'b', 'c', 'd', 'e']);
  // Paused state is stable: calling findWorks with the same term resumes instead of restarting.
  fetch.mockImplementationOnce(() => new Promise<Response>(() => {}));
  await act(async () => result.findWorks?.('target'));
  expect(result.find?.running).toBe(true);
  expect(fetch.mock.calls[5][0]).toContain('cursor=c6');
});

it('continues the same term to a hit, which merges the card with its sourceMessageId intact', async () => {
  fetch
    .mockResolvedValueOnce(page([artifact('a')], 'c2'))
    .mockResolvedValueOnce(page([artifact('b')], 'c3'))
    .mockResolvedValueOnce(page([artifact('component-inventory.html')], 'c4'));
  await act(async () => root.render(<Probe />));
  await act(async () => result.findWorks?.('component'));
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(result.find).toEqual({ term: 'component', pages: 2, hit: true, done: false, running: false });
  const found = result.artifacts.find((item) => item.name === 'component-inventory.html');
  expect(found?.sourceMessageId).toBe('msg-component-inventory.html');
  // Hit is terminal for the find: continuing does nothing.
  await act(async () => result.findContinue?.());
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('reports miss only after the catalogue was read to its end', async () => {
  fetch.mockResolvedValueOnce(page([artifact('a')], 'c2')).mockResolvedValueOnce(page([artifact('b')]));
  await act(async () => root.render(<Probe />));
  await act(async () => result.findWorks?.('ghost'));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(result.find).toEqual({ term: 'ghost', pages: 1, hit: false, done: true, running: false });
  await act(async () => result.findContinue?.());
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('discards the old scan when the term changes and restarts from the continuation', async () => {
  // The first term hits on the second page so its scan settles inside the mocked budget.
  fetch.mockResolvedValueOnce(page([artifact('a')], 'c2')).mockResolvedValueOnce(page([artifact('first-hit')], 'c3'));
  await act(async () => root.render(<Probe />));
  await act(async () => result.findWorks?.('first'));
  expect(result.find?.term).toBe('first');
  expect(result.find?.hit).toBe(true);
  fetch.mockResolvedValueOnce(page([artifact('second-hit')], 'c4'));
  await act(async () => result.findWorks?.('second'));
  expect(result.find?.term).toBe('second');
  await act(async () => Promise.resolve());
  expect(result.find).toEqual({ term: 'second', pages: 1, hit: true, done: false, running: false });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(result.artifacts.map((item) => item.name)).toEqual(['a', 'first-hit', 'second-hit']);
});

it('a find submitted while a manual read holds the slot defers, then resumes in its own bounded batch', async () => {
  let resolveMore: (response: Response) => void = () => {};
  fetch.mockResolvedValueOnce(page([artifact('a')], 'c2'));
  await act(async () => root.render(<Probe />));
  fetch.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolveMore = done;
      }),
  );
  await act(async () => result.loadMore?.());
  // The slot is held; submitting a term must not start a parallel request.
  await act(async () => result.findWorks?.('needle'));
  expect(result.find?.running).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(2);
  fetch.mockResolvedValueOnce(page([artifact('needle-x')]));
  await act(async () => resolveMore(page([artifact('b')], 'c3')));
  // Holder page counted toward the find, then the deferred batch ran to the hit.
  await act(async () => Promise.resolve());
  expect(result.find).toEqual({ term: 'needle', pages: 2, hit: true, done: true, running: false });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(result.artifacts.map((item) => item.name)).toEqual(['a', 'b', 'needle-x']);
});

it('a find deferred behind the initial read continues from its cursor instead of restarting page one', async () => {
  let resolveFirst: (response: Response) => void = () => {};
  fetch.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolveFirst = done;
      }),
  );
  await act(async () => root.render(<Probe />));
  await act(async () => result.findWorks?.('needle'));
  expect(result.find?.running).toBe(true);
  // First batch ends with a continuation; the deferred find must resume AT that cursor.
  fetch.mockResolvedValueOnce(page([artifact('b')]));
  await act(async () => resolveFirst(page([artifact('a')], 'c2')));
  await act(async () => Promise.resolve());
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1][0]).toContain('cursor=c2');
  expect(result.find).toEqual({ term: 'needle', pages: 2, hit: false, done: true, running: false });
});

it('a failed first batch leaves the deferred find paused instead of silently rescanning', async () => {
  let rejectFirst: (error: unknown) => void = () => {};
  fetch.mockImplementationOnce(
    () =>
      new Promise((_, fail) => {
        rejectFirst = fail;
      }),
  );
  await act(async () => root.render(<Probe />));
  await act(async () => result.findWorks?.('needle'));
  // No continuation cursor and a failure: the find pauses explicitly; nothing rescans on its own.
  await act(async () => rejectFirst(new TypeError('fetch failed')));
  await act(async () => Promise.resolve());
  expect(result.find?.running).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(1);
  // The pause is continuable: an explicit continue restarts the bounded scan.
  fetch.mockImplementationOnce(() => new Promise<Response>(() => {}));
  await act(async () => result.findContinue?.());
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(result.find?.running).toBe(true);
});

it('an already-hit term does not shrink the ordinary loadMore batch allowance', async () => {
  fetch.mockResolvedValueOnce(page([artifact('component-inventory.html')], 'c2'));
  await act(async () => root.render(<Probe />));
  // The term matches a card already loaded: the find settles without a read.
  await act(async () => result.findWorks?.('component'));
  expect(result.find?.hit).toBe(true);
  fetch
    .mockResolvedValueOnce(page([artifact('b')], 'c3'))
    .mockResolvedValueOnce(page([artifact('c')], 'c4'))
    .mockResolvedValueOnce(page([artifact('d')], 'c5'))
    .mockResolvedValueOnce(page([artifact('e')], 'c6'));
  await act(async () => result.loadMore?.());
  expect(fetch).toHaveBeenCalledTimes(5);
  // Ordinary paging walks each continuation cursor once, not just the first.
  expect(fetch.mock.calls[1][0]).toContain('cursor=c2');
  expect(fetch.mock.calls[2][0]).toContain('cursor=c3');
  expect(fetch.mock.calls[3][0]).toContain('cursor=c4');
  expect(fetch.mock.calls[4][0]).toContain('cursor=c5');
  // Merged pages sort by threadId descending, so newer artifact ids land first.
  expect(result.artifacts.map((item) => item.name)).toEqual(['b', 'c', 'component-inventory.html', 'd', 'e']);
});
it('a refresh on a settled hit clears the find so the same term scans the fresh snapshot', async () => {
  fetch
    .mockResolvedValueOnce(page([artifact('a')], 'c2'))
    .mockResolvedValueOnce(page([artifact('component-inventory.html')], 'c3'));
  await act(async () => root.render(<Probe />));
  await act(async () => result.findWorks?.('component'));
  expect(result.find?.hit).toBe(true);
  // The refresh lands a new first page without the target; the terminal find must not survive it.
  fetch.mockResolvedValueOnce(page([artifact('fresh-a')], 'refresh-c2'));
  await act(async () => result.restart?.());
  expect(result.find).toBeNull();
  // The same term is searchable again on the new snapshot.
  fetch.mockResolvedValueOnce(page([artifact('fresh-b')]));
  await act(async () => result.findWorks?.('component'));
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(result.find).toEqual({ term: 'component', pages: 1, hit: false, done: true, running: false });
});

it('a refresh after an exhausted miss lets the same term scan the fresh snapshot', async () => {
  fetch.mockResolvedValueOnce(page([artifact('a')]));
  await act(async () => root.render(<Probe />));
  await act(async () => result.findWorks?.('ghost'));
  expect(result.find?.done).toBe(true);
  fetch.mockResolvedValueOnce(page([artifact('fresh-a')], 'refresh-c2'));
  await act(async () => result.restart?.());
  expect(result.find).toBeNull();
  fetch.mockResolvedValueOnce(page([artifact('ghost')]));
  await act(async () => result.findWorks?.('ghost'));
  expect(result.find).toEqual({ term: 'ghost', pages: 1, hit: true, done: true, running: false });
});

it('pausing with a request in flight settles the running find to a resumable partial', async () => {
  fetch.mockResolvedValueOnce(page([artifact('a')], 'c2'));
  await act(async () => root.render(<Probe paused />));
  fetch.mockImplementationOnce(() => new Promise<Response>(() => {}));
  await act(async () => root.render(<Probe />));
  await act(async () => result.findWorks?.('needle'));
  expect(result.find?.running).toBe(true);
  // Pause aborts the in-flight batch; its finally cannot settle the find for it.
  await act(async () => root.render(<Probe paused />));
  expect(result.find).toEqual({ term: 'needle', pages: 0, hit: false, done: false, running: false });
  // Resuming leaves the pause continuable through the normal entry.
  fetch.mockImplementationOnce(() => new Promise<Response>(() => {}));
  await act(async () => root.render(<Probe />));
  await act(async () => result.findContinue?.());
  expect(result.find?.running).toBe(true);
});
it('cancels the in-flight find without committing its late page and can restart from the last cursor', async () => {
  let release: (response: Response) => void = () => {};
  fetch
    .mockResolvedValueOnce(page([artifact('loaded')], 'c2'))
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    )
    .mockResolvedValueOnce(page([artifact('component-inventory.html')]));
  await act(async () => root.render(<Probe />));
  await act(async () => result.findWorks?.('component-inventory.html'));
  const signal = fetch.mock.calls[1]?.[1].signal;
  expect(result.find?.running).toBe(true);

  await act(async () => result.findWorks?.(''));
  expect(signal?.aborted).toBe(true);
  expect(result.find).toBeNull();
  expect(result.loadingMore).toBe(false);
  await act(async () => release(page([artifact('late')], 'c3')));
  expect(result.artifacts.map((item) => item.name)).toEqual(['loaded']);

  await act(async () => result.findWorks?.('component-inventory.html'));
  expect(fetch.mock.calls[2]?.[0]).toContain('cursor=c2');
  expect(result.find?.hit).toBe(true);
});

it('clears a deferred find without interrupting the ordinary catalogue read', async () => {
  let release: (response: Response) => void = () => {};
  fetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  await act(async () => root.render(<Probe />));
  await act(async () => result.findWorks?.('component-inventory.html'));
  await act(async () => result.findWorks?.(''));
  expect(fetch.mock.calls[0]?.[1].signal.aborted).toBe(false);
  await act(async () => release(page([artifact('loaded')], 'c2')));
  expect(result.find).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(result.artifacts.map((item) => item.name)).toEqual(['loaded']);
});

// A restart in flight replaces the snapshot a term would be judged against, even when the old one was complete.
it('a find submitted while a restart is reading waits for it instead of judging the old complete snapshot', async () => {
  let releaseRestart: (response: Response) => void = () => {};
  fetch.mockResolvedValueOnce(page([artifact('a')]));
  await act(async () => root.render(<Probe />));
  fetch.mockImplementationOnce(
    () =>
      new Promise<Response>((done) => {
        releaseRestart = done;
      }),
  );
  await act(async () => result.restart?.());
  await act(async () => result.findWorks?.('needle'));
  expect(result.find).toEqual({ term: 'needle', pages: 0, hit: false, done: false, running: true });
  fetch.mockResolvedValueOnce(page([artifact('needle-late')]));
  await act(async () => releaseRestart(page([artifact('fresh-a')], 'c2')));
  await act(async () => Promise.resolve());
  // The term was checked against the refreshed first page, then continued at the refreshed cursor.
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(fetch.mock.calls[2][0]).toContain('cursor=c2');
  expect(result.find).toEqual({ term: 'needle', pages: 2, hit: true, done: true, running: false });
  expect(result.artifacts.some((item) => item.name === 'needle-late')).toBe(true);
});

it('reports a miss for a term submitted during a restart only after the refreshed snapshot was read', async () => {
  let releaseRestart: (response: Response) => void = () => {};
  fetch.mockResolvedValueOnce(page([artifact('a')]));
  await act(async () => root.render(<Probe />));
  fetch.mockImplementationOnce(
    () =>
      new Promise<Response>((done) => {
        releaseRestart = done;
      }),
  );
  await act(async () => result.restart?.());
  await act(async () => result.findWorks?.('ghost'));
  expect(result.find?.done).toBe(false);
  await act(async () => releaseRestart(page([artifact('fresh-a')])));
  await act(async () => Promise.resolve());
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(result.find).toEqual({ term: 'ghost', pages: 1, hit: false, done: true, running: false });
});

it('continuing a paused find while a restart is reading waits for the refreshed snapshot', async () => {
  let releaseRestart: (response: Response) => void = () => {};
  fetch.mockResolvedValueOnce(page([artifact('a')]));
  await act(async () => root.render(<Probe />));
  // The find was submitted while global works was paused, on a snapshot that is already complete.
  await act(async () => root.render(<Probe paused />));
  await act(async () => result.findWorks?.('needle'));
  expect(result.find).toEqual({ term: 'needle', pages: 0, hit: false, done: false, running: false });
  await act(async () => root.render(<Probe />));
  fetch.mockImplementationOnce(
    () =>
      new Promise<Response>((done) => {
        releaseRestart = done;
      }),
  );
  await act(async () => result.restart?.());
  await act(async () => result.findContinue?.());
  expect(result.find).toEqual({ term: 'needle', pages: 0, hit: false, done: false, running: true });
  await act(async () => releaseRestart(page([artifact('needle-fresh')])));
  await act(async () => Promise.resolve());
  expect(result.find).toEqual({ term: 'needle', pages: 1, hit: true, done: true, running: false });
});

// A settled result belongs to the snapshot it was read from; a restart in flight is about to replace that snapshot.
it('submitting a settled miss again while a restart is reading scans the refreshed snapshot', async () => {
  let releaseRestart: (response: Response) => void = () => {};
  fetch.mockResolvedValueOnce(page([artifact('a')]));
  await act(async () => root.render(<Probe />));
  await act(async () => result.findWorks?.('ghost'));
  expect(result.find).toEqual({ term: 'ghost', pages: 0, hit: false, done: true, running: false });
  fetch.mockImplementationOnce(
    () =>
      new Promise<Response>((done) => {
        releaseRestart = done;
      }),
  );
  await act(async () => result.restart?.());
  await act(async () => result.findWorks?.('ghost'));
  expect(result.find).toEqual({ term: 'ghost', pages: 0, hit: false, done: false, running: true });
  fetch.mockResolvedValueOnce(page([artifact('ghost-late')]));
  await act(async () => releaseRestart(page([artifact('fresh-a')], 'c2')));
  await act(async () => Promise.resolve());
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(fetch.mock.calls[2][0]).toContain('cursor=c2');
  expect(result.find).toEqual({ term: 'ghost', pages: 2, hit: true, done: true, running: false });
});

it('submitting a settled hit again while a restart is reading judges the refreshed snapshot, not the old card', async () => {
  let releaseRestart: (response: Response) => void = () => {};
  fetch.mockResolvedValueOnce(page([artifact('report-old')]));
  await act(async () => root.render(<Probe />));
  await act(async () => result.findWorks?.('report'));
  expect(result.find?.hit).toBe(true);
  fetch.mockImplementationOnce(
    () =>
      new Promise<Response>((done) => {
        releaseRestart = done;
      }),
  );
  await act(async () => result.restart?.());
  await act(async () => result.findWorks?.('report'));
  expect(result.find).toEqual({ term: 'report', pages: 0, hit: false, done: false, running: true });
  await act(async () => releaseRestart(page([artifact('other')])));
  await act(async () => Promise.resolve());
  // The refreshed catalogue no longer has it: the miss is reported after reading it, not the stale card kept.
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(result.find).toEqual({ term: 'report', pages: 1, hit: false, done: true, running: false });
});

// Home keeps works and materials on separate shelves; a name only ends a search where the reader is looking.
it('a match on the other shelf does not settle the search among works', async () => {
  fetch
    .mockResolvedValueOnce(page([artifact('a')], 'c2'))
    .mockResolvedValueOnce(page([artifact('target-screenshot', 'material')], 'c3'))
    .mockResolvedValueOnce(page([artifact('target-report')]));
  await act(async () => root.render(<Probe />));
  await act(async () => result.findWorks?.('target'));
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(result.find).toEqual({ term: 'target', pages: 2, hit: true, done: true, running: false });
  expect(result.artifacts.some((item) => item.name === 'target-report' && item.shelf === 'work')).toBe(true);
});

it('on the material shelf only material names end the search', async () => {
  fetch
    .mockResolvedValueOnce(page([artifact('target-report')], 'c2'))
    .mockResolvedValueOnce(page([artifact('other-screenshot', 'material')], 'c3'))
    .mockResolvedValueOnce(page([artifact('target-card', 'material')]));
  await act(async () => root.render(<Probe shelf="material" />));
  // The first page held no material, so the opening read went on to the second.
  expect(fetch).toHaveBeenCalledTimes(2);
  await act(async () => result.findWorks?.('target'));
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(result.find).toEqual({ term: 'target', pages: 1, hit: true, done: true, running: false });
});

it('finds a human attachment on the public Works shelf while home continues to a cat delivery', async () => {
  const publicPolicy = resolveWorksPanelPolicy() === 'include-human-attachments';
  fetch
    .mockResolvedValueOnce(page([artifact('a')], 'c2'))
    .mockResolvedValueOnce(
      page([{ ...artifact('target-human', 'material'), catId: null, sourceMessageId: 'human-original' }], 'c3'),
    )
    .mockResolvedValueOnce(page([artifact('target-cat')]));
  await act(async () => root.render(<Probe />));
  await act(async () => result.findWorks?.('target'));
  expect(fetch).toHaveBeenCalledTimes(publicPolicy ? 2 : 3);
  expect(result.find?.hit).toBe(true);
  expect(result.find?.pages).toBe(publicPolicy ? 1 : 2);
  expect(result.artifacts.find((item) => item.name === 'target-human')?.sourceMessageId).toBe('human-original');
});
