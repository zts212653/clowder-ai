import { useCallback, useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiFetch } from '@/utils/api-client';
import { apiSessionIdentity, observeApiSessionOwner } from '@/utils/api-session-identity';
import { useRecalledImages } from '../useRecalledImages';
import { type ComposerDraft, useServerComposerDraft } from '../useServerComposerDraft';
import { act, cleanup, renderHook, waitFor } from './hook-host';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));

beforeEach(() => {
  localStorage.clear();
  observeApiSessionOwner('recall-owner');
});
afterEach(async () => {
  await cleanup();
  observeApiSessionOwner(null);
});

const image = (name: string) => new File([name], name, { type: 'image/png' });

/** Opens thread-a; `shown` lists what reached the input, with the conversation on screen at that time. */
function openComposer() {
  const view = { threadId: 'thread-a' };
  const shown: string[] = [];
  const show = (files: File[]) => shown.push(...files.map((file) => `${view.threadId}: ${file.name}`));
  const hook = renderHook(() => useRecalledImages(view.threadId, apiSessionIdentity.getSnapshot(), show));
  const open = (threadId: string) =>
    act(() => {
      view.threadId = threadId;
      hook.rerender();
    });
  const recall = async () => {
    const read = Promise.withResolvers<File[]>();
    let settled!: Promise<void>;
    await act(() => {
      settled = hook.result.current.putBack(read.promise);
    });
    return { read, settled };
  };
  return { hook, shown, open, recall };
}

it('keeps the input waiting until every overlapping recall has its images', async () => {
  const { hook, shown, recall } = openComposer();
  const first = await recall();
  const second = await recall();
  await act(() => first.read.resolve([image('first.png')]));
  expect(hook.result.current.preparing).toBe(true);
  await act(() => second.read.resolve([image('second.png')]));
  expect(hook.result.current.preparing).toBe(false);
  expect(shown).toEqual(['thread-a: first.png', 'thread-a: second.png']);
});

it('holds images that arrive in another conversation until theirs is open again', async () => {
  const { hook, shown, open, recall } = openComposer();
  const first = await recall();
  const second = await recall();
  await open('thread-b');
  expect(hook.result.current.preparing).toBe(false);
  await act(() => first.read.resolve([image('first.png')]));
  await act(() => second.read.resolve([image('second.png')]));
  expect(shown).toEqual([]);
  expect(hook.result.current.unsettled).toBe(true);
  await open('thread-a');
  expect(shown).toEqual(['thread-a: first.png', 'thread-a: second.png']);
  await open('thread-b');
  await open('thread-a');
  expect(shown).toHaveLength(2);
  expect(hook.result.current.unsettled).toBe(false);
});

it('stops waiting and reports the error when the images cannot be read', async () => {
  const { hook, shown, recall } = openComposer();
  const { read, settled } = await recall();
  const failed = expect(settled).rejects.toThrow('offline');
  await act(() => read.reject(new Error('offline')));
  await failed;
  expect(hook.result.current.preparing).toBe(false);
  expect(shown).toEqual([]);
});

it('does not show the images of one owner to the next', async () => {
  const { hook, shown, open, recall } = openComposer();
  const arrived = await recall();
  const late = await recall();
  await open('thread-b');
  await act(() => arrived.read.resolve([image('arrived.png')]));
  await act(() => {
    observeApiSessionOwner('next-owner');
    hook.rerender();
  });
  await act(() => late.read.resolve([image('late.png')]));
  await open('thread-a');
  expect(shown).toEqual([]);
  expect(hook.result.current.unsettled).toBe(false);
});

it('keeps held images when the saved draft without them is restored', async () => {
  const saved: ComposerDraft[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (init?.method === 'PUT') saved.push({ ...JSON.parse(String(init.body)), path });
    return Response.json({ draft: { text: 'recalled words', contentBlocks: [] }, revision: 1 });
  });
  const url = '/uploads/recalled.png';
  const view = { threadId: 'thread-a' };
  const hook = renderHook(() => {
    const [draft, setDraft] = useState<ComposerDraft>({ text: '', images: [], contexts: [] });
    const show = useCallback(
      () => setDraft((now) => ({ ...now, images: [...now.images, { type: 'image' as const, url }] })),
      [],
    );
    useServerComposerDraft({ threadId: view.threadId, enabled: true, draft, restore: (next) => setDraft(next) });
    return { draft, recalled: useRecalledImages(view.threadId, apiSessionIdentity.getSnapshot(), show) };
  });
  const open = (threadId: string) =>
    act(() => {
      view.threadId = threadId;
      hook.rerender();
    });
  await waitFor(() => expect(hook.result.current.draft.text).toBe('recalled words'));
  const read = Promise.withResolvers<File[]>();
  await act(() => void hook.result.current.recalled.putBack(read.promise));
  await open('thread-b');
  await act(() => read.resolve([image('recalled.png')]));
  expect(hook.result.current.draft.images).toEqual([]);
  await open('thread-a');
  await waitFor(() => expect(JSON.stringify(saved)).toContain(url));
  expect(hook.result.current.draft).toMatchObject({ text: 'recalled words', images: [{ type: 'image', url }] });
});
