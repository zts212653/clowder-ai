import { act, StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CHAT_THREAD_ROUTE_EVENT } from '@/components/ThreadSidebar/thread-navigation';
import {
  getThreadDraft,
  syncContextAttachmentDraftToStorage,
  syncDraftToStorage,
  syncReplyDraftToStorage,
} from '@/components/thread-drafts';
import { observeApiSessionOwner } from '@/utils/api-session-identity';
import type { DesktopRestartSnapshot } from '../desktopRestartResume';
import { useDesktopRestartResume } from '../useDesktopRestartResume';
import { useDesktopRestartStatus } from '../useDesktopRestartStatus';

const THREAD = 'thread-restart-react';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

type Bridge = DesktopBridge;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function stubBridge(overrides: Partial<Bridge>): Bridge {
  const bridge = {
    onStatus: () => () => {},
    onUpdatePrompt: () => () => {},
    onUpdateProgress: () => () => {},
    getUpdateSettings: async () => ({ autoCheck: false }),
    setUpdateAutoCheck: async () => ({ autoCheck: false }),
    updatePromptReady: async () => null,
    checkForUpdates: async () => {},
    sendUpdatePromptAction: () => {},
    ...overrides,
  } as unknown as Bridge;
  Object.defineProperty(window, 'desktopBridge', { configurable: true, value: bridge });
  return bridge;
}

const snapshot = () => ({
  version: 1 as const,
  savedAt: 1_700_000_000_000,
  threadId: THREAD,
  route: { pathname: '/', search: '', hash: '#appearance' },
  reading: { messageId: 'm-2', block: 'card-1' },
  draft: { text: '更新前的草稿' },
  queue: { pending: 1, running: 0 },
});

const latest: { current: ReturnType<typeof useDesktopRestartResume> | null } = { current: null };
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

function Harness() {
  const [started, setStarted] = useState(false);
  const restart = useDesktopRestartResume({ engineReady: started });
  useDesktopRestartStatus(started);
  useEffect(() => {
    setStarted(true);
  }, []);
  latest.current = restart;
  return (
    <div data-console="" data-startup={started ? 'ready' : 'loading'}>
      {restart.notice ?? ''}
    </div>
  );
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function renderStrict() {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    );
  });
  return container;
}

function clearDrafts() {
  syncDraftToStorage(THREAD, '');
  syncContextAttachmentDraftToStorage(THREAD, []);
  syncReplyDraftToStorage(THREAD, null);
}

beforeEach(() => {
  observeApiSessionOwner(null);
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
  clearDrafts();
  latest.current = null;
});
afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  window.localStorage.clear();
  observeApiSessionOwner(null);
  clearDrafts();
  window.history.replaceState({}, '', '/');
  Reflect.deleteProperty(window, 'desktopBridge');
});

it('mounts the console and sends ready once while the resume read is still pending', async () => {
  const resumed = deferred<DesktopRestartSnapshot | null>();
  const consumeRestartResume = vi.fn(() => resumed.promise);
  const clientUpdateAction = vi.fn(async () => {});
  stubBridge({
    consumeRestartResume,
    getLastUpgradeResult: async () => ({ status: 'success', version: '0.12.0' }),
    clientUpdateAction,
  });
  const routeChange = vi.fn();
  window.addEventListener(CHAT_THREAD_ROUTE_EVENT, routeChange);

  const host = renderStrict();
  await flush();

  // ChatBinding is mounted and startup is ready even though consumeRestartResume has not resolved.
  expect(host.querySelector('[data-console]')).not.toBeNull();
  expect(host.querySelector('[data-console]')?.getAttribute('data-startup')).toBe('ready');
  expect(latest.current?.ready).toBe(false);
  expect(consumeRestartResume).toHaveBeenCalledOnce();
  // Ready is the host's startup handshake and does not wait for the snapshot either.
  expect(clientUpdateAction).toHaveBeenCalledOnce();
  expect(clientUpdateAction).toHaveBeenCalledWith('ready');

  resumed.resolve(snapshot());
  await flush();

  expect(latest.current?.ready).toBe(true);
  expect(latest.current?.snapshot?.threadId).toBe(THREAD);
  expect(window.location.pathname).toBe(`/thread/${THREAD}`);
  expect(window.location.search).toBe('?message=m-2&block=card-1');
  expect(window.location.hash).toBe('#appearance');
  expect(getThreadDraft(THREAD)).toBe('更新前的草稿');
  expect(routeChange).toHaveBeenCalledOnce();
  expect(host.textContent).toContain('已更新至 v0.12.0');
  // StrictMode replayed the effect, but the request and the restore happened exactly once.
  expect(consumeRestartResume).toHaveBeenCalledOnce();
  expect(clientUpdateAction).toHaveBeenCalledOnce();
  window.removeEventListener(CHAT_THREAD_ROUTE_EVENT, routeChange);
});

it('restores a one-shot snapshot once when React replays the effect', async () => {
  const consumeRestartResume = vi.fn(async () => snapshot());
  stubBridge({
    consumeRestartResume,
    getLastUpgradeResult: async () => null,
    clientUpdateAction: vi.fn(async () => {}),
  });
  const routeChange = vi.fn();
  window.addEventListener(CHAT_THREAD_ROUTE_EVENT, routeChange);

  renderStrict();
  await flush();

  expect(consumeRestartResume).toHaveBeenCalledOnce();
  expect(routeChange).toHaveBeenCalledOnce();
  expect(window.location.pathname).toBe(`/thread/${THREAD}`);
  window.removeEventListener(CHAT_THREAD_ROUTE_EVENT, routeChange);
});

it('respects an explicit different conversation without claiming it was restored', async () => {
  window.history.replaceState({}, '', '/thread/explicit');
  stubBridge({
    consumeRestartResume: async () => snapshot(),
    getLastUpgradeResult: async () => ({ status: 'success', version: '1.0.1' }),
    clientUpdateAction: vi.fn(async () => {}),
  });
  const host = renderStrict();
  await flush();
  expect(window.location.pathname).toBe('/thread/explicit');
  expect(host.textContent).toBe('已更新至 v1.0.1');
  expect(latest.current?.snapshot).toBeNull();
});

it('waits for the observed owner, persists the restored draft after 300ms, and refuses another owner', async () => {
  const consumeRestartResume = vi.fn(async () => ({ ...snapshot(), ownerUserId: 'owner-a' }));
  stubBridge({
    consumeRestartResume,
    getLastUpgradeResult: async () => null,
    clientUpdateAction: vi.fn(async () => {}),
  });
  const routeChange = vi.fn();
  window.addEventListener(CHAT_THREAD_ROUTE_EVENT, routeChange);

  renderStrict();
  await flush();

  // The host read finished against an unknown session, so the draft must not touch any scope yet.
  expect(consumeRestartResume).toHaveBeenCalledOnce();
  expect(window.location.pathname).toBe('/');
  expect(getThreadDraft(THREAD)).toBe('');
  expect(latest.current?.ready).toBe(false);
  expect(window.localStorage.getItem('cat-cafe:thread-drafts:owner-a')).toBeNull();

  await act(async () => {
    observeApiSessionOwner('owner-a');
  });
  await flush();

  expect(latest.current?.ready).toBe(true);
  expect(window.location.pathname).toBe(`/thread/${THREAD}`);
  expect(getThreadDraft(THREAD)).toBe('更新前的草稿');
  expect(routeChange).toHaveBeenCalledOnce();
  // The draft store deliberately debounces text persistence by 300ms.
  expect(window.localStorage.getItem('cat-cafe:thread-drafts:owner-a')).toBeNull();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  expect(JSON.parse(window.localStorage.getItem('cat-cafe:thread-drafts:owner-a') ?? '[]')).toEqual([
    [THREAD, '更新前的草稿'],
  ]);

  await act(async () => {
    observeApiSessionOwner('owner-b');
  });
  await flush();

  // The restored draft stays in owner-a's scope and never follows the new session.
  expect(getThreadDraft(THREAD)).toBe('');
  expect(window.localStorage.getItem('cat-cafe:thread-drafts:owner-b')).toBeNull();
  expect(window.localStorage.getItem('cat-cafe:thread-drafts:owner-a')).toContain('更新前的草稿');
  window.removeEventListener(CHAT_THREAD_ROUTE_EVENT, routeChange);
});

it('drops an owner-bound snapshot captured for another account', async () => {
  observeApiSessionOwner('owner-b');
  stubBridge({
    consumeRestartResume: async () => ({ ...snapshot(), ownerUserId: 'owner-a' }),
    getLastUpgradeResult: async () => ({ status: 'success', version: '1.2.3' }),
    clientUpdateAction: vi.fn(async () => {}),
  });

  const host = renderStrict();
  await flush();

  expect(window.location.pathname).toBe('/');
  expect(getThreadDraft(THREAD)).toBe('');
  expect(latest.current?.snapshot).toBeNull();
  expect(latest.current?.ready).toBe(true);
  expect(host.textContent).toBe('已更新至 v1.2.3');
  expect(window.localStorage.getItem('cat-cafe:thread-drafts:owner-b')).toBeNull();
});
