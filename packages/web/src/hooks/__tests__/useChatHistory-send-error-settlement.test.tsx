// @vitest-environment jsdom
/**
 * When a send is committed and delivered while disconnected, reconnect can see
 * an empty /queue and learn of the delivery only from History. History carries
 * the owner's own clientMessageId, so applying a valid page for the same thread
 * and owner must settle that attempt's failure notice while leaving real
 * failures, non-owner/unkeyed rows, stale reads, and newer drafts untouched.
 */
import EventEmitter from 'node:events';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadChatHistoryAdmissionProvider } from '@/components/thread-chat/ThreadChatRuntimeProvider';
import { getThreadDraft, syncDraftToStorage } from '@/components/thread-drafts';
import { useChatStore } from '@/stores/chatStore';
import { observeApiSessionOwner } from '@/utils/api-session-identity';
import { sendErrorNoticeId } from '../send-error-notice';
import { __resetTaskCacheForTest, useChatHistory } from '../useChatHistory';
import { useSendMessage } from '../useSendMessage';
import { type SocketCallbacks, useSocket } from '../useSocket';

const mockSocket = new EventEmitter() as EventEmitter & {
  connected: boolean;
  id: string;
  io: { engine: { transport: { name: string }; on: () => void } };
  disconnect: () => void;
  connect: () => void;
  emit: ReturnType<typeof vi.fn>;
};
mockSocket.connected = true;
mockSocket.id = 'history-settlement-socket';
mockSocket.io = { engine: { transport: { name: 'websocket' }, on: vi.fn() } };
mockSocket.disconnect = vi.fn();
mockSocket.connect = vi.fn();
mockSocket.emit = vi.fn((event: string, room: unknown, acknowledge?: (ack: { ok: boolean; room: string }) => void) => {
  if (event === 'join_room' && typeof room === 'string') {
    acknowledge?.({ ok: true, room });
  }
  return true;
});

vi.mock('socket.io-client', () => ({ io: () => mockSocket }));

const apiFetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/utils/api-client', () => ({
  refreshApiSession: vi.fn(async () => {}),
  API_URL: 'http://localhost:3100',
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));
vi.mock('@/hooks/useChatCommands', () => ({
  useChatCommands: () => ({ processCommand: vi.fn(async () => false) }),
}));
vi.mock('@/utils/offline-store', () => ({
  loadThreadMessages: vi.fn(async () => null),
  loadThreadActiveState: vi.fn(async () => null),
  loadThreadWorkspaceState: vi.fn(async () => null),
  saveThreadMessages: vi.fn(async () => undefined),
  saveThreadActiveState: vi.fn(async () => undefined),
}));
vi.mock('@/utils/userId', () => ({ getUserId: () => 'owner-1' }));

const THREAD_A = 'thread-history-settle-a';
const THREAD_B = 'thread-history-settle-b';

interface DeferredResponse {
  promise: Promise<Response>;
  resolve: (response: Response) => void;
  reject: (error: unknown) => void;
}

function deferredResponse(): DeferredResponse {
  let resolve!: (response: Response) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Response>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function emitSocket(event: string, ...args: unknown[]) {
  for (const listener of mockSocket.listeners(event)) {
    (listener as (...listenerArgs: unknown[]) => void)(...args);
  }
}

function errorIds(threadId: string): string[] {
  return useChatStore
    .getState()
    .getThreadState(threadId)
    .messages.filter((row) => row.variant === 'error')
    .map((row) => row.id);
}

const timeoutError = () => Object.assign(new Error('网络请求超时，请重试。'), { name: 'TimeoutError' });

let sendFn!: ReturnType<typeof useSendMessage>['handleSend'];

function Harness({ threadId }: { threadId: string }) {
  const callbacks: SocketCallbacks = { onMessage: vi.fn() };
  useSocket(callbacks, threadId);
  useChatHistory(threadId);
  const { handleSend } = useSendMessage(threadId);
  sendFn = handleSend;
  return null;
}

function App({ threadId }: { threadId: string }) {
  return (
    <ThreadChatHistoryAdmissionProvider>
      <Harness threadId={threadId} />
    </ThreadChatHistoryAdmissionProvider>
  );
}

describe('useChatHistory settles admitted send notices for the same thread and owner', () => {
  let container: HTMLDivElement;
  let root: Root;
  let serverHistory: Record<string, Record<string, unknown>[]>;
  let queueFetchCount: number;
  let historyFetchCount: number;
  let nextHistoryDeferred: DeferredResponse | null;
  let nextSendDeferred: DeferredResponse | null;

  beforeAll(() => {
    (globalThis as { React?: typeof React }).React = React;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterAll(() => {
    delete (globalThis as { React?: typeof React }).React;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    localStorage.clear();
    sessionStorage.clear();
    __resetTaskCacheForTest();
    observeApiSessionOwner('owner-1');
    mockSocket.removeAllListeners();
    mockSocket.connected = true;
    mockSocket.emit.mockClear();
    apiFetchMock.mockReset();

    serverHistory = { [THREAD_A]: [], [THREAD_B]: [] };
    queueFetchCount = 0;
    historyFetchCount = 0;
    nextHistoryDeferred = null;
    nextSendDeferred = null;

    useChatStore.setState({
      currentThreadId: THREAD_A,
      messages: [],
      queue: [],
      queueFull: false,
      queueFullSource: undefined,
      hasActiveInvocation: false,
      isLoading: false,
      isLoadingHistory: false,
      hasMore: false,
      intentMode: null,
      targetCats: [],
      catStatuses: {},
      activeInvocations: {},
      catInvocations: {},
      deletedMessageIds: {},
      threadStates: {},
      viewMode: 'single',
      splitPaneThreadIds: [],
      splitPaneTargetId: null,
      currentProjectPath: 'default',
      threads: [],
      isLoadingThreads: false,
      streamCatchUpVersionByThread: {},
      lastConsumedCatchUpVersionByThread: {},
      pendingCatchUpTargetSeqByThread: {},
    });

    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === '/api/messages' && method === 'POST') {
        if (nextSendDeferred) {
          const deferred = nextSendDeferred;
          nextSendDeferred = null;
          return deferred.promise;
        }
        return Promise.reject(timeoutError());
      }
      if (url.startsWith('/api/messages?')) {
        historyFetchCount += 1;
        if (nextHistoryDeferred) {
          const deferred = nextHistoryDeferred;
          nextHistoryDeferred = null;
          return deferred.promise;
        }
        const params = new URLSearchParams(url.slice(url.indexOf('?') + 1));
        const thread = params.get('threadId') ?? THREAD_A;
        return Promise.resolve(
          new Response(JSON.stringify({ messages: serverHistory[thread] ?? [], hasMore: false }), { status: 200 }),
        );
      }
      if (url.includes('/queue')) {
        queueFetchCount += 1;
        return Promise.resolve(new Response(JSON.stringify({ queue: [], activeInvocations: [] }), { status: 200 }));
      }
      if (url.includes('/api/tasks')) {
        return Promise.resolve(new Response(JSON.stringify({ tasks: [] }), { status: 200 }));
      }
      if (url.includes('/task-progress')) {
        return Promise.resolve(new Response(JSON.stringify({ taskProgress: {} }), { status: 200 }));
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    observeApiSessionOwner(null);
  });

  it('settles the delivered attempt from reconnect History when Queue is empty, keeping real failures and newer drafts', async () => {
    await act(async () => {
      root.render(<App threadId={THREAD_A} />);
    });

    await act(async () => {
      expect(
        await sendFn('delivered offline', undefined, THREAD_A, undefined, undefined, undefined, undefined, {
          idempotencyKey: 'attempt-delivered',
        }),
      ).toBe(false);
      expect(
        await sendFn('truly failed', undefined, THREAD_A, undefined, undefined, undefined, undefined, {
          idempotencyKey: 'attempt-still-failed',
        }),
      ).toBe(false);
    });

    expect(errorIds(THREAD_A)).toEqual([
      sendErrorNoticeId('attempt-delivered'),
      sendErrorNoticeId('attempt-still-failed'),
    ]);

    // A newer draft written afterwards must remain untouched by history settlement.
    syncDraftToStorage(THREAD_A, 'brand new draft after timeout');
    useChatStore.getState().setThreadHasDraft(THREAD_A, true);

    // Offline delivery finished before reconnect: Queue is empty, History holds
    // the owner's committed user message (with clientMessageId) and the cat reply.
    serverHistory[THREAD_A] = [
      {
        id: 'msg-user-delivered',
        type: 'user',
        from: { kind: 'user', userId: 'owner-1' },
        clientMessageId: 'attempt-delivered',
        content: 'delivered offline',
        timestamp: 1000,
      },
      {
        id: 'msg-cat-reply',
        type: 'assistant',
        from: { kind: 'agent', catId: 'codex' },
        catId: 'codex',
        content: 'got it!',
        timestamp: 2000,
      },
    ];

    const historyBeforeReconnect = historyFetchCount;
    const queueBeforeReconnect = queueFetchCount;

    await act(async () => {
      mockSocket.connected = false;
      emitSocket('disconnect', 'transport close');
    });
    await act(async () => {
      mockSocket.connected = true;
      emitSocket('connect');
    });

    await vi.waitFor(
      () => {
        expect(queueFetchCount).toBeGreaterThan(queueBeforeReconnect);
        expect(historyFetchCount).toBeGreaterThan(historyBeforeReconnect);
        const ids = useChatStore
          .getState()
          .getThreadState(THREAD_A)
          .messages.map((row) => row.id);
        expect(ids).toContain('msg-user-delivered');
        expect(ids).toContain('msg-cat-reply');
      },
      { timeout: 3000 },
    );

    expect(errorIds(THREAD_A)).toEqual([sendErrorNoticeId('attempt-still-failed')]);
    expect(
      useChatStore.getState().deletedMessageIds[THREAD_A]?.has(sendErrorNoticeId('attempt-delivered')),
    ).toBeFalsy();
    expect(getThreadDraft(THREAD_A)).toBe('brand new draft after timeout');
    expect(useChatStore.getState().getThreadState(THREAD_A).hasDraft).toBe(true);
  });

  it('does not settle notices from another owner, non-user rows, unattributed rows, or legacy messages without clientMessageId', async () => {
    await act(async () => {
      root.render(<App threadId={THREAD_A} />);
    });

    const attempts = ['attempt-other-owner', 'attempt-agent', 'attempt-unattributed', 'attempt-legacy'];
    await act(async () => {
      for (const key of attempts) {
        await sendFn(`msg ${key}`, undefined, THREAD_A, undefined, undefined, undefined, undefined, {
          idempotencyKey: key,
        });
      }
    });

    serverHistory[THREAD_A] = [
      {
        id: 'msg-other-owner',
        type: 'user',
        from: { kind: 'user', userId: 'owner-2' },
        clientMessageId: 'attempt-other-owner',
        content: 'someone else',
        timestamp: 1000,
      },
      {
        id: 'msg-agent-key',
        type: 'assistant',
        from: { kind: 'agent', catId: 'codex' },
        catId: 'codex',
        clientMessageId: 'attempt-agent',
        content: 'cat reply',
        timestamp: 2000,
      },
      {
        id: 'msg-unattributed',
        type: 'user',
        clientMessageId: 'attempt-unattributed',
        content: 'missing from',
        timestamp: 3000,
      },
      {
        id: 'msg-legacy-owner',
        type: 'user',
        from: { kind: 'user', userId: 'owner-1' },
        content: 'legacy row without key',
        timestamp: 4000,
      },
    ];

    await act(async () => {
      useChatStore.getState().requestStreamCatchUp(THREAD_A);
    });

    await vi.waitFor(() => {
      expect(
        useChatStore
          .getState()
          .getThreadState(THREAD_A)
          .messages.some((row) => row.id === 'msg-legacy-owner'),
      ).toBe(true);
    });

    expect(errorIds(THREAD_A)).toEqual(attempts.map((key) => sendErrorNoticeId(key)));
  });

  it('ignores stale History responses after switching threads or switching owner mid-flight', async () => {
    await act(async () => {
      root.render(<App threadId={THREAD_A} />);
    });

    await act(async () => {
      await sendFn('stale thread', undefined, THREAD_A, undefined, undefined, undefined, undefined, {
        idempotencyKey: 'attempt-stale-thread',
      });
    });

    const staleThreadFetch = deferredResponse();
    nextHistoryDeferred = staleThreadFetch;
    await act(async () => {
      useChatStore.getState().requestStreamCatchUp(THREAD_A);
    });

    // Switch away to thread B before thread A's response lands.
    await act(async () => {
      useChatStore.setState({ currentThreadId: THREAD_B });
      root.render(<App threadId={THREAD_B} />);
    });

    await act(async () => {
      staleThreadFetch.resolve(
        new Response(
          JSON.stringify({
            messages: [
              {
                id: 'msg-stale-thread',
                type: 'user',
                from: { kind: 'user', userId: 'owner-1' },
                clientMessageId: 'attempt-stale-thread',
                content: 'stale thread',
                timestamp: 1000,
              },
            ],
            hasMore: false,
          }),
          { status: 200 },
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(errorIds(THREAD_A)).toEqual([sendErrorNoticeId('attempt-stale-thread')]);

    // Switch back to thread A and test mid-flight owner change.
    await act(async () => {
      useChatStore.setState({ currentThreadId: THREAD_A });
      root.render(<App threadId={THREAD_A} />);
    });

    await act(async () => {
      await sendFn('owner switch', undefined, THREAD_A, undefined, undefined, undefined, undefined, {
        idempotencyKey: 'attempt-owner-switch',
      });
    });

    const ownerSwitchFetch = deferredResponse();
    nextHistoryDeferred = ownerSwitchFetch;
    await act(async () => {
      useChatStore.getState().requestStreamCatchUp(THREAD_A);
    });

    observeApiSessionOwner('owner-2');

    await act(async () => {
      ownerSwitchFetch.resolve(
        new Response(
          JSON.stringify({
            messages: [
              {
                id: 'msg-owner-switch',
                type: 'user',
                from: { kind: 'user', userId: 'owner-1' },
                clientMessageId: 'attempt-owner-switch',
                content: 'owner switch',
                timestamp: 2000,
              },
            ],
            hasMore: false,
          }),
          { status: 200 },
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(errorIds(THREAD_A)).toContain(sendErrorNoticeId('attempt-owner-switch'));
  });

  it('prevents a late HTTP timeout from publishing a failure notice once History already proved admission', async () => {
    await act(async () => {
      root.render(<App threadId={THREAD_A} />);
    });

    const pendingPost = deferredResponse();
    nextSendDeferred = pendingPost;
    let sendPromise!: Promise<boolean>;
    await act(async () => {
      sendPromise = sendFn('history first', undefined, THREAD_A, undefined, undefined, undefined, undefined, {
        idempotencyKey: 'attempt-history-first',
      });
    });

    serverHistory[THREAD_A] = [
      {
        id: 'msg-history-first',
        type: 'user',
        from: { kind: 'user', userId: 'owner-1' },
        clientMessageId: 'attempt-history-first',
        content: 'history first',
        timestamp: 1000,
      },
    ];

    await act(async () => {
      useChatStore.getState().requestStreamCatchUp(THREAD_A);
    });
    await vi.waitFor(() => {
      expect(
        useChatStore
          .getState()
          .getThreadState(THREAD_A)
          .messages.some((row) => row.id === 'msg-history-first'),
      ).toBe(true);
    });

    await act(async () => {
      pendingPost.reject(timeoutError());
      expect(await sendPromise).toBe(false);
    });

    expect(errorIds(THREAD_A)).toEqual([]);

    // Another attempt that History never proved still shows its failure notice.
    await act(async () => {
      expect(
        await sendFn('still fails', undefined, THREAD_A, undefined, undefined, undefined, undefined, {
          idempotencyKey: 'attempt-not-in-history',
        }),
      ).toBe(false);
    });
    expect(errorIds(THREAD_A)).toEqual([sendErrorNoticeId('attempt-not-in-history')]);
  });
});
