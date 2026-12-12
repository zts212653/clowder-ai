import { afterEach, expect, it, vi } from 'vitest';
import { getDemoEvents, getDemoTeam } from '@/components/onboarding-demo/demo-story';
import { fetchThreadReplayEvents } from '@/lib/story-player/thread-replay-fetcher';
import { apiFetch } from '@/utils/api-client';
import { useReplayBindings } from '../useReplayBindings';
import { fixtureData, fixtureUi } from './chat-fixture';
import { act, cleanup, renderHook } from './hook-host';
import { useOwnerProjection } from './owner-console';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));
vi.mock('@/lib/story-player/thread-replay-fetcher', () => ({ fetchThreadReplayEvents: vi.fn() }));
afterEach(async () => {
  await cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('plays the retained bundled collaboration script with the existing replay owner and does not write onboarding receipts', async () => {
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  const frame = async (at: number) => {
    const [id, callback] = frames.entries().next().value!;
    frames.delete(id);
    await act(() => callback(at));
  };
  const data = fixtureData(),
    ui = fixtureUi();
  const { result } = renderHook(() => useOwnerProjection('replay', useReplayBindings(undefined, true), { data, ui }));
  await act(() => result.current.action('guideOpen', { language: 'en' }));
  expect(result.current.project().replayState).toMatchObject({ source: 'guide', at: 0, on: true, speed: '1' });
  expect(JSON.stringify(result.current.project().guide?.items)).toContain(getDemoEvents('en')[0].text);
  expect(result.current.project().guideActors['guide:architect']).toMatchObject({
    name: getDemoTeam('en').architect.name,
    avatarPath: '/avatars/opus.png',
  });
  await frame(0);
  await frame(getDemoEvents('en')[0].duration);
  expect(result.current.project().replayState.at).toBe(1);
  await act(() => result.current.action('rpPlay', {}));
  expect(result.current.project().replayState.on).toBe(false);
  expect(frames.size).toBe(0);
  await act(() => result.current.action('rpPlay', {}));
  expect(result.current.project().replayState.on).toBe(true);
  await act(() => result.current.action('rpSeek', { v: '3' }));
  expect(result.current.project().guide).toMatchObject({
    preview: { message: { type: 'clowder-onboarding-stage', version: 1, stage: 'design', language: 'en' } },
  });
  expect(JSON.stringify(result.current.project().guide?.items)).toContain(getDemoEvents('en')[3].text);
  await act(() => result.current.action('rpSeek', { v: '8' }));
  expect(result.current.project().guide).toMatchObject({ preview: { message: { stage: 'final' } } });
  await act(() => result.current.action('guideOpen', { language: 'zh' }));
  expect(result.current.project().replayState).toMatchObject({ at: 0, on: true });
  await frame(0);
  await frame(getDemoEvents('zh')[0].duration);
  expect(result.current.project().replayState.at).toBe(1);
  await act(() => result.current.action('replayClose', {}));
  expect(result.current.project().replayState.on).toBe(false);
  expect(frames.size).toBe(0);
  expect(fetchThreadReplayEvents).not.toHaveBeenCalled();
  expect(apiFetch).not.toHaveBeenCalled();
});

it('aborts a background conversation replay when the theater closes', async () => {
  let signal: AbortSignal | undefined;
  vi.mocked(fetchThreadReplayEvents).mockImplementation((_threadId, options) => {
    signal = options?.signal;
    return new Promise(() => {});
  });
  const { result } = renderHook(() => useReplayBindings(undefined, true));
  await act(() => result.current.action('replayOpen', { id: 'thread-a' }));
  expect(signal?.aborted).toBe(false);
  await act(() => result.current.action('replayClose', {}));
  expect(signal?.aborted).toBe(true);
});

it('does not restart a replay for duplicate opens or a closed surface on reconnect', async () => {
  const reads: [string, AbortSignal | undefined][] = [];
  vi.mocked(fetchThreadReplayEvents).mockImplementation((threadId, options) => {
    reads.push([threadId, options?.signal]);
    return new Promise(() => {});
  });
  let generation = 1;
  const { result, rerender } = renderHook(() => useReplayBindings(undefined, generation));
  await act(() => result.current.action('replayOpen', { id: 'thread-a' }));
  await act(() => result.current.action('replayOpen', { id: 'thread-a' }));
  await act(() => result.current.action('replayClose', {}));
  generation++;
  await act(rerender);
  await act(() => result.current.action('replayOpen', { id: 'thread-b' }));

  expect(reads.map(([thread]) => thread)).toEqual(['thread-a', 'thread-b']);
  expect(reads[0][1]?.aborted).toBe(true);
  expect(reads[1][1]?.aborted).toBe(false);
});
