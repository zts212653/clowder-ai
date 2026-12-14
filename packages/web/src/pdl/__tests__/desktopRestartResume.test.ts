// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CHAT_THREAD_ROUTE_EVENT } from '@/components/ThreadSidebar/thread-navigation';
import {
  getContextAttachmentDraft,
  getThreadDraft,
  hasPendingThreadDraft,
  syncContextAttachmentDraftToStorage,
  syncDraftToStorage,
  syncReplyDraftToStorage,
  threadReplyDrafts,
} from '@/components/thread-drafts';
import { type QueueEntry, useChatStore } from '@/stores/chatStore';
import { observeApiSessionOwner } from '@/utils/api-session-identity';
import {
  captureCurrentDesktopRestartSnapshot,
  captureDesktopRestartSnapshot,
  type DesktopRestartSnapshot,
  readDesktopRestartSnapshot,
  restoreDesktopRestartSnapshot,
} from '../desktopRestartResume';

const THREAD = 'thread-restart';
const context = { v: 1, id: 'ctx-1', kind: 'thread', threadId: THREAD, title: '相关会话' } as const;

function queueEntry(id: string, status: QueueEntry['status']): QueueEntry {
  return {
    id,
    threadId: THREAD,
    userId: 'owner',
    content: '排队中的消息',
    messageId: null,
    mergedMessageIds: [],
    from: { kind: 'user', userId: 'owner' },
    targetCats: ['cat-1'],
    intent: 'chat',
    status,
    createdAt: 1,
  };
}

function snapshot(overrides: Partial<DesktopRestartSnapshot> = {}): DesktopRestartSnapshot {
  return {
    version: 1,
    savedAt: 1_700_000_000_000,
    threadId: THREAD,
    route: { pathname: `/thread/${THREAD}`, search: '?message=m-2&block=card-1', hash: '#appearance' },
    reading: { messageId: 'm-2', block: 'card-1' },
    draft: {
      text: '更新前没发出的草稿',
      contexts: [context],
      reply: { id: 'm-1', content: '被引用的消息', senderCatId: 'cat-1' },
    },
    workbench: { open: true, active: 'git', tabs: ['files', 'git'] },
    queue: { pending: 2, running: 1 },
    ...overrides,
  };
}

function panel(tabs: string[], active: string | null = null) {
  Object.defineProperty(window, 'clowderChat', {
    configurable: true,
    value: { emit: (event: string) => (event === 'workspace:restart-state' ? { tabs, active, open: true } : null) },
  });
}

function clearDrafts() {
  syncDraftToStorage(THREAD, '');
  syncContextAttachmentDraftToStorage(THREAD, []);
  syncReplyDraftToStorage(THREAD, null);
}

beforeEach(() => {
  observeApiSessionOwner(null);
  window.history.replaceState({}, '', '/');
  document.body.innerHTML = '';
  clearDrafts();
  useChatStore.getState().setQueue(THREAD, []);
});
afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, 'clowderChat');
  document.body.innerHTML = '';
  observeApiSessionOwner(null);
  clearDrafts();
  useChatStore.getState().setQueue(THREAD, []);
  window.history.replaceState({}, '', '/');
});

it('captures real route, reading, workbench, draft and queue state', () => {
  window.history.replaceState({}, '', `/thread/${THREAD}?message=m-2&block=card-1#appearance`);
  panel(['files', 'git'], 'git');

  const captured = captureDesktopRestartSnapshot({
    threadId: THREAD,
    now: 1_700_000_000_123,
    draft: {
      text: '草稿',
      contexts: [context],
      ...(threadReplyDrafts.get(THREAD) ? { reply: threadReplyDrafts.get(THREAD) } : {}),
    },
    queue: { pending: 2, running: 1 },
  });

  expect(captured).toMatchObject({
    version: 1,
    savedAt: 1_700_000_000_123,
    threadId: THREAD,
    route: { pathname: `/thread/${THREAD}`, search: '?message=m-2&block=card-1', hash: '#appearance' },
    reading: { messageId: 'm-2', block: 'card-1' },
    draft: { text: '草稿', contexts: [context] },
    workbench: { open: true, active: 'git', tabs: ['files', 'git'] },
    queue: { pending: 2, running: 1 },
  });
  expect(readDesktopRestartSnapshot(captured)).toEqual(captured);
});

it('keeps the active tab and the latest 19 other tabs in a large workbench', () => {
  const tabs = Array.from({ length: 25 }, (_, index) => 'panel-' + index);
  panel(tabs, tabs[1]);
  const captured = captureDesktopRestartSnapshot({ threadId: THREAD });
  expect(captured.workbench).toEqual({ open: true, active: tabs[1], tabs: [tabs[1], ...tabs.slice(-19)] });
});

it('captures a closed workbench and no queue, and caps oversized draft text', () => {
  const captured = captureDesktopRestartSnapshot({
    threadId: THREAD,
    now: 7,
    draft: { text: 'x'.repeat(25_000) },
    queue: { pending: 0, running: 0 },
  });
  expect(captured.workbench).toEqual({ open: false, active: null, tabs: [] });
  expect(captured.draft?.text).toHaveLength(20_000);
  expect(captured.queue).toBeUndefined();
});

it('captures from the live page and persisted draft store', () => {
  window.history.replaceState({}, '', `/thread/${THREAD}?message=m-9`);
  syncDraftToStorage(THREAD, '立即重启前的输入');
  panel(['files']);
  const captured = captureCurrentDesktopRestartSnapshot(THREAD);
  expect(captured?.threadId).toBe(THREAD);
  expect(captured?.reading).toEqual({ messageId: 'm-9' });
  expect(captured?.draft?.text).toBe('立即重启前的输入');
  expect(captured?.workbench).toEqual({ open: true, active: null, tabs: ['files'] });
});

it('captures the real queue from the chat store without sending it', () => {
  useChatStore.getState().setQueue(THREAD, [queueEntry('q-1', 'queued'), queueEntry('q-2', 'processing')]);
  window.history.replaceState({}, '', `/thread/${THREAD}`);
  const captured = captureCurrentDesktopRestartSnapshot(THREAD);
  expect(captured?.queue).toEqual({ pending: 1, running: 1 });
});

it('never stores desktop identity parameters in the resume route', () => {
  window.history.replaceState(
    {},
    '',
    '/threads?__clowder_desktop_version=0.12.0&__clowder_desktop_launch=n1&view=board',
  );
  expect(captureCurrentDesktopRestartSnapshot(THREAD)?.route).toEqual({
    pathname: '/threads',
    search: '?view=board',
    hash: '',
  });
});

it('restores the real thread after the console mounted, without identity parameters or an external URL', () => {
  window.history.replaceState({}, '', '/?__clowder_desktop_version=0.12.0&__clowder_desktop_launch=n1');
  const consoleMounted = document.createElement('div');
  document.body.append(consoleMounted);
  const routeChange = vi.fn();
  window.addEventListener(CHAT_THREAD_ROUTE_EVENT, routeChange);

  const restored = restoreDesktopRestartSnapshot({
    ...snapshot({
      route: { pathname: '/', search: '?__clowder_desktop_launch=old&view=board', hash: '#appearance' },
    }),
  });
  window.removeEventListener(CHAT_THREAD_ROUTE_EVENT, routeChange);

  expect(restored.navigated).toBe(true);
  expect(restored.draftRestored && getThreadDraft(THREAD)).toBeTruthy();
  expect(window.location.pathname).toBe(`/thread/${THREAD}`);
  expect(window.location.search).toBe('?message=m-2&block=card-1');
  expect(window.location.search).not.toContain('__clowder_desktop_');
  expect(window.location.hash).toBe('#appearance');
  expect(routeChange).toHaveBeenCalledOnce();
  expect(consoleMounted.isConnected).toBe(true);
});

it('refuses external, protocol-relative and non-route addresses from the host', () => {
  const external = (route: DesktopRestartSnapshot['route']) => readDesktopRestartSnapshot({ ...snapshot(), route });
  expect(external({ pathname: '//evil.example/thread', search: '', hash: '' })).toBeNull();
  expect(external({ pathname: 'https://evil.example/thread', search: '', hash: '' })).toBeNull();
  expect(external({ pathname: '/\\evil.example', search: '', hash: '' })).toBeNull();
  expect(external({ pathname: '/thread/x', search: 'not-a-query', hash: '' })).toBeNull();
  expect(external({ pathname: '/thread/x', search: '', hash: 'javascript:alert(1)' })).toBeNull();
  expect(
    external({ pathname: '/thread/x', search: '?__clowder_desktop_version=1&message=m-2', hash: '' })?.route,
  ).toEqual({ pathname: '/thread/x', search: '?message=m-2', hash: '' });
});

it('rejects malformed snapshots from the host instead of trusting them', () => {
  expect(readDesktopRestartSnapshot({ ...snapshot(), extra: true })).toBeNull();
  expect(readDesktopRestartSnapshot({ ...snapshot(), version: 2 })).toBeNull();
  expect(readDesktopRestartSnapshot({ ...snapshot(), savedAt: 'now' })).toBeNull();
  expect(readDesktopRestartSnapshot({ ...snapshot(), reading: { messageId: '' } })).toBeNull();
  expect(
    readDesktopRestartSnapshot({ ...snapshot(), workbench: { open: true, active: 'missing', tabs: ['files'] } }),
  ).toBeNull();
  expect(readDesktopRestartSnapshot({ ...snapshot(), queue: { pending: -1, running: 0 } })).toBeNull();
  expect(readDesktopRestartSnapshot({ ...snapshot(), draft: { text: 'x'.repeat(20_001) } })).toBeNull();
  expect(readDesktopRestartSnapshot({ ...snapshot(), ownerUserId: '' })).toBeNull();
  expect(readDesktopRestartSnapshot({ ...snapshot(), ownerUserId: 'o'.repeat(257) })).toBeNull();
  expect(readDesktopRestartSnapshot({ ...snapshot(), ownerUserId: 'owner-a' })?.ownerUserId).toBe('owner-a');
});

it('opens the saved thread at its reading anchor before the console mounts', () => {
  const routeChange = vi.fn();
  window.addEventListener(CHAT_THREAD_ROUTE_EVENT, routeChange);
  const restored = restoreDesktopRestartSnapshot(snapshot(), { window });
  window.removeEventListener(CHAT_THREAD_ROUTE_EVENT, routeChange);

  expect(restored.navigated).toBe(true);
  expect(window.location.pathname).toBe(`/thread/${THREAD}`);
  expect(window.location.search).toBe('?message=m-2&block=card-1');
  expect(window.location.hash).toBe('#appearance');
  expect(routeChange).toHaveBeenCalledOnce();
});

it('keeps an explicit launch route and only adds the reading anchor for the same thread', () => {
  window.history.replaceState({}, '', `/thread/${THREAD}`);
  const same = restoreDesktopRestartSnapshot(snapshot(), { window });
  expect(same.navigated).toBe(true);
  expect(window.location.pathname).toBe(`/thread/${THREAD}`);
  expect(window.location.search).toBe('?message=m-2&block=card-1');

  window.history.replaceState({}, '', '/thread/another-thread');
  const other = restoreDesktopRestartSnapshot(snapshot(), { window });
  expect(other.navigated).toBe(false);
  expect(window.location.pathname).toBe('/thread/another-thread');
  expect(window.location.search).toBe('');
});

it('fills a genuinely missing draft through the existing thread-drafts store', () => {
  const restored = restoreDesktopRestartSnapshot(snapshot(), { window });
  expect(restored.draftRestored).toBe(true);
  expect(getThreadDraft(THREAD)).toBe('更新前没发出的草稿');
  expect(getContextAttachmentDraft(THREAD)).toEqual([context]);
  expect(threadReplyDrafts.get(THREAD)).toMatchObject({ id: 'm-1', content: '被引用的消息', senderCatId: 'cat-1' });
  expect(hasPendingThreadDraft(THREAD)).toBe(true);
});

it('binds the observed session owner into a real capture and stays compatible without one', () => {
  observeApiSessionOwner('owner-a');
  const captured = captureCurrentDesktopRestartSnapshot(THREAD);
  expect(captured?.ownerUserId).toBe('owner-a');
  expect(readDesktopRestartSnapshot(captured)).toEqual(captured);

  observeApiSessionOwner(null);
  expect(captureCurrentDesktopRestartSnapshot(THREAD)?.ownerUserId).toBeUndefined();
  // Snapshots written before owner scoping stay valid and behave as before.
  expect(readDesktopRestartSnapshot(snapshot())?.ownerUserId).toBeUndefined();
});

it('restores an owner-bound draft only for the identical observed owner', () => {
  observeApiSessionOwner('owner-a');
  const restored = restoreDesktopRestartSnapshot(snapshot({ ownerUserId: 'owner-a' }), { window });
  expect(restored.draftRestored).toBe(true);
  expect(getThreadDraft(THREAD)).toBe('更新前没发出的草稿');
});

it('discards an owner-bound snapshot instead of leaking it to a different owner', () => {
  observeApiSessionOwner('owner-b');
  const restored = restoreDesktopRestartSnapshot(snapshot({ ownerUserId: 'owner-a' }), { window });
  expect(restored).toMatchObject({ threadId: THREAD, draftRestored: false, navigated: false, queueNotice: '' });
  // Not even the route of another user's draft is applied.
  expect(window.location.pathname).toBe('/');
  expect(getThreadDraft(THREAD)).toBe('');
  expect(hasPendingThreadDraft(THREAD)).toBe(false);
});

it('fails closed on an owner-bound snapshot while the owner is still unknown', () => {
  observeApiSessionOwner(null);
  const restored = restoreDesktopRestartSnapshot(snapshot({ ownerUserId: 'owner-a' }), { window });
  expect(restored.draftRestored).toBe(false);
  expect(window.location.pathname).toBe('/');
  expect(hasPendingThreadDraft(THREAD)).toBe(false);
});

it('never overwrites a draft already persisted in the same owner scope', () => {
  observeApiSessionOwner('owner-a');
  syncDraftToStorage(THREAD, '已落盘的新草稿');
  const restored = restoreDesktopRestartSnapshot(snapshot({ ownerUserId: 'owner-a' }), { window });
  expect(restored.draftRestored).toBe(false);
  expect(getThreadDraft(THREAD)).toBe('已落盘的新草稿');
});

it('never overwrites a newer draft or re-sends the queue, and reports the queue as kept', () => {
  syncDraftToStorage(THREAD, '重启后更新的草稿');
  const restored = restoreDesktopRestartSnapshot(snapshot(), { window });
  expect(restored.draftRestored).toBe(false);
  expect(getThreadDraft(THREAD)).toBe('重启后更新的草稿');
  expect(restored.queueNotice).toContain('3 条');
});

it('does not invent a queue notice without queued work', () => {
  const restored = restoreDesktopRestartSnapshot(snapshot({ queue: null, draft: null }), { window });
  expect(restored.queueNotice).toBe('');
});

it('counts an active invocation even when it has already left the persisted queue', () => {
  useChatStore.getState().setThreadHasActiveInvocation(THREAD, true);
  expect(captureCurrentDesktopRestartSnapshot(THREAD)?.queue).toEqual({ pending: 0, running: 1 });
  useChatStore.getState().setThreadHasActiveInvocation(THREAD, false);
});
