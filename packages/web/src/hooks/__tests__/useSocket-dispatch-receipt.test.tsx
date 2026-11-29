import EventEmitter from 'node:events';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pluginReplyFor } from '@/components/plugin-reply-state';
import { subscribeTargetStoppingEvent } from '@/lib/target-stop-event';
import { activeExecutionKey, useActiveExecutionStore } from '@/stores/activeExecutionStore';
import type { QueueEntry } from '@/stores/chat-types';
import { useChatStore } from '@/stores/chatStore';
import { MATTER_MEMORY_CHANGED, MATTER_MEMORY_CHANGED_STORAGE_KEY } from '../matter-memory-events';
import { MEMORY_CHANGED, MEMORY_CHANGED_STORAGE_KEY } from '../memory-changed';
import { reconcileThreadWithServer, type SocketCallbacks, useSocket } from '../useSocket';

const mockSocket = new EventEmitter() as EventEmitter & {
  connected: boolean;
  id: string;
  io: { engine: { transport: { name: string }; on: () => void } };
  disconnect: () => void;
  emit: (...args: unknown[]) => boolean;
};
mockSocket.connected = true;
mockSocket.id = 'queue-exact-live-socket';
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

const THREAD_ID = 'thread-queue-exact-live';
let serverQueue: QueueEntry[];

const QUEUED_SEEN_ENTRY: QueueEntry = {
  id: 'q-exact-live',
  threadId: THREAD_ID,
  userId: 'test-user',
  content: 'already read by this exact child',
  messageId: 'm-exact-live',
  mergedMessageIds: [],
  from: { kind: 'agent', catId: 'codex' },
  sourceCategory: 'a2a',
  autoExecute: true,
  targetCats: ['codex-sol'],
  intent: 'execute',
  status: 'queued',
  createdAt: 1200,
};

function Host() {
  const callbacks: SocketCallbacks = { onMessage: vi.fn() };
  useSocket(callbacks, THREAD_ID);
  return null;
}

function emitServerEvent(event: string, ...args: unknown[]) {
  for (const listener of mockSocket.listeners(event)) {
    (listener as (...listenerArgs: unknown[]) => void)(...args);
  }
}

describe('dispatch receipt Queue publication', () => {
  let container: HTMLDivElement;
  let root: Root;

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
    mockSocket.removeAllListeners();
    mockSocket.connected = true;
    vi.clearAllMocks();
    apiFetchMock.mockImplementation((url: string) => {
      if (url === `/api/threads/${THREAD_ID}/queue`) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              queue: serverQueue,
              activeInvocations: [
                {
                  catId: 'codex-sol',
                  executionId: 'parent-sol',
                  turnInvocationId: 'turn-sol',
                  startedAt: 1200,
                },
              ],
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });
    useChatStore.setState({
      messages: [],
      queue: [],
      hasActiveInvocation: false,
      isLoading: false,
      intentMode: null,
      targetCats: [],
      catStatuses: {},
      activeInvocations: {},
      catInvocations: {},
      currentThreadId: THREAD_ID,
      threadStates: {},
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    useActiveExecutionStore.getState().reset();
    vi.useRealTimers();
  });

  it.each([
    'consumed',
    'sibling',
    'multi-target',
  ])('Queue updates replace pending work while lifecycle events alone publish read facts: %s', async (mode) => {
    const initial: QueueEntry = {
      ...QUEUED_SEEN_ENTRY,
      ...(mode === 'multi-target' ? { targetCats: ['codex-sol', 'opus'] } : {}),
    };
    const remaining: QueueEntry[] =
      mode === 'consumed'
        ? []
        : [
            {
              ...initial,
              ...(mode === 'sibling' ? { messageId: 'sibling' } : { targetCats: ['opus'] }),
            },
          ];
    const source = {
      id: initial.messageId!,
      from: initial.from,
      catId: 'codex',
      content: 'dispatch source',
      timestamp: 1200,
      lifecycle: { kind: 'input', orderKey: '1200:source' },
    };
    serverQueue = [initial];
    useChatStore.getState().setQueue(THREAD_ID, [initial]);
    await act(async () => root.render(<Host />));
    act(() => emitServerEvent('message_lifecycle_updated', { threadId: THREAD_ID, message: source }));
    serverQueue = remaining;
    await act(async () =>
      emitServerEvent('queue_updated', {
        threadId: THREAD_ID,
        action: 'queued_handled',
        queue: remaining,
        // A stale peer's Queue receipt must not become a second History owner.
        messageReceipts: [
          { messageId: source.id, queueReceipt: { version: 1, targets: [{ catId: 'opus', state: 'handled' }] } },
        ],
      }),
    );
    expect(useChatStore.getState().getThreadState(THREAD_ID).queue).toEqual(remaining);
    expect(useChatStore.getState().messages.find((message) => message.id === source.id)?.lifecycle).toEqual(
      source.lifecycle,
    );
    expect(useChatStore.getState().messages[0]?.extra ?? {}).not.toHaveProperty('queueReceipt');
    const settledSource = {
      ...source,
      lifecycle: {
        ...source.lifecycle,
        dispatchRefs: [
          { targetId: 'codex-sol', phase: 'settled', statusMessageId: 'response-sol', dispatchedAt: 2000 },
        ],
      },
    };
    act(() => {
      emitServerEvent('message_lifecycle_updated', { threadId: THREAD_ID, message: settledSource });
      emitServerEvent('message_lifecycle_updated', {
        threadId: THREAD_ID,
        message: {
          id: 'response-sol',
          from: { kind: 'agent', catId: 'codex-sol' },
          catId: 'codex-sol',
          content: 'handled',
          timestamp: 2100,
          lifecycle: {
            kind: 'response',
            orderKey: '2000:response',
            invocationId: 'child-sol',
            targetId: 'codex-sol',
            inputEntryIds: [initial.id],
            inputMessageIds: [source.id],
            status: 'completed',
            startedAt: 2000,
            completedAt: 2100,
          },
        },
      });
    });
    const live = useChatStore.getState().getThreadState(THREAD_ID).queue;
    if (mode === 'sibling') {
      expect(live[0]?.messageId).toBe('sibling');
    }
    if (mode === 'multi-target') {
      expect(live[0]?.targetCats).toEqual(['opus']);
    }
    apiFetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ queue: remaining, paused: false, activeInvocations: [] })),
    );
    await act(async () => {
      await reconcileThreadWithServer(THREAD_ID, () => false, 'Reconnect');
    });
    expect(useChatStore.getState().getThreadState(THREAD_ID).queue).toEqual(live);
    expect(useChatStore.getState().messages.find((message) => message.id === source.id)?.lifecycle).toEqual(
      settledSource.lifecycle,
    );
    expect(
      useChatStore.getState().messages.find((message) => message.id === source.id)?.extra ?? {},
    ).not.toHaveProperty('queueReceipt');
  });
  it.each([
    THREAD_ID,
    'thread-background',
  ])('upserts lifecycle-free stored snapshots in their exact thread: %s', async (threadId) => {
    serverQueue = [];
    await act(async () => root.render(<Host />));
    const receipt = {
      id: 'plugin-receipt',
      from: { kind: 'system', service: 'plugin_delivery' },
      catId: null,
      content: '插件投递与接收状态。',
      timestamp: Date.now(),
      extra: {
        pluginAddressedReceipt: { inputMessageId: 'source', targetId: 'pi_helper', accepted: false, phase: 'sending' },
      },
    };
    act(() => emitServerEvent('message_snapshot_updated', { threadId, message: receipt }));
    expect(
      useChatStore
        .getState()
        .getThreadState(threadId)
        .messages.find((message) => message.id === receipt.id)?.extra?.pluginAddressedReceipt?.phase,
    ).toBe('sending');
    const accepted = {
      ...receipt,
      extra: { pluginAddressedReceipt: { ...receipt.extra.pluginAddressedReceipt, phase: 'accepted', accepted: true } },
    };
    act(() => emitServerEvent('message_snapshot_updated', { threadId, message: accepted }));
    const rows = useChatStore
      .getState()
      .getThreadState(threadId)
      .messages.filter((message) => message.id === receipt.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.extra?.pluginAddressedReceipt?.accepted).toBe(true);
    expect(rows[0]?.lifecycle).toBeUndefined();
    expect(rows[0]?.type).toBe('system');
    const reply = {
      id: 'plugin-reply',
      from: { kind: 'plugin', instanceId: 'pi_helper' },
      catId: null,
      content: '',
      timestamp: Date.now(),
      replyTo: 'source',
      contentBlocks: [{ type: 'image', url: '/uploads/fixture.png' }],
    };
    act(() => emitServerEvent('message_snapshot_updated', { threadId, message: reply }));
    const visible = useChatStore
      .getState()
      .getThreadState(threadId)
      .messages.find((message) => message.id === reply.id);
    expect(visible?.from).toEqual(reply.from);
    expect(visible?.replyTo).toBe('source');
    expect(visible?.contentBlocks).toEqual(reply.contentBlocks);
    expect(visible?.lifecycle).toBeUndefined();

    if (threadId !== THREAD_ID) expect(useChatStore.getState().messages).toHaveLength(0);
    expect(useChatStore.getState().catInvocations).toEqual({});
  });

  it('keeps lifecycle-only events strict and rejects invalid snapshot lifecycle or missing canonical sender', async () => {
    serverQueue = [];
    await act(async () => root.render(<Host />));
    const message = {
      id: 'bad',
      from: { kind: 'system', service: 'plugin_delivery' },
      catId: null,
      content: 'state',
      timestamp: Date.now(),
    };
    act(() => {
      emitServerEvent('message_lifecycle_updated', { threadId: THREAD_ID, message });
      emitServerEvent('message_snapshot_updated', {
        threadId: THREAD_ID,
        message: { ...message, lifecycle: { kind: 'pretend' } },
      });
      emitServerEvent('message_snapshot_updated', { threadId: THREAD_ID, message: { ...message, from: undefined } });
    });
    expect(useChatStore.getState().messages).toHaveLength(0);
  });

  it.each([
    THREAD_ID,
    'thread-background',
  ])('recognizes plugin replies on the production connector event immediately in their exact thread: %s', async (threadId) => {
    serverQueue = [];
    await act(async () => root.render(<Host />));
    const reply = {
      id: 'connector-reply',
      type: 'connector',
      from: { kind: 'plugin', instanceId: 'pi_helper' },
      content: '',
      timestamp: Date.now(),
      replyTo: 'source',
      contentBlocks: [{ type: 'image', url: '/uploads/fixture.png' }],
    };
    act(() => emitServerEvent('connector_message', { threadId, message: reply }));
    const messages = useChatStore.getState().getThreadState(threadId).messages;
    const received = messages.find((message) => message.id === reply.id);
    expect(received?.replyTo).toBe('source');
    expect(received?.contentBlocks).toEqual(reply.contentBlocks);
    expect(pluginReplyFor('source', 'pi_helper', messages)?.id).toBe(reply.id);
    expect(pluginReplyFor('source', 'pi_other', messages)).toBeUndefined();
    expect(pluginReplyFor('other-source', 'pi_helper', messages)).toBeUndefined();
    if (threadId !== THREAD_ID) expect(useChatStore.getState().messages).toHaveLength(0);
  });
  it('keeps a persisted terminal target response when its earlier acceptance snapshot arrives late', async () => {
    serverQueue = [];
    await act(async () => root.render(<Host />));
    const state = {
      v: 1,
      revision: 3,
      inputMessageId: 'source',
      targetId: 'pi_helper',
      execution: { kind: 'plugin', id: 'ad_deliver' },
      status: 'completed',
      startedAt: 1,
      updatedAt: 3,
      resultMessageId: 'reply',
    };
    const message = {
      id: 'carrier',
      from: { kind: 'system', service: 'plugin_delivery' },
      catId: null,
      content: 'delivery',
      timestamp: 1,
      extra: { targetResponse: state },
    };
    act(() => emitServerEvent('message_snapshot_updated', { threadId: THREAD_ID, message }));
    act(() =>
      emitServerEvent('message_snapshot_updated', {
        threadId: THREAD_ID,
        message: {
          ...message,
          extra: { targetResponse: { ...state, revision: 2, status: 'waiting', resultMessageId: undefined } },
        },
      }),
    );
    expect(useChatStore.getState().messages[0]?.extra?.targetResponse?.status).toBe('completed');
  });

  it('refreshes active executions immediately on completed queue_updated and input appendFailures snapshots, and marks WS stop status', async () => {
    serverQueue = [];
    let serverExecutions = [
      {
        executionId: 'exec-stop-1',
        turnInvocationId: 'turn-stop-1',
        threadId: THREAD_ID,
        threadTitle: 'Stop Sync',
        catId: 'codex-sol',
        kind: 'live_invocation' as const,
        startedAt: 1000,
        cancelability: {
          state: 'cancelable' as const,
          target: {
            kind: 'live_invocation' as const,
            threadId: THREAD_ID,
            catId: 'codex-sol',
            executionId: 'exec-stop-1',
          },
        },
      },
    ];
    apiFetchMock.mockImplementation((url: string) => {
      if (url === '/api/executions/active?scope=all') {
        return Promise.resolve(
          new Response(JSON.stringify({ projectPath: '/project/cafe', scope: 'all', executions: serverExecutions }), {
            status: 200,
          }),
        );
      }
      if (url === `/api/threads/${THREAD_ID}/queue`) {
        return Promise.resolve(
          new Response(JSON.stringify({ queue: serverQueue, activeInvocations: [] }), { status: 200 }),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });
    const store = useActiveExecutionStore.getState();
    store.applySnapshot(THREAD_ID, store.beginHydration(THREAD_ID, '/project/cafe'), {
      scope: 'all',
      executions: serverExecutions,
    });
    const key = activeExecutionKey(serverExecutions[0]!);
    expect(useActiveExecutionStore.getState().cancelPendingByKey[key]).toBeUndefined();

    await act(async () => root.render(<Host />));

    // Unattributed or stale cancel status must NEVER guess and mark a newer execution stopping
    await act(async () => {
      emitServerEvent('agent_message', {
        type: 'status',
        catId: 'codex-sol',
        threadId: THREAD_ID,
        content: '正在停止，等待执行状态确认',
        timestamp: 500,
      });
    });
    expect(useActiveExecutionStore.getState().cancelPendingByKey[key]).toBeUndefined();

    await act(async () => {
      emitServerEvent('agent_message', {
        type: 'status',
        catId: 'codex-sol',
        threadId: THREAD_ID,
        invocationId: 'exec-stale-0',
        content: '正在停止，等待执行状态确认',
        timestamp: 1001,
      });
    });
    expect(useActiveExecutionStore.getState().cancelPendingByKey[key]).toBeUndefined();

    // Exact-attributed WS cancel status marks only the matching live execution stopping
    await act(async () => {
      emitServerEvent('agent_message', {
        type: 'status',
        catId: 'codex-sol',
        threadId: THREAD_ID,
        invocationId: 'exec-stop-1',
        content: '正在停止，等待执行状态确认',
        timestamp: 1002,
      });
    });
    expect(useActiveExecutionStore.getState().cancelPendingByKey[key]).toBe(true);

    // Backend finishes finally -> queue_updated(completed) clears activeExecutionStore immediately without waiting 4s
    serverExecutions = [];
    await act(async () => {
      emitServerEvent('queue_updated', { threadId: THREAD_ID, queue: [], action: 'completed' });
    });
    expect(useActiveExecutionStore.getState().executionsByKey).toEqual({});
    expect(useActiveExecutionStore.getState().cancelPendingByKey).toEqual({});

    // Re-seed stopping execution and verify input appendFailures snapshot also triggers immediate refresh
    serverExecutions = [
      {
        executionId: 'exec-stop-2',
        turnInvocationId: 'turn-stop-2',
        threadId: THREAD_ID,
        threadTitle: 'Stop Sync 2',
        catId: 'codex-sol',
        kind: 'live_invocation',
        startedAt: 2000,
        cancelability: {
          state: 'cancelable',
          target: { kind: 'live_invocation', threadId: THREAD_ID, catId: 'codex-sol', executionId: 'exec-stop-2' },
        },
      },
    ];
    store.applySnapshot(THREAD_ID, store.beginHydration(THREAD_ID, '/project/cafe'), {
      scope: 'all',
      executions: serverExecutions,
    });
    store.beginCancellation(serverExecutions[0]!);
    serverExecutions = [];
    await act(async () => {
      emitServerEvent('message_lifecycle_updated', {
        threadId: THREAD_ID,
        message: {
          id: 'input-stop-2',
          from: { kind: 'user', userId: 'test-user' },
          type: 'user',
          content: '插话',
          timestamp: 2001,
          lifecycle: {
            kind: 'input',
            orderKey: '2001:input-stop-2',
            dispatchRefs: [
              {
                targetId: 'codex-sol',
                statusMessageId: 'resp-stop-2',
                phase: 'settled',
                dispatchedAt: 2001,
                appendAcceptance: 'written',
                appendDelivery: { dispatchStarted: true, requiresCompletion: true },
                inputRead: { status: 'read', at: 2002 },
              },
            ],
            appendFailures: [
              {
                targetId: 'codex-sol',
                invocationId: 'turn-stop-2',
                responseMessageId: 'resp-stop-2',
                acceptance: 'incomplete',
                reason: 'exception',
                at: 2003,
              },
            ],
          },
        },
      });
    });
    expect(useActiveExecutionStore.getState().executionsByKey).toEqual({});
    expect(useActiveExecutionStore.getState().cancelPendingByKey).toEqual({});
  });

  it('notifies target-stopping subscribers on both tracker cancel status and process_owner cancelled done with thread+cat isolation', async () => {
    serverQueue = [];
    await act(async () => root.render(<Host />));
    const opusHits = vi.fn();
    const sonnetHits = vi.fn();
    const unsubOpus = subscribeTargetStoppingEvent(THREAD_ID, 'opus', opusHits);
    const unsubSonnet = subscribeTargetStoppingEvent(THREAD_ID, 'sonnet', sonnetHits);
    try {
      await act(async () => {
        emitServerEvent('agent_message', {
          type: 'done',
          threadId: THREAD_ID,
          catId: 'opus',
          invocationId: 'exec-normal',
          isFinal: true,
          timestamp: 3000,
        });
        emitServerEvent('agent_message', {
          type: 'done',
          threadId: 'other-thread',
          catId: 'opus',
          invocationId: 'exec-other-thread',
          errorCode: 'cancelled',
          isFinal: true,
          timestamp: 3001,
        });
      });
      expect(opusHits).toHaveBeenCalledTimes(0);
      expect(sonnetHits).toHaveBeenCalledTimes(0);

      await act(async () => {
        emitServerEvent('agent_message', {
          type: 'status',
          threadId: THREAD_ID,
          catId: 'opus',
          invocationId: 'exec-tracker-cancel',
          content: '正在停止，等待执行状态确认',
          timestamp: 3002,
        });
      });
      expect(opusHits).toHaveBeenCalledTimes(1);
      expect(sonnetHits).toHaveBeenCalledTimes(0);

      await act(async () => {
        emitServerEvent('agent_message', {
          type: 'done',
          threadId: THREAD_ID,
          catId: 'opus',
          invocationId: 'exec-process-owner-cancel',
          turnInvocationId: 'turn-process-owner-cancel',
          errorCode: 'cancelled',
          isFinal: true,
          timestamp: 3003,
        });
      });
      expect(opusHits).toHaveBeenCalledTimes(2);
      expect(sonnetHits).toHaveBeenCalledTimes(0);
    } finally {
      unsubOpus();
      unsubSonnet();
    }
  });
});

describe('memory socket refresh carrier', () => {
  it('dispatches scoped matter event only when matterId is present and never rebroadcasts to storage', async () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    mockSocket.removeAllListeners();
    const changed = vi.fn();
    const matterDetails: unknown[] = [];
    const onMatterChanged = (event: Event) => {
      matterDetails.push(event instanceof CustomEvent ? event.detail : null);
    };
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    window.addEventListener(MEMORY_CHANGED, changed);
    window.addEventListener(MATTER_MEMORY_CHANGED, onMatterChanged);
    await act(async () => root.render(<Host />));

    await act(async () => emitServerEvent('memory_matter_changed'));
    expect(changed).toHaveBeenCalledTimes(1);
    expect(matterDetails).toEqual([]);

    await act(async () => emitServerEvent('memory_matter_changed', { matterId: 'matter-socket-1' }));
    expect(changed).toHaveBeenCalledTimes(2);
    expect(matterDetails).toEqual([{ scope: 'matter', matterId: 'matter-socket-1' }]);

    expect(
      storage.mock.calls.some(
        ([key]) => key === MEMORY_CHANGED_STORAGE_KEY || key === MATTER_MEMORY_CHANGED_STORAGE_KEY,
      ),
    ).toBe(false);
    await act(async () => root.unmount());
    window.removeEventListener(MEMORY_CHANGED, changed);
    window.removeEventListener(MATTER_MEMORY_CHANGED, onMatterChanged);
    storage.mockRestore();
  });
});
