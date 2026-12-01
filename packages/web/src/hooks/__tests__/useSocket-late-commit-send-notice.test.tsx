// @vitest-environment jsdom
/**
 * A send that the server commits after the browser gave up leaves a "please
 * retry" notice with no response to settle it. The notice must fold away on the
 * live proof of admission — the Queue entry or the delivery — because no HTTP
 * response will ever arrive for that attempt.
 */
import EventEmitter from 'node:events';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendHeldDraft } from '@/pdl/PdlAppHost';
import type { QueueEntry } from '@/stores/chat-types';
import { useChatStore } from '@/stores/chatStore';
import { observeApiSessionOwner } from '@/utils/api-session-identity';
import { useSendMessage } from '../useSendMessage';
import { type SocketCallbacks, useSocket } from '../useSocket';

vi.mock('@/hooks/useChatCommands', () => ({ useChatCommands: () => ({ processCommand: async () => false }) }));

const mockSocket = new EventEmitter() as EventEmitter & {
  connected: boolean;
  id: string;
  io: { engine: { transport: { name: string }; on: () => void } };
  disconnect: () => void;
  emit: (...args: unknown[]) => boolean;
};
mockSocket.connected = true;
mockSocket.id = 'late-commit-socket';
mockSocket.io = { engine: { transport: { name: 'websocket' }, on: vi.fn() } };
mockSocket.disconnect = vi.fn();
mockSocket.emit = vi.fn(() => true) as unknown as typeof mockSocket.emit;

vi.mock('socket.io-client', () => ({ io: () => mockSocket }));

const apiFetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/utils/api-client', () => ({
  refreshApiSession: vi.fn(async () => {}),
  API_URL: 'http://localhost:3100',
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));
vi.mock('@/utils/offline-store', () => ({ saveThreadActiveState: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/utils/userId', () => ({ getUserId: () => 'test-user' }));

const THREAD_ID = 'thread-late-commit';
/** Server truth the event's own /queue reconciliation reads back. */
let serverQueue: QueueEntry[];

let send: ReturnType<typeof useSendMessage>['handleSend'];

function Host() {
  send = useSendMessage(THREAD_ID).handleSend;
  const callbacks: SocketCallbacks = { onMessage: vi.fn() };
  useSocket(callbacks, THREAD_ID);
  return null;
}

function emitServerEvent(event: string, ...args: unknown[]) {
  for (const listener of mockSocket.listeners(event)) {
    (listener as (...listenerArgs: unknown[]) => void)(...args);
  }
}

function queueEntry(overrides: Partial<QueueEntry> = {}): QueueEntry {
  return {
    id: 'queue:late-commit',
    threadId: THREAD_ID,
    userId: 'test-user',
    content: 'hello',
    messageId: 'message-late-commit',
    mergedMessageIds: [],
    from: { kind: 'user', userId: 'test-user' },
    targetCats: ['codex'],
    intent: 'execute',
    status: 'queued',
    createdAt: 1000,
    ...overrides,
  };
}

function noticeIds(): string[] {
  return useChatStore
    .getState()
    .getThreadState(THREAD_ID)
    .messages.filter((row) => row.variant === 'error')
    .map((row) => row.id);
}

describe('a late-committed send settles its notice from the live projection', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });
  afterAll(() => {
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  beforeEach(async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mockSocket.removeAllListeners();
    mockSocket.connected = true;
    vi.clearAllMocks();
    sessionStorage.clear();
    observeApiSessionOwner('test-user');
    apiFetchMock.mockImplementation((url: string) =>
      url === `/api/threads/${THREAD_ID}/queue`
        ? Promise.resolve(new Response(JSON.stringify({ queue: serverQueue, activeInvocations: [] }), { status: 200 }))
        : Promise.resolve(new Response(JSON.stringify({}), { status: 200 })),
    );
    serverQueue = [];
    useChatStore.setState({
      currentThreadId: THREAD_ID,
      messages: [],
      queue: [],
      queueFull: false,
      queueFullSource: undefined,
      hasActiveInvocation: false,
      isLoading: false,
      intentMode: null,
      targetCats: [],
      catStatuses: {},
      activeInvocations: {},
      catInvocations: {},
      deletedMessageIds: {},
      threadStates: {},
    });
    await act(async () => root.render(<Host />));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    observeApiSessionOwner(null);
  });

  it('keeps a proven admission when the normal draft retry uses the same key and times out again', async () => {
    const firstPost = Promise.withResolvers<Response>();
    const secondPost = Promise.withResolvers<Response>();
    const posts = [firstPost, secondPost];
    const postKeys: string[] = [];
    apiFetchMock.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url === '/api/messages') {
        const post = posts[postKeys.length];
        if (!post || typeof options?.body !== 'string') throw new Error('unexpected send request');
        postKeys.push(JSON.parse(options.body).idempotencyKey);
        return post.promise;
      }
      if (url === `/api/threads/${THREAD_ID}/queue`)
        return Response.json({ queue: serverQueue, activeInvocations: [] });
      return Response.json({});
    });

    const clear = vi.fn();
    const sendUnchangedDraft = () =>
      sendHeldDraft({
        threadId: THREAD_ID,
        owner: 'test-user',
        signature: 'the same draft',
        keyed: true,
        send: (idempotencyKey) =>
          send('the same draft', undefined, undefined, undefined, undefined, undefined, undefined, { idempotencyKey }),
        hold: vi.fn(),
        clear,
      });
    const outstanding: { first?: Promise<boolean>; second?: Promise<boolean> } = {};
    await act(async () => {
      outstanding.first = sendUnchangedDraft();
    });
    expect(postKeys).toHaveLength(1);
    const key = postKeys[0];
    expect(key).toBeTruthy();
    serverQueue = [queueEntry({ clientMessageId: key, content: 'the same draft' })];

    await act(async () => {
      emitServerEvent('queue_updated', { threadId: THREAD_ID, action: 'enqueued', queue: serverQueue });
    });
    expect(useChatStore.getState().getThreadState(THREAD_ID).queue[0]?.clientMessageId).toBe(key);

    await act(async () => {
      firstPost.reject(new Error('first transport timed out'));
      expect(await outstanding.first).toBe(false);
    });
    expect(noticeIds()).toEqual([]);
    expect(clear).toHaveBeenCalledTimes(0);

    await act(async () => {
      outstanding.second = sendUnchangedDraft();
    });
    expect(postKeys).toEqual([key, key]);

    await act(async () => {
      secondPost.reject(new Error('retry transport timed out'));
      expect(await outstanding.second).toBe(false);
    });
    expect(useChatStore.getState().getThreadState(THREAD_ID).queue[0]?.clientMessageId).toBe(key);
    expect(noticeIds()).toEqual([]);
  });
});
