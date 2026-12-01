// @vitest-environment jsdom
import EventEmitter from 'node:events';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ThreadChatHistoryAdmissionProvider } from '@/components/thread-chat/ThreadChatRuntimeProvider';
import { useChatStore } from '@/stores/chatStore';
import { observeApiSessionOwner } from '@/utils/api-session-identity';
import { useChatHistory } from '../useChatHistory';
import { useSendMessage } from '../useSendMessage';
import { useSocket } from '../useSocket';

const THREAD_ID = 'history-reconnect-review';
const ADMITTED = 'committed-attempt';
const REJECTED = 'uncommitted-attempt';
const queuePath = `/api/threads/${THREAD_ID}/queue`;
const room = `thread:${THREAD_ID}`;

const mockSocket = Object.assign(new EventEmitter(), {
  connected: true,
  id: 'review-history-reconnect',
  io: { engine: { transport: { name: 'websocket' }, on: vi.fn() } },
  disconnect: vi.fn(),
  emit: vi.fn(() => true),
});
vi.mock('socket.io-client', () => ({ io: () => mockSocket }));
vi.mock('@/hooks/useChatCommands', () => ({ useChatCommands: () => ({ processCommand: async () => false }) }));
vi.mock('@/utils/userId', () => ({ getUserId: () => 'review-user' }));
const apiFetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/utils/api-client', () => ({
  refreshApiSession: vi.fn(async () => {}),
  API_URL: 'http://unused.invalid',
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));
vi.mock('@/utils/offline-store', () => ({
  loadThreadMessages: vi.fn().mockResolvedValue(null),
  saveThreadMessages: vi.fn().mockResolvedValue(undefined),
  loadThreadActiveState: vi.fn().mockResolvedValue(null),
  saveThreadActiveState: vi.fn().mockResolvedValue(undefined),
}));

function mockServerEvent(event: string, ...args: unknown[]) {
  for (const listener of mockSocket.listeners(event)) listener(...args);
}

function acknowledgeLatestJoin() {
  const calls = mockSocket.emit.mock.calls as unknown[][];
  const acknowledge = calls.filter(([event, target]) => event === 'join_room' && target === room).at(-1)?.[2];
  expect(acknowledge).toBeTypeOf('function');
  (acknowledge as (ack: { ok: boolean; room: string }) => void)({ ok: true, room });
}

function threadMessages() {
  return useChatStore.getState().getThreadState(THREAD_ID).messages;
}

it('settles only the matching failed send when reconnect History is the surviving acknowledgement', async () => {
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  observeApiSessionOwner('review-user');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  const canonicalRows = [
    {
      id: 'committed-user-row',
      type: 'user',
      from: { kind: 'user', userId: 'review-user' },
      catId: null,
      content: 'I should be delivered',
      timestamp: 1000,
      clientMessageId: ADMITTED,
    },
    {
      id: 'committed-member-reply',
      type: 'assistant',
      from: { kind: 'agent', catId: 'codex' },
      catId: 'codex',
      content: 'your message was delivered',
      timestamp: 2000,
    },
  ];
  let history = [] as typeof canonicalRows;
  apiFetchMock.mockImplementation(async (url: string, options?: RequestInit) => {
    if (url === '/api/messages') {
      const attempt = JSON.parse(String(options?.body)).idempotencyKey;
      throw new Error(attempt === ADMITTED ? 'delivery response timed out' : 'no admission');
    }
    if (url === queuePath) return Response.json({ queue: [], activeInvocations: [] });
    if (url.startsWith('/api/messages?')) return Response.json({ messages: history, hasMore: false });
    return Response.json({});
  });
  useChatStore.setState({
    currentThreadId: THREAD_ID,
    messages: [],
    queue: [],
    threadStates: {},
  });

  let send: ReturnType<typeof useSendMessage>['handleSend'] = async () => {
    throw new Error('the send hook was not mounted');
  };
  function HookProbe() {
    send = useSendMessage(THREAD_ID).handleSend;
    useSocket({ onMessage: vi.fn() }, THREAD_ID);
    useChatHistory(THREAD_ID, { tasks: false });
    return null;
  }

  try {
    await act(async () =>
      root.render(
        <ThreadChatHistoryAdmissionProvider>
          <HookProbe />
        </ThreadChatHistoryAdmissionProvider>,
      ),
    );
    await act(async () => {
      mockServerEvent('connect');
      acknowledgeLatestJoin();
    });
    await act(async () => {
      mockSocket.connected = false;
      mockServerEvent('disconnect', 'transport close');
      await send('I should be delivered', undefined, undefined, undefined, undefined, undefined, undefined, {
        idempotencyKey: ADMITTED,
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
      await send('I never reached the server', undefined, undefined, undefined, undefined, undefined, undefined, {
        idempotencyKey: REJECTED,
      });
    });
    expect(
      threadMessages()
        .filter((row) => row.variant === 'error')
        .map((row) => row.content),
    ).toEqual(['Failed to send message: delivery response timed out', 'Failed to send message: no admission']);

    // No Queue/delivery application events replay. The queue already drained
    // and the admitted message and reply only come from History.
    history = canonicalRows;
    apiFetchMock.mockClear();
    await act(async () => {
      mockSocket.connected = true;
      mockServerEvent('connect');
      acknowledgeLatestJoin();
      await new Promise((resolve) => setTimeout(resolve, 2100));
    });
    expect(apiFetchMock.mock.calls.some(([url]) => url === queuePath)).toBe(true);
    expect(apiFetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/messages?'))).toBe(true);
    expect(useChatStore.getState().getThreadState(THREAD_ID).queue).toEqual([]);
    expect(threadMessages().map((row) => row.id)).toEqual(
      expect.arrayContaining(['committed-user-row', 'committed-member-reply']),
    );
    expect(
      threadMessages()
        .filter((row) => row.variant === 'error')
        .map((row) => row.content),
    ).toEqual(['Failed to send message: no admission']);
  } finally {
    act(() => root.unmount());
    container.remove();
    observeApiSessionOwner(null);
    vi.unstubAllGlobals();
  }
});
