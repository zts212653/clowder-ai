// @vitest-environment jsdom
import type { ProviderReviewSemanticEvent } from '@cat-cafe/shared';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadChatHistoryAdmissionProvider } from '@/components/thread-chat/ThreadChatRuntimeProvider';
import { useChatStore } from '@/stores/chatStore';
import { beginThreadRecovery } from '@/stores/thread-recovery';
import { apiFetch } from '@/utils/api-client';
import { __resetChatScrollMemoryForTest, saveChatScrollState } from '@/utils/chat-scroll-memory';
import { __resetPendingTeleportForTest, peekPendingTeleport, setPendingTeleport } from '@/utils/teleport';
import { useChatHistory } from '../useChatHistory';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));
vi.mock('@/utils/offline-store', () => ({
  loadThreadMessages: vi.fn().mockResolvedValue(null),
  saveThreadMessages: vi.fn().mockResolvedValue(undefined),
  loadThreadActiveState: vi.fn().mockResolvedValue(null),
  saveThreadActiveState: vi.fn().mockResolvedValue(undefined),
  loadThreadWorkspaceState: vi.fn().mockResolvedValue(null),
}));

let hook: ReturnType<typeof useChatHistory>;
function Probe({ threadId }: { threadId: string }) {
  hook = useChatHistory(threadId);
  return React.createElement('div', { ref: hook.scrollContainerRef });
}
function Host({ threadId }: { threadId: string }) {
  return React.createElement(ThreadChatHistoryAdmissionProvider, null, React.createElement(Probe, { threadId }));
}

/** A server transcript of `total` messages, oldest first: m0 is the very first message of the thread. */
function transcript(total: number) {
  return Array.from({ length: total }, (_, index) => ({
    id: `m${String(index).padStart(3, '0')}`,
    type: 'assistant' as const,
    catId: 'opus',
    content: `message ${index}`,
    timestamp: 1000 + index,
  }));
}
type ServerMessage = ReturnType<typeof transcript>[number] & { extra?: { semanticEvent: ProviderReviewSemanticEvent } };
function hiddenReviewTranscript(): ServerMessage[] {
  return transcript(81).map<ServerMessage>((message, index) =>
    index < 31
      ? {
          ...message,
          extra: {
            semanticEvent: {
              v: 1,
              id: `review-event-${message.id}`,
              kind: 'review',
              occurredAt: message.timestamp,
              reviewId: `review-${message.id}`,
              stage: 'started',
              summary: 'Native review started',
            },
          },
        }
      : message,
  );
}
const cursorOf = (message: ServerMessage) => `${message.timestamp}:${message.id}`;
function at(messages: readonly ServerMessage[], index: number): ServerMessage {
  const found = messages.at(index);
  if (!found) throw new Error(`No message at ${index}`);
  return found;
}

describe('history page cursor after a recovery read unloads older pages', () => {
  let root: Root;
  let container: HTMLElement;
  let server: ServerMessage[];
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;

  /** The history API: `before` pages end just under that cursor; no `before` is the latest page. */
  function serveHistory(limit = 50, recovered: readonly ServerMessage[] = []) {
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (!path.startsWith('/api/messages')) {
        return { ok: true, json: async () => ({ tasks: [], queue: [] }) } as Response;
      }
      const before = new URL(path, 'http://localhost').searchParams.get('before');
      const older = before
        ? server.filter((message) => {
            const separator = before.indexOf(':');
            const timestamp = Number(before.slice(0, separator));
            const id = before.slice(separator + 1);
            return (
              message.timestamp < timestamp || (message.timestamp === timestamp && message.id.localeCompare(id) < 0)
            );
          })
        : server;
      const page = older.slice(-limit);
      return {
        ok: true,
        json: async () => ({
          messages: before ? page : [...page, ...recovered],
          hasMore: older.length > page.length,
          historyPageCursor: page[0] ? cursorOf(page[0]) : null,
        }),
      } as Response;
    });
  }
  const beforeCursorsRequested = () =>
    vi
      .mocked(apiFetch)
      .mock.calls.map(([path]) => new URL(String(path), 'http://localhost').searchParams.get('before'))
      .filter((before): before is string => before !== null);

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    __resetChatScrollMemoryForTest();
    frames.clear();
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    useChatStore.setState({
      currentThreadId: 'default',
      messages: [],
      threadStates: {},
      isLoadingHistory: false,
      hasMore: false,
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.mocked(apiFetch).mockReset();
    __resetPendingTeleportForTest();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  function flushFrames(times = 4) {
    for (let n = 0; n < times; n++) {
      const callbacks = [...frames.values()];
      frames.clear();
      act(() => {
        for (const cb of callbacks) cb(16);
      });
    }
  }
  async function settle() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    flushFrames();
  }
  async function openThread(threadId: string) {
    useChatStore.getState().setCurrentThread(threadId);
    await act(async () => root.render(React.createElement(Host, { threadId })));
    await settle();
  }
  /** Leave the thread and come back with `unreadCount` set, so the return refreshes it with a replace read. */
  async function leaveAndReturn(threadId: string, options: { roomRecovery: boolean; beforeReturn?: () => void }) {
    act(() => root.unmount());
    root = createRoot(container);
    useChatStore.getState().setCurrentThread('elsewhere');
    expect(useChatStore.getState().threadStates[threadId]?.messages.length).toBeGreaterThan(0);
    useChatStore.setState((state) => {
      const cached = state.threadStates[threadId];
      if (!cached) throw new Error(`No cached state for ${threadId}`);
      return { threadStates: { ...state.threadStates, [threadId]: { ...cached, unreadCount: 1 } } };
    });
    if (options.roomRecovery) beginThreadRecovery(threadId);
    options.beforeReturn?.();
    await openThread(threadId);
  }
  function scrollToTop() {
    const el = hook.scrollContainerRef.current;
    if (!el) throw new Error('Missing chat viewport');
    Object.defineProperty(el, 'scrollTop', { configurable: true, value: 0, writable: true });
    act(() => hook.handleScroll());
  }

  it('pages up from the oldest loaded message, not from a first message the recovery read unloaded', async () => {
    const T = 'stale-cursor-recovery';
    // The thread was short and fully loaded: its first message m000 is the page boundary.
    server = transcript(5);
    serveHistory();
    await openThread(T);
    const first = at(server, 0);
    expect(
      useChatStore
        .getState()
        .getThreadState(T)
        .messages.map((message) => message.id),
    ).toContain(first.id);

    // The thread grows past one page while this page is away; the return runs a room recovery round.
    server = transcript(67);
    await leaveAndReturn(T, { roomRecovery: true });
    const loaded = useChatStore.getState().getThreadState(T).messages;
    const latestPage = server.slice(-50);
    expect(loaded.map((message) => message.id)).toEqual(latestPage.map((message) => message.id));

    scrollToTop();
    await settle();

    // The older pages (m000..m016) are fetched again from where the loaded page starts.
    expect(beforeCursorsRequested()).toEqual([cursorOf(at(latestPage, 0))]);
    expect(
      useChatStore
        .getState()
        .getThreadState(T)
        .messages.map((message) => message.id),
    ).toEqual(server.map((message) => message.id));
    expect(useChatStore.getState().getThreadState(T).hasMore).toBe(false);
  });

  it('keeps the deeper boundary when the replace read leaves the older loaded pages in place', async () => {
    const T = 'stale-cursor-retained';
    server = transcript(150);
    serveHistory();
    await openThread(T);
    scrollToTop();
    await settle();
    const first = at(server, 50);
    expect(hook.hasMore).toBe(true);

    // A genuinely unfinished older boundary survives a refresh of the latest page.
    server = transcript(167);
    await leaveAndReturn(T, { roomRecovery: false });
    const loaded = useChatStore
      .getState()
      .getThreadState(T)
      .messages.map((message) => message.id);
    expect(loaded).toContain(first.id);

    scrollToTop();
    await settle();

    // The boundary of what is loaded is still the first message; the replace read must not move it.
    expect(beforeCursorsRequested()).toEqual([cursorOf(at(server, 100)), cursorOf(first)]);
  });

  it.each([
    false,
    true,
  ])('pages the missing range when retained old rows do not connect to the new window; sparse recovered=%s', async (sparseRecovered) => {
    const T = `disjoint-cache-range-${sparseRecovered}`;
    server = transcript(5);
    serveHistory();
    await openThread(T);
    expect(hook.hasMore).toBe(false);
    server = transcript(67);
    // A sparse API recovery below its own page cursor does not join the two ranges.
    serveHistory(50, sparseRecovered ? [at(server, 0)] : []);
    await leaveAndReturn(T, { roomRecovery: false });
    const retained = useChatStore.getState().getThreadState(T);
    expect(retained.messages.some((message) => message.id === at(server, 0).id)).toBe(true);
    expect(retained.messages.some((message) => message.id === at(server, 10).id)).toBe(false);
    expect(retained.hasMore).toBe(true);
    scrollToTop();
    await settle();
    expect(beforeCursorsRequested()).toEqual([cursorOf(at(server, 17))]);
    expect(
      useChatStore
        .getState()
        .getThreadState(T)
        .messages.map((message) => message.id)
        .sort(),
    ).toEqual(server.map((message) => message.id));
    expect(hook.hasMore).toBe(false);
  });

  it('keeps exhausted history exhausted when a fresh latest page retains the already loaded oldest page', async () => {
    const T = 'retained-exhausted-history';
    server = transcript(81);
    serveHistory();
    await openThread(T);
    scrollToTop();
    await settle();
    const before = useChatStore.getState().getThreadState(T);
    expect(before.messages.map((message) => message.id).sort()).toEqual(server.map((message) => message.id));
    expect(before.hasMore).toBe(false);
    const olderReads = beforeCursorsRequested().length;

    // The refresh is only the latest page; the same, fully loaded older page survives the merge.
    await leaveAndReturn(T, { roomRecovery: false });
    const returned = useChatStore.getState().getThreadState(T);
    expect(returned.messages.map((message) => message.id).sort()).toEqual(server.map((message) => message.id));
    expect(returned.hasMore).toBe(false);
    expect(hook.hasMore).toBe(false);

    scrollToTop();
    await settle();
    expect(beforeCursorsRequested()).toHaveLength(olderReads);
  });

  it.each([
    'before',
    'during',
  ] as const)('does not let a realtime row delivered %s GET bridge an unread history gap', async (arrival) => {
    const T = `history-gap-realtime-${arrival}`;
    server = transcript(5);
    serveHistory();
    await openThread(T);
    expect(hook.hasMore).toBe(false);
    server = transcript(67);
    const live = at(server, 66);
    const serve = vi.mocked(apiFetch).getMockImplementation();
    if (!serve) throw new Error('Missing history implementation');
    let releaseLatest: (() => void) | undefined;
    const latest = new Promise<void>((resolve) => {
      releaseLatest = resolve;
    });
    let latestIssued = false;
    vi.mocked(apiFetch).mockImplementation(async (...args) => {
      const response = await serve(...args);
      if (String(args[0]).startsWith('/api/messages') && !latestIssued) {
        latestIssued = true;
        await latest;
      }
      return response;
    });
    await leaveAndReturn(T, {
      roomRecovery: false,
      beforeReturn: () => {
        if (arrival === 'before') useChatStore.getState().addMessageToThread(T, live);
      },
    });
    expect(latestIssued).toBe(true);
    if (arrival === 'during') act(() => useChatStore.getState().addMessageToThread(T, live));
    if (!releaseLatest) throw new Error('Missing held latest read');
    releaseLatest();
    await settle();
    const returned = useChatStore.getState().getThreadState(T);
    expect(returned.messages.map((message) => message.id).sort()).toEqual(
      [...server.slice(0, 5), ...server.slice(-50)].map((message) => message.id),
    );
    expect(returned.messages.some((message) => message.id === 'm010')).toBe(false);
    expect(returned.hasMore).toBe(true);
    scrollToTop();
    await settle();
    expect(beforeCursorsRequested()).toEqual([cursorOf(at(server, 17))]);
    expect(
      useChatStore
        .getState()
        .getThreadState(T)
        .messages.map((message) => message.id)
        .sort(),
    ).toEqual(server.map((message) => message.id));
    expect(hook.hasMore).toBe(false);
  });

  it('keeps exhaustion after reading an oldest page made entirely of suppressed review events', async () => {
    const T = 'exhausted-suppressed-oldest-page';
    server = hiddenReviewTranscript();
    serveHistory();
    await openThread(T);
    const visibleIds = server.slice(-50).map((message) => message.id);
    scrollToTop();
    await settle();
    expect(beforeCursorsRequested()).toEqual([cursorOf(at(server, 31))]);
    const exhausted = useChatStore.getState().getThreadState(T);
    expect(exhausted.messages.map((message) => message.id)).toEqual(visibleIds);
    expect(hook.hasMore).toBe(false);

    await leaveAndReturn(T, { roomRecovery: false });
    const returned = useChatStore.getState().getThreadState(T);
    expect(returned.messages.map((message) => message.id)).toEqual(visibleIds);
    expect(returned.hasMore).toBe(false);
    scrollToTop();
    await settle();
    expect(beforeCursorsRequested()).toEqual([cursorOf(at(server, 31))]);
  });

  it.each([
    'inside',
    'before',
  ] as const)('reopens the history boundary when recovery unloads a sparse row %s the exhausted range', async (placement) => {
    const T = `suppressed-range-sparse-body-recovery-${placement}`;
    server = hiddenReviewTranscript();
    serveHistory();
    await openThread(T);
    scrollToTop();
    await settle();
    expect(hook.hasMore).toBe(false);
    const boundary = cursorOf(at(server, 31));
    const restored: ServerMessage =
      placement === 'inside'
        ? at(transcript(81), 12)
        : {
            id: 'archive-import-before-old-boundary',
            type: 'assistant',
            catId: 'opus',
            content: 'Archived body imported with its original transcript timestamp',
            timestamp: 900,
          };
    if (placement === 'inside') server[12] = restored;
    else server.unshift(restored);
    // afterVisibility can recover a newly visible row below its normal page boundary.
    serveHistory(50, [restored]);
    await leaveAndReturn(T, { roomRecovery: false });
    expect(
      useChatStore
        .getState()
        .getThreadState(T)
        .messages.map((message) => message.id)
        .sort(),
    ).toEqual([restored, ...server.slice(-50)].map((message) => message.id));
    expect(hook.hasMore).toBe(false);
    serveHistory();
    await leaveAndReturn(T, { roomRecovery: true });
    const returned = useChatStore.getState().getThreadState(T);
    expect(returned.messages.map((message) => message.id)).toEqual(server.slice(-50).map((message) => message.id));
    expect(returned.hasMore).toBe(true);
    scrollToTop();
    await settle();
    expect(beforeCursorsRequested()).toEqual([boundary, boundary]);
    expect(
      useChatStore
        .getState()
        .getThreadState(T)
        .messages.map((message) => message.id)
        .sort(),
    ).toEqual([restored, ...server.slice(-50)].map((message) => message.id));
    expect(hook.hasMore).toBe(false);
  });

  it('uses the fresh boundary when recovery preserves only an older body written after GET', async () => {
    const T = 'recovery-late-old-body';
    server = transcript(81);
    serveHistory();
    await openThread(T);
    scrollToTop();
    await settle();
    expect(hook.hasMore).toBe(false);
    expect(useChatStore.getState().getThreadState(T).messages).toHaveLength(81);
    vi.mocked(apiFetch).mockClear();

    const serve = vi.mocked(apiFetch).getMockImplementation();
    if (!serve) throw new Error('Missing history implementation');
    let releaseLatest: (() => void) | undefined;
    let releaseOlder: (() => void) | undefined;
    const latest = new Promise<void>((resolve) => {
      releaseLatest = resolve;
    });
    const older = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    let latestIssued = false;
    vi.mocked(apiFetch).mockImplementation(async (...args) => {
      const response = await serve(...args);
      if (!String(args[0]).startsWith('/api/messages')) return response;
      const before = new URL(String(args[0]), 'http://localhost').searchParams.get('before');
      if (before) await older;
      else if (!latestIssued) {
        latestIssued = true;
        await latest;
      }
      return response;
    });
    await leaveAndReturn(T, { roomRecovery: true });
    expect(latestIssued).toBe(true);
    const changed = { ...at(server, 12), content: 'old body updated after this latest-page GET' };
    server[12] = changed;
    act(() => useChatStore.getState().patchThreadMessage(T, changed.id, { content: changed.content }));
    if (!releaseLatest || !releaseOlder) throw new Error('Missing held history reads');
    releaseLatest();
    await settle();
    const retained = useChatStore.getState().getThreadState(T);
    expect(retained.messages.map((message) => message.id).sort()).toEqual(
      [changed, ...server.slice(-50)].map((message) => message.id).sort(),
    );
    expect(retained.messages.find((message) => message.id === changed.id)?.content).toBe(changed.content);
    expect(retained.hasMore).toBe(true);
    scrollToTop();
    await settle();
    expect(beforeCursorsRequested()).toEqual([cursorOf(at(server, 31))]);
    releaseOlder();
    await settle();
    expect(
      useChatStore
        .getState()
        .getThreadState(T)
        .messages.map((message) => message.id)
        .sort(),
    ).toEqual(server.map((message) => message.id));
    expect(hook.hasMore).toBe(false);
  });

  it.each([
    false,
    true,
  ])('pages from the connected window for an unloaded teleport; recovery=%s', async (roomRecovery) => {
    const T = `stale-cursor-teleport-${roomRecovery}`;
    server = transcript(5);
    serveHistory();
    await openThread(T);

    server = transcript(67);
    const target = at(server, 10);
    await leaveAndReturn(T, {
      roomRecovery,
      beforeReturn: () => setPendingTeleport({ threadId: T, messageId: target.id }),
    });
    await settle();

    expect(beforeCursorsRequested()[0]).toBe(cursorOf(at(server.slice(-50), 0)));
    expect(
      useChatStore
        .getState()
        .getThreadState(T)
        .messages.map((message) => message.id),
    ).toContain(target.id);
    expect(peekPendingTeleport(T)).toBeNull();
  });

  it.each([
    false,
    true,
  ])('recovers an unloaded reading anchor from the connected window; recovery=%s', async (roomRecovery) => {
    const T = `stale-cursor-reading-anchor-${roomRecovery}`;
    server = transcript(5);
    serveHistory();
    await openThread(T);

    server = transcript(67);
    const anchor = at(server, 10);
    await leaveAndReturn(T, {
      roomRecovery,
      beforeReturn: () =>
        saveChatScrollState(T, {
          top: 400,
          anchor: 'offset',
          messageAnchor: { messageId: anchor.id, viewportOffsetPx: -20, timelineOrderAt: anchor.timestamp },
        }),
    });
    await settle();

    expect(beforeCursorsRequested()[0]).toBe(cursorOf(at(server.slice(-50), 0)));
    expect(
      useChatStore
        .getState()
        .getThreadState(T)
        .messages.map((message) => message.id),
    ).toContain(anchor.id);
  });
});
