import type { GlobalArtifactDTO } from '@cat-cafe/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fetch = vi.hoisted(() => vi.fn());
vi.mock('@/utils/api-client', () => ({ apiFetch: fetch }));

import { useGlobalArtifacts } from '../useGlobalArtifacts';

const artifact = (name: string): GlobalArtifactDTO => ({
  type: 'image',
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
const Probe = ({ enabled = true }) => {
  result = useGlobalArtifacts(enabled, { view: 'works' });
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
  fetch
    .mockResolvedValueOnce(page([artifact('a')], 'c2'))
    .mockResolvedValueOnce(page([artifact('first-hit')], 'c3'));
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
