import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiFetch } from '@/utils/api-client';
import { apiSessionIdentity, observeApiSessionOwner } from '@/utils/api-session-identity';
import { inApiSession } from '@/utils/in-api-session';
import { ClassicLegacyDraftNotice } from '../ClassicLegacyDraftNotice';
import { ConfirmProvider } from '../useConfirm';

vi.unmock('@/components/useConfirm');
vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));
const key = 'cat-cafe:thread-drafts';
const raw = JSON.stringify([['t1', 'words kept by the older composer']]);
beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  sessionStorage.clear();
  observeApiSessionOwner('alice');
  localStorage.setItem(key, raw);
});
let root: Root | undefined;
let host: HTMLDivElement | undefined;
async function cleanup() {
  await act(async () => {
    root?.unmount();
  });
  host?.remove();
  root = undefined;
  host = undefined;
}
afterEach(async () => {
  await cleanup();
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});
const button = (text: string) =>
  [...(host?.querySelectorAll('button') ?? [])].find((element) => element.textContent?.includes(text))!;
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
async function click(text: string) {
  await act(async () => button(text).click());
  await flush();
}

async function mount(threadId = 't1') {
  const restore = vi.fn(() => true);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <ConfirmProvider>
        <ClassicLegacyDraftNotice threadId={threadId} disabled={false} restore={restore} />
      </ConfirmProvider>,
    ),
  );
  await click('检查旧草稿');
  return restore;
}

it('checks current private-thread ownership and asks the writer before restoring, keeping the original record', async () => {
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ id: 't1', createdBy: 'alice' }));
  const restore = await mount();
  expect(host?.querySelector('[role=dialog]')).not.toBeNull();
  expect(apiFetch).toHaveBeenCalledWith('/api/threads/t1', undefined, { afterCurrentGet: true });
  expect(restore).not.toHaveBeenCalled();
  await click('是我写的，恢复');
  expect(restore).toHaveBeenCalledWith({ text: 'words kept by the older composer', reply: undefined, contexts: [] });
  expect(localStorage.getItem(key)).toBe(raw);
});

it('leaves unverified and default pre-send records on the machine without restoring them', async () => {
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ id: 't1', createdBy: 'bob' }));
  const restore = await mount();
  await flush();
  expect(button('检查旧草稿').disabled).toBe(false);
  expect(host?.querySelector('[role=dialog]')).toBeNull();
  expect(restore).not.toHaveBeenCalled();
  expect(localStorage.getItem(key)).toBe(raw);
  await cleanup();
  localStorage.setItem(key, JSON.stringify([['default', 'pre-first-send words']]));
  vi.mocked(apiFetch).mockClear();
  const defaultRestore = await mount('default');
  await flush();
  expect(button('检查旧草稿').disabled).toBe(false);
  expect(apiFetch).not.toHaveBeenCalled();
  expect(defaultRestore).not.toHaveBeenCalled();
  expect(localStorage.getItem(key)).toContain('pre-first-send words');
});

it('drops a delayed ownership result when the account changes before confirmation', async () => {
  const read = Promise.withResolvers<Response>();
  vi.mocked(apiFetch).mockReturnValue(read.promise);
  const restore = await mount();
  await act(async () => {
    observeApiSessionOwner('bob');
  });
  await act(async () => {
    read.resolve(Response.json({ id: 't1', createdBy: 'alice' }));
    await read.promise;
  });
  expect(host?.querySelector('[role=dialog]')).toBeNull();
  expect(restore).not.toHaveBeenCalled();
  expect(button('检查旧草稿').disabled).toBe(false);
  expect(localStorage.getItem(key)).toBe(raw);
});

it('aborts draft work across session waits and discards its late result after an account change', async () => {
  const saved = Promise.withResolvers<string>();
  const session = apiSessionIdentity.getSnapshot();
  let signal: AbortSignal | undefined;
  const write = inApiSession(session, (current) => {
    signal = current;
    return saved.promise;
  });
  observeApiSessionOwner('bob');
  expect(signal?.aborted).toBe(true);
  saved.resolve('old account reply');
  expect(await write).toBeUndefined();
});
