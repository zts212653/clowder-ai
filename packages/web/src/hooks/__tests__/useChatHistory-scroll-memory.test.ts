// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadChatHistoryAdmissionProvider } from '@/components/thread-chat/ThreadChatRuntimeProvider';
import type { ChatMessage, ThreadState } from '@/stores/chat-types';
import { useChatStore } from '@/stores/chatStore';
import { apiFetch } from '@/utils/api-client';
import { CHAT_LAYOUT_CHANGED_EVENT } from '@/utils/chat-layout-change';
import { readChatScrollState, saveChatScrollState } from '@/utils/chat-scroll-memory';
import {
  captureMessageScrollAnchor,
  captureMessageScrollAnchorForRichBlock,
  MESSAGE_VIEWPORT_MOUNTED_EVENT,
  MOUNT_DEFERRED_MESSAGE_EVENT,
} from '@/utils/scrollToMessage';
import { __resetPendingTeleportForTest, setPendingTeleport } from '@/utils/teleport';
import { useChatHistory } from '../useChatHistory';

vi.mock('@/utils/api-client', () => ({
  apiFetch: vi.fn(),
}));

let capturedHook: ReturnType<typeof useChatHistory> | null = null;

function HookProbe({ threadId }: { threadId: string }) {
  capturedHook = useChatHistory(threadId);
  return React.createElement(
    'div',
    { ref: capturedHook.scrollContainerRef, onClickCapture: capturedHook.handleReadingIntent },
    React.createElement('div', { ref: capturedHook.messagesEndRef }),
  );
}

function HookHost({ threadId }: { threadId: string }) {
  return React.createElement(ThreadChatHistoryAdmissionProvider, null, React.createElement(HookProbe, { threadId }));
}

/** Mirrors ChatContainer: the store follows the route in a parent layout effect, after the history owner's own. */
function RouteSyncedHookHost({ threadId }: { threadId: string }) {
  React.useLayoutEffect(() => {
    useChatStore.getState().setCurrentThread(threadId);
  }, [threadId]);
  return React.createElement(HookHost, { threadId });
}

function makeMsg(id: string, timestamp: number): ChatMessage {
  return { id, type: 'assistant', catId: 'opus', content: id, timestamp };
}

function makeThreadState(messages: ChatMessage[]): ThreadState {
  return {
    messages,
    isLoading: false,
    isLoadingHistory: false,
    hasMore: false,
    hasActiveInvocation: false,
    activeInvocations: {},
    intentMode: null,
    targetCats: [],
    catStatuses: {},
    catStatusDetails: {},
    catInvocations: {},
    unreadCount: 0,
    hasUserMention: false,
    lastActivity: Date.now(),
    queue: [],
    queueFull: false,
    workspaceWorktreeId: null,
    workspaceOpenTabs: [],
    workspaceOpenFilePath: null,
    workspaceOpenFileLine: null,
  };
}

function defineMutableNumberProp(target: object, key: string, initial: number) {
  let current = initial;
  Object.defineProperty(target, key, {
    configurable: true,
    get: () => current,
    set: (next: number) => {
      current = next;
    },
  });
  return {
    get: () => current,
    set: (next: number) => {
      current = next;
    },
  };
}

describe('useChatHistory scroll memory (#27)', () => {
  let container: HTMLDivElement;
  let root: Root;
  const apiFetchMock = vi.mocked(apiFetch);
  const rafCallbacks = new Map<number, FrameRequestCallback>();
  let nextRafId = 1;
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancelRaf = globalThis.cancelAnimationFrame;

  beforeAll(() => {
    (globalThis as { React?: typeof React }).React = React;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterAll(() => {
    delete (globalThis as { React?: typeof React }).React;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  beforeEach(() => {
    capturedHook = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    rafCallbacks.clear();
    nextRafId = 1;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      rafCallbacks.delete(id);
    }) as typeof cancelAnimationFrame;

    apiFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ messages: [], tasks: [], hasMore: false }),
    } as Response);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    apiFetchMock.mockReset();
    __resetPendingTeleportForTest();
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancelRaf;
  });

  function flushAnimationFrames(time = 16) {
    const callbacks = [...rafCallbacks.values()];
    rafCallbacks.clear();
    for (const cb of callbacks) cb(time);
  }

  function cancelInitialRestoreWithWheel(scrollEl: HTMLElement, deltaY: number) {
    act(() => scrollEl.dispatchEvent(new WheelEvent('wheel', { deltaY })));
    rafCallbacks.clear();
  }

  function appendMessageBoundary(
    scrollEl: HTMLElement,
    messageId: string,
    rect: () => Pick<DOMRect, 'top' | 'bottom'>,
  ) {
    const boundary = document.createElement('div');
    boundary.dataset.messageViewportId = messageId;
    boundary.getBoundingClientRect = () => rect() as DOMRect;
    const message = document.createElement('div');
    message.dataset.messageId = messageId;
    boundary.appendChild(message);
    scrollEl.appendChild(boundary);
    return boundary;
  }

  it('does not overwrite the departing reading anchor with the incoming empty DOM', async () => {
    const threadA = 'thread-departure-empty-a';
    const threadB = 'thread-departure-empty-b';
    const aMessages = [makeMsg('reading-message', 1)];
    const bMessages = [makeMsg('other-message', 2)];
    useChatStore.setState({
      currentThreadId: threadA,
      messages: aMessages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadA]: makeThreadState(aMessages), [threadB]: makeThreadState(bMessages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId: threadA })));
    const el = capturedHook!.scrollContainerRef.current!;
    const top = defineMutableNumberProp(el, 'scrollTop', 200);
    const height = defineMutableNumberProp(el, 'scrollHeight', 1200);
    defineMutableNumberProp(el, 'clientHeight', 600);
    el.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    const boundary = appendMessageBoundary(el, 'reading-message', () => ({ top: 80, bottom: 300 }));
    cancelInitialRestoreWithWheel(el, -1);
    act(() => capturedHook?.handleScroll());

    // ThreadChatSurface projects the incoming thread before the parent's passive
    // setCurrentThread effect. Its DOM is empty when useChatHistory sees old store truth.
    boundary.remove();
    top.set(0);
    height.set(600);
    await act(async () => root.render(React.createElement(HookHost, { threadId: threadB })));
    act(() => useChatStore.getState().setCurrentThread(threadB));
    await act(async () => root.render(React.createElement(HookHost, { threadId: threadA })));
    height.set(1200);
    appendMessageBoundary(el, 'reading-message', () => ({
      top: 280 - top.get(),
      bottom: 500 - top.get(),
    }));
    act(() => useChatStore.getState().setCurrentThread(threadA));
    act(() => flushAnimationFrames());
    expect(top.get()).toBe(200);
  });

  it('places an incoming cached timeline before its first animation frame', async () => {
    const threadA = 'thread-first-paint-a';
    const threadB = 'thread-first-paint-b';
    const aMessages = [makeMsg('first-paint-a', 1)];
    const bMessages = [makeMsg('first-paint-b', 2)];
    useChatStore.setState({
      currentThreadId: threadA,
      messages: aMessages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: {
        [threadA]: makeThreadState(aMessages),
        [threadB]: makeThreadState(bMessages),
      },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId: threadA })));
    const el = capturedHook!.scrollContainerRef.current!;
    const top = defineMutableNumberProp(el, 'scrollTop', 300);
    defineMutableNumberProp(el, 'clientHeight', 600);
    defineMutableNumberProp(el, 'scrollHeight', 1800);
    cancelInitialRestoreWithWheel(el, -1);

    await act(async () => {
      useChatStore.getState().setCurrentThread(threadB);
      root.render(React.createElement(HookHost, { threadId: threadB }));
    });

    // The outgoing offset points into the new timeline's deferred placeholders.
    // Waiting for RAF would expose them for the first paint of the new thread.
    expect(top.get()).toBe(1200);
  });

  it('keeps a still-pending incoming restore on the bottom before paint when its content grows', async () => {
    const connected = new Set<{ callback: ResizeObserverCallback; instance: ResizeObserver }>();
    const originalObserver = window.ResizeObserver;
    Object.assign(window, {
      ResizeObserver: class implements ResizeObserver {
        private readonly entry: { callback: ResizeObserverCallback; instance: ResizeObserver };
        constructor(callback: ResizeObserverCallback) {
          this.entry = { callback, instance: this };
        }
        observe() {
          connected.add(this.entry);
        }
        unobserve() {}
        disconnect() {
          connected.delete(this.entry);
        }
      },
    });
    try {
      const threadA = 'thread-pending-restore-resize-a';
      const threadB = 'thread-pending-restore-resize-b';
      const aMessages = [makeMsg('pending-resize-a', 1)];
      const bMessages = [makeMsg('pending-resize-b1', 2), makeMsg('pending-resize-b2', 3)];
      useChatStore.setState({
        currentThreadId: threadA,
        messages: aMessages,
        hasMore: false,
        isLoadingHistory: false,
        isOfflineSnapshot: false,
        threadStates: {
          [threadA]: makeThreadState(aMessages),
          // Unread cached history is revalidated against the server on switch.
          [threadB]: { ...makeThreadState(bMessages), unreadCount: 1 },
        },
      });
      await act(async () => root.render(React.createElement(RouteSyncedHookHost, { threadId: threadA })));
      const el = capturedHook?.scrollContainerRef.current;
      if (!el) throw new Error('Missing chat scroll container');
      const top = defineMutableNumberProp(el, 'scrollTop', 300);
      defineMutableNumberProp(el, 'clientHeight', 600);
      const height = defineMutableNumberProp(el, 'scrollHeight', 1800);
      cancelInitialRestoreWithWheel(el, -1);

      // The authoritative page never arrives here, so B's revalidation stays in flight.
      apiFetchMock.mockClear();
      apiFetchMock.mockReturnValue(new Promise<Response>(() => {}));
      await act(async () => root.render(React.createElement(RouteSyncedHookHost, { threadId: threadB })));
      act(() => flushAnimationFrames());

      // The cached timeline is on the bottom of the layout known so far, and its
      // restore keeps ownership until the fresh history page revalidates it.
      expect(top.get()).toBe(1200);
      expect(useChatStore.getState().isLoadingHistory).toBe(true);
      expect(
        apiFetchMock.mock.calls.some(([url]) => String(url).includes(`threadId=${encodeURIComponent(threadB)}`)),
      ).toBe(true);

      // Rows entering the viewport lay out at their real height in the same frame,
      // and the browser reports it through ResizeObserver right before painting.
      height.set(3337);
      act(() => {
        for (const observer of connected) observer.callback([], observer.instance);
      });

      // Deferring this to the next animation frame paints one frame 1537px above the bottom.
      expect(top.get()).toBe(2737);
      act(() => flushAnimationFrames());
      expect(top.get()).toBe(2737);
      expect(readChatScrollState(threadB)).toMatchObject({ anchor: 'bottom' });
    } finally {
      Object.assign(window, { ResizeObserver: originalObserver });
    }
  });

  it('retries saved offset restore until the remounted thread becomes scrollable again', async () => {
    const threadA = 'thread-scroll-a';
    const threadB = 'thread-scroll-b';
    const aMessages = [makeMsg('a1', 1), makeMsg('a2', 2), makeMsg('a3', 3)];
    const bMessages = [makeMsg('b1', 4)];

    useChatStore.setState({
      currentThreadId: threadA,
      messages: aMessages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: {
        [threadA]: makeThreadState(aMessages),
        [threadB]: makeThreadState(bMessages),
      },
    });

    await act(async () => {
      root.render(React.createElement(HookHost, { threadId: threadA }));
    });

    const firstScrollEl = capturedHook!.scrollContainerRef.current!;
    const firstTop = defineMutableNumberProp(firstScrollEl, 'scrollTop', 0);
    defineMutableNumberProp(firstScrollEl, 'clientHeight', 600);
    defineMutableNumberProp(firstScrollEl, 'scrollHeight', 971);

    // Ignore the mount-time bottom-anchor restore; this test is about the saved offset path.
    cancelInitialRestoreWithWheel(firstScrollEl, -1);

    firstTop.set(200);
    act(() => {
      capturedHook?.handleScroll();
    });

    act(() => {
      root.unmount();
    });
    container.remove();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    useChatStore.setState({
      currentThreadId: threadB,
      messages: bMessages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: {
        [threadA]: makeThreadState(aMessages),
        [threadB]: makeThreadState(bMessages),
      },
    });

    await act(async () => {
      root.render(React.createElement(HookHost, { threadId: threadA }));
    });

    const remountScrollEl = capturedHook!.scrollContainerRef.current!;
    const remountTop = defineMutableNumberProp(remountScrollEl, 'scrollTop', 0);
    defineMutableNumberProp(remountScrollEl, 'clientHeight', 600);
    const remountHeight = defineMutableNumberProp(remountScrollEl, 'scrollHeight', 600);

    act(() => {
      useChatStore.getState().setCurrentThread(threadA);
    });

    // Layout is still too short during the first restore attempt.
    expect(rafCallbacks.size).toBeGreaterThan(0);

    remountHeight.set(971);
    act(() => {
      flushAnimationFrames();
    });

    expect(remountTop.get()).toBe(200);
  });

  it('keeps the same message-relative position while deferred predecessors change height', async () => {
    const threadA = 'thread-message-anchor-a';
    const threadB = 'thread-message-anchor-b';
    const aMessages = [makeMsg('anchor-message', 1), makeMsg('tail-message', 2)];
    const bMessages = [makeMsg('other-message', 3)];

    useChatStore.setState({
      currentThreadId: threadA,
      messages: aMessages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: {
        [threadA]: makeThreadState(aMessages),
        [threadB]: makeThreadState(bMessages),
      },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId: threadA })));

    const firstScrollEl = capturedHook!.scrollContainerRef.current!;
    const firstTop = defineMutableNumberProp(firstScrollEl, 'scrollTop', 200);
    defineMutableNumberProp(firstScrollEl, 'clientHeight', 600);
    defineMutableNumberProp(firstScrollEl, 'scrollHeight', 1000);
    firstScrollEl.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    appendMessageBoundary(firstScrollEl, 'anchor-message', () => ({ top: 80, bottom: 260 }));
    cancelInitialRestoreWithWheel(firstScrollEl, -1);
    act(() => capturedHook?.handleScroll());

    act(() => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useChatStore.setState({
      currentThreadId: threadB,
      messages: bMessages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: {
        [threadA]: makeThreadState(aMessages),
        [threadB]: makeThreadState(bMessages),
      },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId: threadA })));

    const restoredEl = capturedHook!.scrollContainerRef.current!;
    const restoredTop = defineMutableNumberProp(restoredEl, 'scrollTop', 0);
    defineMutableNumberProp(restoredEl, 'clientHeight', 600);
    const restoredHeight = defineMutableNumberProp(restoredEl, 'scrollHeight', 1200);
    restoredEl.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    let anchorContentTop = 580;
    appendMessageBoundary(restoredEl, 'anchor-message', () => ({
      top: 100 + anchorContentTop - restoredTop.get(),
      bottom: 280 + anchorContentTop - restoredTop.get(),
    }));

    act(() => useChatStore.getState().setCurrentThread(threadA));
    act(() => flushAnimationFrames());
    expect(restoredTop.get()).toBe(600);

    anchorContentTop = 780;
    restoredHeight.set(1400);
    act(() => {
      window.dispatchEvent(new CustomEvent(MESSAGE_VIEWPORT_MOUNTED_EVENT, { detail: { messageId: 'predecessor' } }));
      flushAnimationFrames();
    });

    expect(restoredTop.get()).toBe(800);
    expect(100 + anchorContentTop - restoredTop.get()).toBe(80);
    firstTop.set(200);
  });

  it('lands on the next survivor when Back history no longer contains the anchor', async () => {
    const threadA = 'thread-missing-anchor-a';
    const threadB = 'thread-missing-anchor-b';
    const aMessages = [makeMsg('missing-anchor', 1)];
    const bMessages = [makeMsg('other-message', 2)];
    useChatStore.setState({
      currentThreadId: threadA,
      messages: aMessages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: {
        [threadA]: makeThreadState(aMessages),
        [threadB]: makeThreadState(bMessages),
      },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId: threadA })));

    const firstScrollEl = capturedHook!.scrollContainerRef.current!;
    const firstTop = defineMutableNumberProp(firstScrollEl, 'scrollTop', 200);
    defineMutableNumberProp(firstScrollEl, 'clientHeight', 600);
    defineMutableNumberProp(firstScrollEl, 'scrollHeight', 1000);
    firstScrollEl.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    appendMessageBoundary(firstScrollEl, 'missing-anchor', () => ({ top: 80, bottom: 260 }));
    cancelInitialRestoreWithWheel(firstScrollEl, -1);
    act(() => capturedHook?.handleScroll());

    act(() => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useChatStore.setState({
      currentThreadId: threadB,
      messages: bMessages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: {
        [threadA]: makeThreadState([makeMsg('replacement-message', 1)]),
        [threadB]: makeThreadState(bMessages),
      },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId: threadA })));

    const restoredEl = capturedHook!.scrollContainerRef.current!;
    const restoredTop = defineMutableNumberProp(restoredEl, 'scrollTop', 75);
    defineMutableNumberProp(restoredEl, 'clientHeight', 600);
    defineMutableNumberProp(restoredEl, 'scrollHeight', 1000);
    restoredEl.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    appendMessageBoundary(restoredEl, 'replacement-message', () => ({
      top: 400 - restoredTop.get(),
      bottom: 600 - restoredTop.get(),
    }));
    act(() => useChatStore.getState().setCurrentThread(threadA));
    act(() => flushAnimationFrames());

    expect(restoredTop.get()).toBe(320);
    expect(readChatScrollState(threadA)).toMatchObject({ messageAnchor: { messageId: 'replacement-message' } });
    act(() => flushAnimationFrames());
    expect(rafCallbacks.size).toBe(0);
    expect(restoredTop.get()).toBe(320);
    firstTop.set(200);
  });

  it('ignores a stale message-anchor correction after switching threads', async () => {
    const threadA = 'thread-stale-anchor-a';
    const threadB = 'thread-stale-anchor-b';
    const aMessages = [makeMsg('anchor-message', 1)];
    const bMessages = [makeMsg('other-message', 2)];
    useChatStore.setState({
      currentThreadId: threadA,
      messages: aMessages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: {
        [threadA]: makeThreadState(aMessages),
        [threadB]: makeThreadState(bMessages),
      },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId: threadA })));

    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 200);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    defineMutableNumberProp(scrollEl, 'scrollHeight', 1000);
    scrollEl.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    appendMessageBoundary(scrollEl, 'anchor-message', () => ({ top: 80, bottom: 260 }));
    cancelInitialRestoreWithWheel(scrollEl, -1);
    act(() => capturedHook?.handleScroll());
    act(() => {
      window.dispatchEvent(new CustomEvent(MESSAGE_VIEWPORT_MOUNTED_EVENT, { detail: { messageId: 'predecessor' } }));
    });
    const staleCorrection = [...rafCallbacks.values()][0];
    expect(staleCorrection).toBeDefined();

    await act(async () => {
      useChatStore.getState().setCurrentThread(threadB);
      root.render(React.createElement(HookHost, { threadId: threadB }));
      await Promise.resolve();
    });
    scrollTop.set(75);
    act(() => staleCorrection?.(32));

    expect(scrollTop.get()).toBe(75);
  });

  it('lets user input preempt a queued message-anchor layout correction', async () => {
    const threadId = 'thread-message-anchor-input';
    const messages = [makeMsg('anchor-message', 1)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));

    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 200);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    defineMutableNumberProp(scrollEl, 'scrollHeight', 1200);
    scrollEl.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    appendMessageBoundary(scrollEl, 'anchor-message', () => ({ top: 80, bottom: 260 }));
    cancelInitialRestoreWithWheel(scrollEl, -1);
    act(() => capturedHook?.handleScroll());

    act(() => {
      window.dispatchEvent(new CustomEvent(MESSAGE_VIEWPORT_MOUNTED_EVENT, { detail: { messageId: 'predecessor' } }));
    });
    expect(rafCallbacks.size).toBeGreaterThan(0);

    act(() => {
      scrollEl.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }));
      scrollTop.set(360);
      capturedHook?.handleScroll();
      flushAnimationFrames();
    });

    expect(scrollTop.get()).toBe(360);
  });

  it('does not let a deferred mount correction cancel explicit message navigation', async () => {
    const threadId = 'thread-explicit-navigation-priority';
    const targetId = 'deferred-navigation-target';
    const messages = [makeMsg(targetId, 1)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    setPendingTeleport({ threadId, messageId: targetId });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));

    const scrollEl = capturedHook!.scrollContainerRef.current!;
    defineMutableNumberProp(scrollEl, 'scrollTop', 0);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    defineMutableNumberProp(scrollEl, 'scrollHeight', 1200);
    const boundary = document.createElement('div');
    boundary.dataset.messageViewportId = targetId;
    boundary.dataset.deferredMessageId = targetId;
    const mountRequested = vi.fn();
    boundary.addEventListener(MOUNT_DEFERRED_MESSAGE_EVENT, mountRequested);
    scrollEl.appendChild(boundary);

    act(() => flushAnimationFrames());
    expect(mountRequested).toHaveBeenCalledOnce();

    const target = document.createElement('div');
    target.dataset.messageId = targetId;
    target.scrollIntoView = vi.fn();
    delete boundary.dataset.deferredMessageId;
    boundary.appendChild(target);
    act(() => {
      window.dispatchEvent(new CustomEvent(MESSAGE_VIEWPORT_MOUNTED_EVENT, { detail: { messageId: targetId } }));
      flushAnimationFrames();
    });

    expect(target.scrollIntoView).toHaveBeenCalledOnce();
  });

  it('keeps the navigated message anchored while deferred predecessors mount', async () => {
    const threadId = 'thread-navigation-anchor-settle';
    const targetId = 'navigation-anchor-target';
    const messages = [makeMsg(targetId, 1)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    setPendingTeleport({ threadId, messageId: targetId });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));

    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 0);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    const scrollHeight = defineMutableNumberProp(scrollEl, 'scrollHeight', 1200);
    scrollEl.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    let targetContentTop = 650;
    const boundary = appendMessageBoundary(scrollEl, targetId, () => ({
      top: 100 + targetContentTop - scrollTop.get(),
      bottom: 280 + targetContentTop - scrollTop.get(),
    }));
    const target = boundary.querySelector<HTMLElement>('[data-message-id]');
    if (!target) throw new Error('expected mounted navigation target');
    target.scrollIntoView = vi.fn();

    act(() => {
      flushAnimationFrames();
      scrollTop.set(200);
      capturedHook?.handleScroll();
      flushAnimationFrames();
      scrollTop.set(450);
      capturedHook?.handleScroll();
      flushAnimationFrames();
      scrollTop.set(600);
      capturedHook?.handleScroll();
      flushAnimationFrames();
      flushAnimationFrames();
      flushAnimationFrames();
    });
    expect(target.scrollIntoView).toHaveBeenCalledOnce();
    expect(boundary.getBoundingClientRect().top).toBe(150);

    targetContentTop += 200;
    scrollHeight.set(1400);
    act(() => {
      window.dispatchEvent(new CustomEvent(MESSAGE_VIEWPORT_MOUNTED_EVENT, { detail: { messageId: 'predecessor' } }));
      flushAnimationFrames();
    });

    expect(scrollTop.get()).toBe(800);
    expect(boundary.getBoundingClientRect().top).toBe(150);
  });

  it('does not auto-scroll on append when the user is reading above the bottom', async () => {
    const threadId = 'thread-append-offset';
    const messages = [makeMsg('m1', 1), makeMsg('m2', 2)];

    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: {
        [threadId]: makeThreadState(messages),
      },
    });

    await act(async () => {
      root.render(React.createElement(HookHost, { threadId }));
    });

    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 200);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    defineMutableNumberProp(scrollEl, 'scrollHeight', 1000);
    const endEl = capturedHook!.messagesEndRef.current!;
    endEl.scrollIntoView = vi.fn(() => {
      scrollTop.set(400);
    });

    cancelInitialRestoreWithWheel(scrollEl, -1);

    act(() => {
      capturedHook?.handleScroll();
    });

    act(() => {
      useChatStore.setState({
        messages: [...messages, makeMsg('m3', 3)],
      });
    });

    expect(endEl.scrollIntoView).not.toHaveBeenCalled();
    expect(scrollTop.get()).toBe(200);
  });

  it('keeps auto-following appended messages when the user was already at bottom', async () => {
    const threadId = 'thread-append-bottom';
    const messages = [makeMsg('m1', 1), makeMsg('m2', 2)];

    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: {
        [threadId]: makeThreadState(messages),
      },
    });

    await act(async () => {
      root.render(React.createElement(HookHost, { threadId }));
    });

    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 400);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    defineMutableNumberProp(scrollEl, 'scrollHeight', 1000);
    const endEl = capturedHook!.messagesEndRef.current!;
    endEl.scrollIntoView = vi.fn(() => {
      scrollTop.set(500);
    });

    cancelInitialRestoreWithWheel(scrollEl, 1);

    act(() => {
      capturedHook?.handleScroll();
    });

    act(() => {
      useChatStore.setState({
        messages: [...messages, makeMsg('m3', 3)],
      });
    });

    expect(endEl.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth' });
    expect(scrollTop.get()).toBe(500);
  });

  it('re-pins the bottom when an existing processing message moves in presentation order', async () => {
    const threadId = 'thread-reorder-bottom';
    const messages = [makeMsg('early', 1_000), makeMsg('moving', 3_000)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));

    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 400);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    const scrollHeight = defineMutableNumberProp(scrollEl, 'scrollHeight', 1_000);
    cancelInitialRestoreWithWheel(scrollEl, 1);
    act(() => capturedHook?.handleScroll());

    scrollHeight.set(1_200);
    act(() => {
      useChatStore.getState().patchMessage('moving', { timelineOrderAt: 500 });
    });

    expect(scrollTop.get()).toBe(600);
  });

  it('keeps the viewed message at the same viewport offset when presentation order changes', async () => {
    const threadId = 'thread-reorder-message-anchor';
    const messages = [makeMsg('viewed', 1_000), makeMsg('other', 2_000)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));

    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 200);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    defineMutableNumberProp(scrollEl, 'scrollHeight', 1_200);
    scrollEl.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    let viewedContentTop = 250;
    appendMessageBoundary(scrollEl, 'viewed', () => ({
      top: 100 + viewedContentTop - scrollTop.get(),
      bottom: 280 + viewedContentTop - scrollTop.get(),
    }));
    cancelInitialRestoreWithWheel(scrollEl, -1);
    act(() => capturedHook?.handleScroll());

    viewedContentTop = 450;
    act(() => {
      useChatStore.getState().patchMessage('viewed', { timelineOrderAt: 3_000 });
    });

    expect(scrollTop.get()).toBe(400);
    expect(100 + viewedContentTop - scrollTop.get()).toBe(150);
  });

  it.each([
    'layout',
    'stream',
  ] as const)('does not rewind native reading pixels before the scroll event when %s updates an offset reader', async (source) => {
    const threadId = `thread-offset-native-pixels-${source}`;
    const messages = [makeMsg('viewed', 1), makeMsg('other', 2)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));
    const el = capturedHook!.scrollContainerRef.current!;
    const top = defineMutableNumberProp(el, 'scrollTop', 200);
    defineMutableNumberProp(el, 'clientHeight', 600);
    defineMutableNumberProp(el, 'scrollHeight', 1200);
    el.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    appendMessageBoundary(el, 'viewed', () => ({ top: 350 - top.get(), bottom: 650 - top.get() }));
    cancelInitialRestoreWithWheel(el, -1);
    act(() => capturedHook!.handleScroll());
    expect(readChatScrollState(threadId)?.anchor).toBe('offset');

    act(() => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -32 }));
      // Compositor pixels arrive before React receives the native scroll event.
      top.set(168);
      if (source === 'layout') {
        window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
        flushAnimationFrames();
      } else {
        useChatStore.getState().patchMessage('other', { content: 'an unrelated live update' });
      }
    });
    expect(top.get()).toBe(168);
    act(() => {
      capturedHook!.handleScroll();
      el.dispatchEvent(new Event('scrollend'));
      window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
      flushAnimationFrames();
    });
    expect(top.get()).toBe(168);
    expect(readChatScrollState(threadId)).toMatchObject({ top: 168, anchor: 'offset' });
  });

  it.each([
    ['bottom', -32, 'before-observation'],
    ['offset', -32, 'before-observation'],
    ['offset', 32, 'before-observation'],
    ['bottom', -32, 'before-pixels'],
    ['offset', -32, 'before-pixels'],
    ['offset', 32, 'before-pixels'],
    ['bottom', -32, 'between-frames'],
    ['offset', -32, 'between-frames'],
    ['offset', 32, 'between-frames'],
  ] as const)('records native scrolling from %s (delta=%s, scrollend=%s)', async (anchor, delta, timing) => {
    const threadId = `thread-scrollend-${anchor}-${delta}-${timing}`;
    const messages = [makeMsg('viewed', 1), makeMsg('other', 2)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));
    const el = capturedHook!.scrollContainerRef.current!;
    const top = defineMutableNumberProp(el, 'scrollTop', 600);
    defineMutableNumberProp(el, 'clientHeight', 600);
    defineMutableNumberProp(el, 'scrollHeight', 1200);
    el.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    appendMessageBoundary(el, 'viewed', () => ({ top: 350 - top.get(), bottom: 1250 - top.get() }));
    capturedHook!.messagesEndRef.current!.scrollIntoView = () => top.set(600);
    cancelInitialRestoreWithWheel(el, -1);
    if (anchor === 'offset') {
      top.set(200);
      act(() => capturedHook!.handleScroll());
    }
    const destination = top.get() + delta;
    act(() => {
      if (timing === 'between-frames') {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: delta < 0 ? 'PageUp' : 'PageDown' }));
        top.set(destination - delta / 2);
        capturedHook!.handleScroll();
        el.dispatchEvent(new Event('scrollend'));
        flushAnimationFrames();
      } else {
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: delta }));
        if (timing === 'before-pixels') el.dispatchEvent(new Event('scrollend'));
      }
      top.set(destination);
      if (timing === 'before-observation') el.dispatchEvent(new Event('scrollend'));
      capturedHook!.handleScroll();
      window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
      flushAnimationFrames();
    });
    expect(top.get()).toBe(destination);
    expect(readChatScrollState(threadId)).toMatchObject({
      top: destination,
      anchor: 'offset',
      messageAnchor: { messageId: 'viewed', viewportOffsetPx: 350 - destination - 100 },
    });
  });

  it.each([
    ['bottom', -1],
    ['offset', -1],
    ['offset', 1],
  ] as const)('keeps a held scrollbar through delayed movement and a paused drag from %s (direction=%s)', async (anchor, direction) => {
    const threadId = `thread-held-pointer-${anchor}-${direction}`;
    const messages = [makeMsg('viewed', 1), makeMsg('other', 2)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));
    const el = capturedHook!.scrollContainerRef.current!;
    const top = defineMutableNumberProp(el, 'scrollTop', 600);
    defineMutableNumberProp(el, 'clientHeight', 600);
    defineMutableNumberProp(el, 'scrollHeight', 1600);
    el.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    let contentTop = 350;
    appendMessageBoundary(el, 'viewed', () => ({ top: contentTop - top.get(), bottom: contentTop + 1000 - top.get() }));
    capturedHook!.messagesEndRef.current!.scrollIntoView = () => top.set(1000);
    cancelInitialRestoreWithWheel(el, -1);
    top.set(anchor === 'bottom' ? 1000 : 300);
    act(() => capturedHook!.handleScroll());
    const start = top.get();
    act(() => {
      el.dispatchEvent(new Event('pointerdown'));
      for (let frame = 0; frame < 3; frame++) flushAnimationFrames();
    });
    // Native scrollbar dragging need not deliver pointermove to the page, and
    // may emit scrollend while the thumb is still held during a pause.
    for (const distance of [60, 120, 180]) {
      act(() => {
        top.set(start + direction * distance);
        capturedHook!.handleScroll();
        el.dispatchEvent(new Event('scrollend'));
        for (let frame = 0; frame < 3; frame++) flushAnimationFrames();
        window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
        flushAnimationFrames();
      });
      expect(top.get()).toBe(start + direction * distance);
    }
    act(() => {
      // A native drag can leave its last scroll pixels unchanged while skipped
      // row geometry settles. Release must capture the view the reader sees.
      contentTop += 80;
      // Release outside the viewport must also hand layout back to the owner.
      window.dispatchEvent(new Event('pointerup'));
      for (let frame = 0; frame < 3; frame++) flushAnimationFrames();
      expect(top.get()).toBe(start + direction * 180);
      contentTop += 40;
      capturedHook!.handleScroll();
      window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
      flushAnimationFrames();
    });
    expect(top.get()).toBe(start + direction * 180 + 40);
    expect(readChatScrollState(threadId)?.anchor).toBe('offset');
  });

  it.each([-32, 32])('releases an input that moved and returned to its starting point (delta=%s)', async (delta) => {
    const threadId = `thread-input-roundtrip-${delta}`;
    const messages = [makeMsg('viewed', 1), makeMsg('other', 2)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));
    const el = capturedHook!.scrollContainerRef.current!;
    const top = defineMutableNumberProp(el, 'scrollTop', 200);
    defineMutableNumberProp(el, 'clientHeight', 600);
    defineMutableNumberProp(el, 'scrollHeight', 1200);
    el.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    let contentTop = 350;
    appendMessageBoundary(el, 'viewed', () => ({ top: contentTop - top.get(), bottom: contentTop + 800 - top.get() }));
    cancelInitialRestoreWithWheel(el, -1);
    act(() => {
      capturedHook!.handleScroll();
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: delta }));
      top.set(200 + delta);
      capturedHook!.handleScroll();
      flushAnimationFrames();
      top.set(200);
      capturedHook!.handleScroll();
      el.dispatchEvent(new Event('scrollend'));
      for (let frame = 0; frame < 3; frame++) flushAnimationFrames();
      contentTop += 40;
      // A layout-driven scroll observation must preserve the settled message
      // anchor, rather than recapture it under an input that should have ended.
      capturedHook!.handleScroll();
      window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
      flushAnimationFrames();
    });
    expect(top.get()).toBe(240);
  });

  it('keeps a real small upward gesture inside the near-bottom band through the next live update', async () => {
    const threadId = 'thread-near-bottom-native-reading';
    const messages = [makeMsg('viewed', 1), makeMsg('other', 2)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));
    const el = capturedHook!.scrollContainerRef.current!;
    const top = defineMutableNumberProp(el, 'scrollTop', 400);
    defineMutableNumberProp(el, 'clientHeight', 600);
    defineMutableNumberProp(el, 'scrollHeight', 1000);
    el.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    appendMessageBoundary(el, 'viewed', () => ({ top: 300 - top.get(), bottom: 1100 - top.get() }));
    cancelInitialRestoreWithWheel(el, 1);
    act(() => capturedHook!.handleScroll());
    expect(readChatScrollState(threadId)?.anchor).toBe('bottom');
    act(() => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -2 }));
      top.set(398);
      capturedHook!.handleScroll();
      el.dispatchEvent(new Event('scrollend'));
      useChatStore.getState().patchMessage('other', { content: 'next live update' });
    });
    expect(top.get()).toBe(398);
    expect(readChatScrollState(threadId)).toMatchObject({ top: 398, anchor: 'offset' });
  });

  it.each([
    'layout',
    'stream',
    'append',
  ] as const)('does not follow bottom when %s arrives before an upward wheel moves the scrollport', async (source) => {
    const threadId = `thread-upward-wheel-before-pixels-${source}`;
    const messages = [makeMsg('m1', 1), makeMsg('m2', 2)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));
    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 400);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    const scrollHeight = defineMutableNumberProp(scrollEl, 'scrollHeight', 1000);
    const endEl = capturedHook!.messagesEndRef.current!;
    endEl.scrollIntoView = vi.fn();
    cancelInitialRestoreWithWheel(scrollEl, 1);
    act(() => capturedHook?.handleScroll());
    expect(readChatScrollState(threadId)?.anchor).toBe('bottom');

    // The browser can deliver an earlier layout scroll/scrollend after wheel
    // but before compositor movement. Neither event consumes that new input.
    act(() => {
      scrollEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -32 }));
      scrollHeight.set(1003);
      capturedHook?.handleScroll();
      scrollEl.dispatchEvent(new Event('scrollend'));
      scrollHeight.set(1400);
      if (source === 'layout') window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
      else if (source === 'stream') {
        useChatStore.getState().patchMessage('m2', { content: 'Streaming output grows before scroll dispatch' });
      } else useChatStore.setState({ messages: [...messages, makeMsg('m3', 3)] });
      flushAnimationFrames();
    });
    expect(endEl.scrollIntoView).not.toHaveBeenCalled();
    expect(scrollTop.get()).toBe(400);
    act(() => {
      scrollTop.set(368);
      capturedHook?.handleScroll();
      scrollEl.dispatchEvent(new Event('scrollend'));
    });
    expect(readChatScrollState(threadId)?.anchor).toBe('offset');
    act(() => {
      window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
      flushAnimationFrames();
    });
    expect(endEl.scrollIntoView).not.toHaveBeenCalled();
    expect(scrollTop.get()).toBe(368);
  });

  it.each([
    true,
    false,
  ])('does not mistake a shrinking bottom clamp for native upward movement (moves=%s)', async (moves) => {
    const threadId = `thread-shrinking-bottom-${moves}`;
    const messages = [makeMsg('m1', 1), makeMsg('m2', 2)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));
    const el = capturedHook!.scrollContainerRef.current!;
    const top = defineMutableNumberProp(el, 'scrollTop', 9975);
    defineMutableNumberProp(el, 'clientHeight', 771);
    const height = defineMutableNumberProp(el, 'scrollHeight', 10746);
    const endEl = capturedHook!.messagesEndRef.current!;
    endEl.scrollIntoView = vi.fn();
    cancelInitialRestoreWithWheel(el, 1);
    act(() => {
      capturedHook?.handleScroll();
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -403 }));
      // The closing card shrinks first; the browser clamps the old bottom by5px.
      height.set(10741);
      top.set(9970);
      capturedHook?.handleScroll();
      el.dispatchEvent(new Event('scrollend'));
      flushAnimationFrames();
    });
    if (moves) {
      act(() => {
        height.set(10730);
        top.set(9567);
        capturedHook?.handleScroll();
        el.dispatchEvent(new Event('scrollend'));
      });
      expect(readChatScrollState(threadId)?.anchor).toBe('offset');
      act(() => {
        height.set(10723);
        window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
        flushAnimationFrames();
      });
      expect(top.get()).toBe(9567);
      expect(endEl.scrollIntoView).not.toHaveBeenCalled();
    } else {
      // A consumed wheel has no movement beyond the clamp and must still expire.
      act(() => flushAnimationFrames());
      act(() => {
        height.set(11000);
        useChatStore.setState({ messages: [...messages, makeMsg('m3', 3)] });
      });
      expect(top.get()).toBe(10229);
      expect(endEl.scrollIntoView).toHaveBeenCalledTimes(1);
      expect(readChatScrollState(threadId)?.anchor).toBe('bottom');
    }
  });

  it.each([
    -32,
    32,
    'pointerup',
    'pointercancel',
    'blur',
  ] as const)('retires consumed or released input (input=%s)', async (input) => {
    const threadId = `thread-consumed-input-${input}`;
    const messages = [makeMsg('m1', 1), makeMsg('m2', 2)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));
    const el = capturedHook!.scrollContainerRef.current!;
    const top = defineMutableNumberProp(el, 'scrollTop', 400);
    defineMutableNumberProp(el, 'clientHeight', 600);
    const height = defineMutableNumberProp(el, 'scrollHeight', 1000);
    const endEl = capturedHook!.messagesEndRef.current!;
    endEl.scrollIntoView = vi.fn(() => top.set(height.get() - el.clientHeight));
    cancelInitialRestoreWithWheel(el, 1);
    act(() => {
      capturedHook?.handleScroll();
      el.dispatchEvent(
        typeof input === 'number' ? new WheelEvent('wheel', { deltaY: input }) : new Event('pointerdown'),
      );
      if (typeof input !== 'number') window.dispatchEvent(new Event(input));
      capturedHook?.handleScroll();
      el.dispatchEvent(new Event('scrollend'));
      // A nested scroller consumes the wheel; the outer viewport never moves.
      flushAnimationFrames();
      flushAnimationFrames();
    });
    expect(top.get()).toBe(400);
    expect(endEl.scrollIntoView).not.toHaveBeenCalled();
    act(() => {
      height.set(1200);
      useChatStore.setState({ messages: [...messages, makeMsg('m3', 3)] });
    });
    expect(top.get()).toBe(600);
    expect(endEl.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(readChatScrollState(threadId)?.anchor).toBe('bottom');
    act(() => {
      height.set(1400);
      window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
      flushAnimationFrames();
    });
    expect(top.get()).toBe(800);
    expect(readChatScrollState(threadId)?.top).toBe(800);
  });

  it('does not hold upward intent when the scrollport cannot move upward', async () => {
    const threadId = 'thread-upward-wheel-no-scroll-range';
    const messages = [makeMsg('m1', 1), makeMsg('m2', 2)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));
    const el = capturedHook!.scrollContainerRef.current!;
    defineMutableNumberProp(el, 'scrollTop', 0);
    defineMutableNumberProp(el, 'clientHeight', 600);
    const height = defineMutableNumberProp(el, 'scrollHeight', 500);
    const endEl = capturedHook!.messagesEndRef.current!;
    endEl.scrollIntoView = vi.fn();
    cancelInitialRestoreWithWheel(el, -32);
    act(() => {
      capturedHook?.handleScroll();
      height.set(1200);
      useChatStore.setState({ messages: [...messages, makeMsg('m3', 3)] });
    });
    expect(endEl.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(readChatScrollState(threadId)?.anchor).toBe('bottom');
  });

  it('leaves bottom follow after repeated small user scroll-up inputs', async () => {
    const threadId = 'thread-small-user-scrolls';
    const messages = [makeMsg('m1', 1), makeMsg('m2', 2)];

    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: {
        [threadId]: makeThreadState(messages),
      },
    });

    await act(async () => {
      root.render(React.createElement(HookHost, { threadId }));
    });

    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 400);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    const scrollHeight = defineMutableNumberProp(scrollEl, 'scrollHeight', 1000);
    const endEl = capturedHook!.messagesEndRef.current!;
    endEl.scrollIntoView = vi.fn();

    cancelInitialRestoreWithWheel(scrollEl, 1);
    act(() => {
      capturedHook?.handleScroll();
    });

    scrollHeight.set(1400);
    for (const top of [398, 396, 394, 392, 390]) {
      act(() => {
        scrollEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -2 }));
        scrollTop.set(top);
        capturedHook?.handleScroll();
      });
    }

    act(() => {
      useChatStore.setState({
        messages: [...messages, makeMsg('m3', 3)],
      });
    });

    expect(endEl.scrollIntoView).not.toHaveBeenCalled();
  });

  it('keeps bottom follow across a layout-driven upward scroll correction', async () => {
    const threadId = 'thread-layout-upward-correction';
    const messages = [makeMsg('m1', 1), makeMsg('m2', 2)];

    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: {
        [threadId]: makeThreadState(messages),
      },
    });

    await act(async () => {
      root.render(React.createElement(HookHost, { threadId }));
    });

    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 500);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    const scrollHeight = defineMutableNumberProp(scrollEl, 'scrollHeight', 1100);
    const endEl = capturedHook!.messagesEndRef.current!;
    endEl.scrollIntoView = vi.fn();

    cancelInitialRestoreWithWheel(scrollEl, 1);
    act(() => {
      capturedHook?.handleScroll();
    });

    scrollHeight.set(1400);
    scrollTop.set(450);
    act(() => {
      capturedHook?.handleScroll();
    });

    act(() => {
      useChatStore.setState({
        messages: [...messages, makeMsg('m3', 3)],
      });
    });

    expect(endEl.scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('keeps following when smooth-scroll intermediate frames fire scroll events (clowder-ai#1234)', async () => {
    const threadId = 'thread-append-smooth-frames';
    const messages = [makeMsg('m1', 1), makeMsg('m2', 2)];

    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: {
        [threadId]: makeThreadState(messages),
      },
    });

    await act(async () => {
      root.render(React.createElement(HookHost, { threadId }));
    });

    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 400);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    const scrollHeight = defineMutableNumberProp(scrollEl, 'scrollHeight', 1000);
    const endEl = capturedHook!.messagesEndRef.current!;
    const scrollIntoView = vi.fn();
    endEl.scrollIntoView = scrollIntoView;

    cancelInitialRestoreWithWheel(scrollEl, 1);

    act(() => {
      capturedHook?.handleScroll();
    });

    scrollHeight.set(1600);
    act(() => {
      useChatStore.setState({
        messages: [...messages, makeMsg('m3', 3)],
      });
    });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    scrollTop.set(500);
    act(() => {
      capturedHook?.handleScroll();
    });

    act(() => {
      useChatStore.setState({
        messages: [...messages, makeMsg('m3', 3), makeMsg('m4', 4)],
      });
    });
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
  });

  it('keeps bottom anchor on layout-change events when the user is pinned to bottom', async () => {
    const threadId = 'thread-layout-bottom';
    const messages = [makeMsg('m1', 1), makeMsg('m2', 2)];

    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: {
        [threadId]: makeThreadState(messages),
      },
    });

    await act(async () => {
      root.render(React.createElement(HookHost, { threadId }));
    });

    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 400);
    const clientHeight = defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    defineMutableNumberProp(scrollEl, 'scrollHeight', 1000);
    const endEl = capturedHook!.messagesEndRef.current!;
    endEl.scrollIntoView = vi.fn(() => {
      scrollTop.set(460);
    });

    cancelInitialRestoreWithWheel(scrollEl, 1);

    act(() => {
      capturedHook?.handleScroll();
    });

    clientHeight.set(540);
    act(() => {
      window.dispatchEvent(new Event('catcafe:chat-layout-changed'));
      flushAnimationFrames();
    });

    expect(endEl.scrollIntoView).toHaveBeenCalledWith({ behavior: 'auto' });
    expect(scrollTop.get()).toBe(460);
    act(() => {
      window.dispatchEvent(new Event('catcafe:chat-layout-changed'));
      flushAnimationFrames();
    });
    expect(endEl.scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('turns a widget disclosure into an offset anchor instead of following the old bottom anchor', async () => {
    const threadId = 'thread-layout-widget-disclosure';
    const messages = [makeMsg('m1', 1), makeMsg('m2', 2)];

    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });

    await act(async () => {
      root.render(React.createElement(HookHost, { threadId }));
    });

    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 400);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    defineMutableNumberProp(scrollEl, 'scrollHeight', 1000);
    const endEl = capturedHook!.messagesEndRef.current!;
    endEl.scrollIntoView = vi.fn(() => scrollTop.set(460));
    cancelInitialRestoreWithWheel(scrollEl, 1);

    act(() => capturedHook?.handleScroll());

    scrollEl.getBoundingClientRect = () => ({ top: 300, bottom: 900 }) as DOMRect;
    let anchorTop = 340;
    const anchor = document.createElement('div');
    anchor.dataset.messageViewportId = 'm2';
    anchor.getBoundingClientRect = () => ({ top: anchorTop, bottom: anchorTop + 200 }) as DOMRect;
    scrollEl.appendChild(anchor);
    anchorTop = 380;

    act(() => {
      window.dispatchEvent(
        new CustomEvent(CHAT_LAYOUT_CHANGED_EVENT, {
          detail: { viewportAnchor: { element: anchor, viewportTop: 340, fallbackScrollTop: 400 } },
        }),
      );
    });

    expect(scrollTop.get()).toBe(440);
    expect(endEl.scrollIntoView).not.toHaveBeenCalled();
    expect(readChatScrollState(threadId)).toMatchObject({
      anchor: 'offset',
      messageAnchor: { messageId: 'm2', timelineOrderAt: 2 },
    });

    act(() => {
      window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
      flushAnimationFrames();
    });
    expect(endEl.scrollIntoView).not.toHaveBeenCalled();
  });

  it('keeps a deliberately expanded card in view instead of re-pinning bottom', async () => {
    const threadId = 'thread-reading-disclosure';
    const messages = [makeMsg('reading', 1)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));

    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 400);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    const scrollHeight = defineMutableNumberProp(scrollEl, 'scrollHeight', 1000);
    scrollEl.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    const boundary = appendMessageBoundary(scrollEl, 'reading', () => ({ top: 200, bottom: 680 }));
    const button = document.createElement('button');
    button.dataset.readingDisclosure = '';
    button.getBoundingClientRect = () => ({ top: 300, bottom: 340 }) as DOMRect;
    boundary.firstElementChild?.append(button);
    const endEl = capturedHook!.messagesEndRef.current!;
    endEl.scrollIntoView = vi.fn(() => scrollTop.set(600));
    cancelInitialRestoreWithWheel(scrollEl, 1);
    act(() => capturedHook?.handleScroll());

    act(() => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    scrollHeight.set(1200);
    act(() => {
      window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
      flushAnimationFrames();
    });

    expect(scrollTop.get()).toBe(400);
    expect(endEl.scrollIntoView).not.toHaveBeenCalled();
  });

  it('uses the viewed anchor once when a newly admitted card inserts above it', async () => {
    const threadId = 'thread-admitted-above-reader';
    const messages = [makeMsg('viewed', 10), makeMsg('tail', 20)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));
    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 300);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    defineMutableNumberProp(scrollEl, 'scrollHeight', 1000);
    scrollEl.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    let contentTop = 500;
    appendMessageBoundary(scrollEl, 'viewed', () => ({
      top: contentTop - scrollTop.get(),
      bottom: contentTop + 300 - scrollTop.get(),
    }));
    cancelInitialRestoreWithWheel(scrollEl, -1);
    act(() => capturedHook?.handleScroll());

    contentTop += 150;
    act(() => useChatStore.setState({ messages: [makeMsg('new', 5), ...messages] }));
    expect(scrollTop.get()).toBe(450);
    expect(contentTop - scrollTop.get()).toBe(200);
  });

  it('does not hijack scroll on layout-change events when the user is reading above the bottom', async () => {
    const threadId = 'thread-layout-offset';
    const messages = [makeMsg('m1', 1), makeMsg('m2', 2)];

    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: {
        [threadId]: makeThreadState(messages),
      },
    });

    await act(async () => {
      root.render(React.createElement(HookHost, { threadId }));
    });

    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 200);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    defineMutableNumberProp(scrollEl, 'scrollHeight', 1000);
    const endEl = capturedHook!.messagesEndRef.current!;
    endEl.scrollIntoView = vi.fn(() => {
      scrollTop.set(460);
    });

    cancelInitialRestoreWithWheel(scrollEl, -1);

    act(() => {
      capturedHook?.handleScroll();
    });

    act(() => {
      window.dispatchEvent(new Event('catcafe:chat-layout-changed'));
      flushAnimationFrames();
    });

    expect(endEl.scrollIntoView).not.toHaveBeenCalled();
    expect(scrollTop.get()).toBe(200);
  });

  it('makes explicit jump-to-latest own the anchor before deferred rows mount', async () => {
    const threadId = 'thread-latest-button-race';
    const messages = [makeMsg('anchor-message', 1), makeMsg('tail-message', 2)];

    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });

    await act(async () => root.render(React.createElement(HookHost, { threadId })));

    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 200);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    defineMutableNumberProp(scrollEl, 'scrollHeight', 1200);
    scrollEl.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    appendMessageBoundary(scrollEl, 'anchor-message', () => ({
      top: 80 + 200 - scrollTop.get(),
      bottom: 260 + 200 - scrollTop.get(),
    }));

    cancelInitialRestoreWithWheel(scrollEl, -1);
    act(() => capturedHook?.handleScroll());

    const endEl = capturedHook!.messagesEndRef.current!;
    endEl.scrollIntoView = vi.fn((options?: ScrollIntoViewOptions) => {
      scrollTop.set(options?.behavior === 'smooth' ? 350 : 600);
    });

    expect(capturedHook?.jumpToLatest).toBeTypeOf('function');
    act(() => capturedHook?.jumpToLatest());
    expect(scrollTop.get()).toBe(350);

    act(() => capturedHook?.handleScroll());
    act(() => {
      window.dispatchEvent(new CustomEvent(MESSAGE_VIEWPORT_MOUNTED_EVENT, { detail: { messageId: 'older-row' } }));
      flushAnimationFrames();
    });

    expect(scrollTop.get()).toBe(600);
    expect(endEl.scrollIntoView).toHaveBeenNthCalledWith(1, { behavior: 'smooth' });
    expect(endEl.scrollIntoView).toHaveBeenNthCalledWith(2, { behavior: 'auto' });
  });
  it('keeps smooth wheel to bottom after reading re-enters bottom follow', async () => {
    const threadId = 'thread-multi-frame-bottom';
    const messages = [makeMsg('m1', 1), makeMsg('m2', 2)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => {
      root.render(React.createElement(HookHost, { threadId }));
    });
    const scrollEl = capturedHook!.scrollContainerRef.current!;
    const scrollTop = defineMutableNumberProp(scrollEl, 'scrollTop', 100);
    defineMutableNumberProp(scrollEl, 'clientHeight', 600);
    defineMutableNumberProp(scrollEl, 'scrollHeight', 1000);
    const endEl = capturedHook!.messagesEndRef.current!;
    endEl.scrollIntoView = vi.fn();

    // user reads above the bottom
    cancelInitialRestoreWithWheel(scrollEl, -1);
    act(() => capturedHook?.handleScroll());
    // one wheel-down tick, browser animates over several frames
    act(() => scrollEl.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 })));
    scrollTop.set(250);
    act(() => capturedHook?.handleScroll());
    scrollTop.set(400); // reached bottom on a later animation frame, no new input
    act(() => capturedHook?.handleScroll());

    act(() => {
      useChatStore.setState({ messages: [...messages, makeMsg('m3', 3)] });
    });
    expect(endEl.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth' });
  });

  it.each([
    'layout',
    'stream',
  ] as const)('does not cancel native End scrolling when %s reflows an already-recorded frame', async (source) => {
    const threadId = `thread-end-correction-frame-${source}`;
    const messages = [makeMsg('m1', 1), makeMsg('m2', 2)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));
    const el = capturedHook!.scrollContainerRef.current!;
    const top = defineMutableNumberProp(el, 'scrollTop', 100);
    defineMutableNumberProp(el, 'clientHeight', 600);
    defineMutableNumberProp(el, 'scrollHeight', 1500);
    el.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    let contentTop = 200;
    appendMessageBoundary(el, 'm1', () => ({ top: contentTop - top.get(), bottom: contentTop + 800 - top.get() }));
    cancelInitialRestoreWithWheel(el, -1);
    act(() => capturedHook?.handleScroll());

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'End' }));
      top.set(250); // Native scrolling updates the viewport without calling the JS setter.
      capturedHook?.handleScroll();
      window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
      top.set(450); // Another native frame arrives before the queued correction.
      capturedHook?.handleScroll();
    });
    const writes = vi.spyOn(el, 'scrollTop', 'set');
    act(() => flushAnimationFrames());

    expect(top.get()).toBe(450);
    // Even assigning the current coordinate interrupts an ongoing native scroll.
    expect(writes).not.toHaveBeenCalled();
    expect(readChatScrollState(threadId)?.top).toBe(450);

    // The last native frame is already saved, but the gesture is still in flight.
    // A deferred row above shrinks; re-anchoring now would abort the browser's End animation.
    contentTop -= 80;
    act(() => {
      if (source === 'layout') window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
      else useChatStore.getState().patchMessage('m2', { content: 'deferred content is now measured' });
      flushAnimationFrames();
    });
    expect(top.get()).toBe(450);
    expect(writes).not.toHaveBeenCalled();

    // A native scroll observation records the new geometry. Once the gesture ends,
    // later layout changes must again preserve the reader's position.
    act(() => {
      capturedHook?.handleScroll();
      el.dispatchEvent(new Event('scrollend'));
    });
    contentTop += 40;
    act(() => {
      window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
      flushAnimationFrames();
      expect(writes).not.toHaveBeenCalled();
      // A queued end is provisional until two native frames remain quiet.
      flushAnimationFrames();
    });
    expect(top.get()).toBe(490);
    expect(writes).toHaveBeenCalledOnce();
  });

  // 小团团审 #7517 第四至六轮（守望猫补内层与切走再回来）：主人手动收起折叠（外层回执折叠或内层「更正前」）后，
  // 布局校正既不重新打开它，也不拿被藏段落的零坐标把页面滚走；切走再回来仍收着；回复还在写时点开的回执留在视野里。
  it.each([
    'keyboard',
    'pointer',
  ])('closing memory fold after navigating to its card stays closed during layout correction (%s)', async (kind) => {
    const threadId = 'thread-memory-fold-close';
    const messages = [makeMsg('reply', 1)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));
    const el = capturedHook!.scrollContainerRef.current!;
    defineMutableNumberProp(el, 'scrollTop', 200);
    defineMutableNumberProp(el, 'clientHeight', 600);
    defineMutableNumberProp(el, 'scrollHeight', 1200);
    el.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    const boundary = appendMessageBoundary(el, 'reply', () => ({ top: 180, bottom: 650 }));
    boundary.firstElementChild!.innerHTML =
      '<details data-memo-fold open><summary>记忆</summary><div data-message-id="receipt"><div data-rich-block-id="block"><p>Read receipt</p></div></div></details>';
    const fold = boundary.querySelector('details')!;
    const card = boundary.querySelector<HTMLElement>('[data-rich-block-id]')!;
    card.getBoundingClientRect = () =>
      ({ top: fold.open ? 300 : 0, bottom: fold.open ? 320 : 0, height: fold.open ? 20 : 0 }) as DOMRect;
    const paragraph = boundary.querySelector('p')!;
    paragraph.getBoundingClientRect = () =>
      ({ top: fold.open ? 300 : 0, bottom: fold.open ? 320 : 0, height: fold.open ? 20 : 0 }) as DOMRect;
    cancelInitialRestoreWithWheel(el, -1);
    await act(async () => {
      for (let i = 0; i < 8; i++) {
        flushAnimationFrames();
        await Promise.resolve();
      }
    });
    const priorReading = captureMessageScrollAnchorForRichBlock(el, card);
    expect(priorReading).toMatchObject({ messageId: 'reply', richBlockId: 'block', richBlockViewportOffsetPx: 200 });
    saveChatScrollState(threadId, { top: 200, anchor: 'offset', messageAnchor: priorReading });
    if (kind === 'pointer')
      act(() => {
        boundary
          .querySelector('summary')!
          .dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientY: 200 }));
        window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientY: 200 }));
      });
    act(() => {
      boundary.querySelector('summary')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(fold.open).toBe(false);
    const beforeLayout = el.scrollTop;
    act(() => {
      window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
      flushAnimationFrames();
    });
    expect(fold.open).toBe(false);
    expect(el.scrollTop).toBe(beforeLayout);
  });

  it.each([
    'keyboard',
    'pointer',
  ])('closing nested old-content disclosure stays closed during layout correction (%s)', async (kind) => {
    const threadId = `thread-memory-fold-inner-${kind}`;
    const messages = [makeMsg('reply', 1)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));
    const el = capturedHook!.scrollContainerRef.current!;
    defineMutableNumberProp(el, 'scrollTop', 200);
    defineMutableNumberProp(el, 'clientHeight', 600);
    defineMutableNumberProp(el, 'scrollHeight', 1200);
    el.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    const boundary = appendMessageBoundary(el, 'reply', () => ({ top: 180, bottom: 650 }));
    boundary.firstElementChild!.innerHTML =
      '<details data-memo-fold open><summary>记忆</summary><div data-message-id="receipt"><div data-rich-block-id="block"><details data-before-correction open><summary>更正前</summary><p>Read previous content</p></details></div></div></details>';
    const outer = boundary.querySelector<HTMLDetailsElement>('[data-memo-fold]')!;
    const inner = boundary.querySelector<HTMLDetailsElement>('[data-before-correction]')!;
    const paragraph = inner.querySelector('p')!;
    paragraph.getBoundingClientRect = () =>
      ({
        top: outer.open && inner.open ? 300 : 0,
        bottom: outer.open && inner.open ? 320 : 0,
        height: outer.open && inner.open ? 20 : 0,
      }) as DOMRect;
    cancelInitialRestoreWithWheel(el, -1);
    await act(async () => {
      for (let i = 0; i < 8; i++) {
        flushAnimationFrames();
        await Promise.resolve();
      }
    });
    const priorReading = captureMessageScrollAnchor(el);
    expect(priorReading).toMatchObject({
      messageId: 'reply',
      blockFingerprint: 'p:Read previous content',
      blockViewportOffsetPx: 200,
    });
    saveChatScrollState(threadId, { top: 200, anchor: 'offset', messageAnchor: priorReading });
    const summary = inner.querySelector('summary')!;
    if (kind === 'pointer')
      act(() => {
        summary.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientY: 200 }));
        window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientY: 200 }));
      });
    act(() => {
      summary.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(inner.open).toBe(false);
    const beforeLayout = el.scrollTop;
    act(() => {
      window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
      flushAnimationFrames();
    });
    expect(inner.open).toBe(false);
    expect(el.scrollTop).toBe(beforeLayout);
  });

  // 小团团审 #7517 第五轮：主人在底部、回复还在写时点开回执，回复在回执上方继续增长，打开的回执要留在视野里
  // （点折叠标题不改阅读锚点，底部跟随照旧）。
  it('keeps the just-opened receipt in view as the streaming reply above grows', async () => {
    const threadId = 'thread-memory-fold-stream-bottom';
    const messages = [makeMsg('reply', 1)];
    useChatStore.setState({
      currentThreadId: threadId,
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));
    const el = capturedHook!.scrollContainerRef.current!;
    const top = defineMutableNumberProp(el, 'scrollTop', 1400);
    defineMutableNumberProp(el, 'clientHeight', 600);
    const height = defineMutableNumberProp(el, 'scrollHeight', 2000);
    el.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    let added = 0;
    const boundary = appendMessageBoundary(el, 'reply', () => ({
      top: 1580 - top.get(),
      bottom: 2050 + added - top.get(),
    }));
    boundary.firstElementChild!.innerHTML =
      '<p>streaming body</p><details data-memo-fold><summary>记忆</summary><div>receipt</div></details>';
    const summary = boundary.querySelector('summary')!;
    summary.getBoundingClientRect = () =>
      ({ top: 1700 + added - top.get(), bottom: 1720 + added - top.get(), height: 20 }) as DOMRect;
    capturedHook!.messagesEndRef.current!.scrollIntoView = vi.fn(() => top.set(height.get() - 600));
    cancelInitialRestoreWithWheel(el, 1);
    await act(async () => {
      for (let i = 0; i < 8; i++) {
        flushAnimationFrames();
        await Promise.resolve();
      }
    });
    saveChatScrollState(threadId, { top: 1400, anchor: 'bottom' });
    act(() => summary.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(boundary.querySelector('details')!.open).toBe(true);
    expect(summary.getBoundingClientRect().top).toBe(300);
    added = 600;
    height.set(2600);
    act(() => {
      window.dispatchEvent(new Event(CHAT_LAYOUT_CHANGED_EVENT));
      flushAnimationFrames();
    });
    expect(summary.getBoundingClientRect().top).toBeLessThan(el.getBoundingClientRect().bottom);
  });

  // 回访时阅读位置在一个收起的回执折叠里：回访恢复打开它再对齐（布局校正和核对不打开，见上面收起的两条）。
  it('keeps a manually closed fold closed after visiting another thread and returning', async () => {
    const threadA = 'thread-close-revisit-a',
      threadB = 'thread-close-revisit-b';
    const a = [makeMsg('reply', 1)],
      b = [makeMsg('other', 2)];
    useChatStore.setState({
      currentThreadId: threadA,
      messages: a,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadA]: makeThreadState(a), [threadB]: makeThreadState(b) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId: threadA })));
    const el = capturedHook!.scrollContainerRef.current!;
    const top = defineMutableNumberProp(el, 'scrollTop', 200);
    defineMutableNumberProp(el, 'clientHeight', 600);
    defineMutableNumberProp(el, 'scrollHeight', 1200);
    el.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    let boundary = appendMessageBoundary(el, 'reply', () => ({ top: 180 - top.get(), bottom: 1180 - top.get() }));
    const addFold = (open: boolean) => {
      boundary.firstElementChild!.innerHTML = `<details data-memo-fold ${open ? 'open' : ''}><summary>记忆</summary><div data-message-id="receipt"><p>Read receipt</p></div></details>`;
      const fold = boundary.querySelector('details')!;
      boundary.querySelector('p')!.getBoundingClientRect = () =>
        fold.open
          ? ({ top: 500 - top.get(), bottom: 520 - top.get(), height: 20 } as DOMRect)
          : ({ top: 0, bottom: 0, height: 0 } as DOMRect);
      return fold;
    };
    const original = addFold(true);
    cancelInitialRestoreWithWheel(el, -1);
    await act(async () => {
      for (let i = 0; i < 8; i++) {
        flushAnimationFrames();
        await Promise.resolve();
      }
    });
    top.set(200);
    const anchor = captureMessageScrollAnchor(el);
    expect(anchor?.blockFingerprint).toBe('p:Read receipt');
    saveChatScrollState(threadA, { top: 200, anchor: 'offset', messageAnchor: anchor });
    act(() => original.querySelector('summary')!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(original.open).toBe(false);
    await act(async () => {
      useChatStore.getState().setCurrentThread(threadB);
      root.render(React.createElement(HookHost, { threadId: threadB }));
    });
    boundary.remove();
    await act(async () => root.render(React.createElement(HookHost, { threadId: threadA })));
    boundary = appendMessageBoundary(el, 'reply', () => ({ top: 180 - top.get(), bottom: 1180 - top.get() }));
    const revisited = addFold(false);
    act(() => useChatStore.getState().setCurrentThread(threadA));
    await act(async () => {
      for (let i = 0; i < 8; i++) {
        flushAnimationFrames();
        await Promise.resolve();
      }
    });
    expect(revisited.open).toBe(false);
  });
  // 回访时阅读位置在一个收起的回执折叠里：恢复不开关折叠（开合是主人的，经典界面按记下的状态画），
  // 被藏的段落量不到，就退回这条消息本身落位，不用零坐标写滚动位置。
  it('a revisit whose reading position sits in a closed receipt fold leaves it closed and lands on the message', async () => {
    const threadA = 'thread-memory-fold-revisit';
    const messages = [makeMsg('reply', 1)];
    useChatStore.setState({
      currentThreadId: 'thread-elsewhere',
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadA]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId: threadA })));
    const el = capturedHook!.scrollContainerRef.current!;
    const top = defineMutableNumberProp(el, 'scrollTop', 0);
    defineMutableNumberProp(el, 'clientHeight', 600);
    defineMutableNumberProp(el, 'scrollHeight', 1200);
    el.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    const boundary = appendMessageBoundary(el, 'reply', () => ({ top: 180 - top.get(), bottom: 1180 - top.get() }));
    boundary.firstElementChild!.innerHTML =
      '<details data-memo-fold><summary>记忆</summary><div data-message-id="receipt"><p>Read receipt</p></div></details>';
    const fold = boundary.querySelector('details')!;
    boundary.querySelector('p')!.getBoundingClientRect = () =>
      (fold.open
        ? { top: 500 - top.get(), bottom: 520 - top.get(), height: 20 }
        : { top: 0, bottom: 0, height: 0 }) as DOMRect;
    saveChatScrollState(threadA, {
      top: 200,
      anchor: 'offset',
      messageAnchor: {
        messageId: 'reply',
        viewportOffsetPx: -120,
        blockIndex: 0,
        blockFingerprint: 'p:Read receipt',
        blockViewportOffsetPx: 200,
      },
    });
    act(() => useChatStore.getState().setCurrentThread(threadA));
    await act(async () => {
      for (let i = 0; i < 8; i++) {
        flushAnimationFrames();
        await Promise.resolve();
      }
    });
    expect(fold.open).toBe(false);
    expect(top.get()).toBe(200);
  });

  // 小团团审 #7517 第七轮：回访恢复跑满全部帧也不打开主人收起的折叠（末帧只查卡片在不在）。
  it('a closed fold around a card anchor stays closed even after the entire restoration budget', async () => {
    const threadId = 'thread-review-closed-card';
    const messages = [makeMsg('reply', 1), makeMsg('receipt', 2)];
    useChatStore.setState({
      currentThreadId: 'thread-elsewhere',
      messages,
      hasMore: false,
      isLoadingHistory: false,
      threadStates: { [threadId]: makeThreadState(messages) },
    });
    await act(async () => root.render(React.createElement(HookHost, { threadId })));
    const el = capturedHook!.scrollContainerRef.current!;
    const top = defineMutableNumberProp(el, 'scrollTop', 0);
    defineMutableNumberProp(el, 'clientHeight', 600);
    defineMutableNumberProp(el, 'scrollHeight', 1200);
    el.getBoundingClientRect = () => ({ top: 100, bottom: 700 }) as DOMRect;
    const boundary = appendMessageBoundary(el, 'reply', () => ({ top: 180 - top.get(), bottom: 1180 - top.get() }));
    boundary.firstElementChild!.innerHTML =
      '<details data-memo-fold><summary>记忆</summary><div data-message-id="receipt"><div data-rich-block-id="block">card</div></div></details>';
    const fold = boundary.querySelector('details')!;
    const card = boundary.querySelector<HTMLElement>('[data-rich-block-id]')!;
    card.getBoundingClientRect = () =>
      (fold.open
        ? { top: 500 - top.get(), bottom: 520 - top.get(), height: 20 }
        : { top: 0, bottom: 0, height: 0 }) as DOMRect;
    fold.open = true;
    top.set(200);
    const savedAnchor = captureMessageScrollAnchorForRichBlock(el, card);
    expect(savedAnchor).toMatchObject({ messageId: 'reply', richBlockId: 'block', richBlockViewportOffsetPx: 200 });
    fold.open = false;
    top.set(0);
    saveChatScrollState(threadId, {
      top: 200,
      anchor: 'offset',
      messageAnchor: savedAnchor,
    });
    act(() => useChatStore.getState().setCurrentThread(threadId));
    await act(async () => {
      for (let i = 0; i < 120; i++) {
        flushAnimationFrames();
        await Promise.resolve();
      }
    });
    expect(fold.open).toBe(false);
  });
});
