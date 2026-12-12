import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fetchOlderThreadReplayEvents, fetchThreadReplayEvents } from '@/lib/story-player/thread-replay-fetcher';
import { useReplayBindings } from '../useReplayBindings';
import { fixtureData, fixtureUi } from './chat-fixture';
import { act, cleanup, renderHook, waitFor } from './hook-host';
import { useOwnerProjection } from './owner-console';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn(), API_URL: 'https://api.test' }));
vi.mock('@/lib/story-player/thread-replay-fetcher', () => ({
  fetchThreadReplayEvents: vi.fn(),
  fetchOlderThreadReplayEvents: vi.fn(),
}));

beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(cleanup);

type ReplayResult = Awaited<ReturnType<typeof fetchThreadReplayEvents>>;

function pendingReplay() {
  const state: { signal?: AbortSignal; finish?: (result: ReplayResult) => void } = {};
  vi.mocked(fetchThreadReplayEvents).mockImplementation((_thread, options) => {
    state.signal = options?.signal;
    return new Promise<ReplayResult>((resolve) => {
      state.finish = resolve;
    });
  });
  return state;
}

it('aborts the in-flight replay fetch when the drawer closes and ignores its late result', async () => {
  const pending = pendingReplay();
  const data = fixtureData(),
    ui = fixtureUi();
  const { result } = renderHook(() => useOwnerProjection('replay', useReplayBindings(undefined, true), { data, ui }));

  await act(() => result.current.action('replayOpen', { id: 'pdl-test' }));
  await waitFor(() => expect(fetchThreadReplayEvents).toHaveBeenCalledTimes(1));
  expect(pending.signal?.aborted).toBe(false);

  await act(() => result.current.action('replayClose', {}));
  expect(pending.signal?.aborted).toBe(true);

  await act(async () => {
    pending.finish?.({ events: [], partial: false });
    await Promise.resolve();
  });
  expect(result.current.project().theater.items).toEqual([]);
  expect(fetchThreadReplayEvents).toHaveBeenCalledTimes(1);
});

it('aborts an in-flight "load earlier" read when the drawer closes and keeps its rows out of the replay', async () => {
  const events = Array.from({ length: 3 }, (_, eventNo) => ({
    v: 1,
    t: 1000 + eventNo,
    threadId: 'pdl-test',
    catId: 'codex',
    sessionId: 'session',
    cliSessionId: 'cli',
    eventNo,
    event:
      eventNo === 0
        ? { type: 'user', content: 'Owner question' }
        : { type: 'assistant', content: 'Answer ' + eventNo },
  }));
  vi.mocked(fetchThreadReplayEvents).mockResolvedValue({ events, partial: false, nextBefore: 'cursor-1' });
  let olderSignal: AbortSignal | undefined;
  let finishOlder!: (result: Awaited<ReturnType<typeof fetchOlderThreadReplayEvents>>) => void;
  vi.mocked(fetchOlderThreadReplayEvents).mockImplementation((_thread, _before, options) => {
    olderSignal = options?.signal;
    return new Promise((resolve) => {
      finishOlder = resolve;
    });
  });
  const data = fixtureData(),
    ui = fixtureUi();
  const { result } = renderHook(() => useOwnerProjection('replay', useReplayBindings(undefined, true), { data, ui }));

  await act(() => result.current.action('replayOpen', { id: 'pdl-test' }));
  await waitFor(() => expect(result.current.project().theater.load).toBe(''));
  let older!: Promise<unknown>;
  await act(() => {
    older = result.current.action('rpOlder', {});
  });
  await waitFor(() => expect(fetchOlderThreadReplayEvents).toHaveBeenCalledTimes(1));
  expect(olderSignal?.aborted).toBe(false);

  await act(() => result.current.action('replayClose', {}));
  expect(olderSignal?.aborted).toBe(true);

  await act(async () => {
    finishOlder({ events: [], partial: false });
    await older;
  });
  expect(fetchOlderThreadReplayEvents).toHaveBeenCalledTimes(1);
});

it('aborts the in-flight replay fetch when the replay surface unmounts', async () => {
  const pending = pendingReplay();
  const data = fixtureData(),
    ui = fixtureUi();
  const { result } = renderHook(() => useOwnerProjection('replay', useReplayBindings(undefined, true), { data, ui }));

  await act(() => result.current.action('replayOpen', { id: 'pdl-test' }));
  await waitFor(() => expect(fetchThreadReplayEvents).toHaveBeenCalledTimes(1));
  expect(pending.signal?.aborted).toBe(false);

  await cleanup();
  expect(pending.signal?.aborted).toBe(true);
  expect(fetchThreadReplayEvents).toHaveBeenCalledTimes(1);
});
