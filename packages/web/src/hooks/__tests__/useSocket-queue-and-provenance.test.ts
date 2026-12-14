/**
 * Consolidated pure-unit `useSocket` queue, stream-replay, and cancel-provenance tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@/stores/chat-types';
import { useChatStore } from '@/stores/chatStore';
import { writeStoredSnapshot, writeStreamText } from '../named-message-writer';
import { type StreamReplay, StreamReplayItem } from '../response-stream-replay';
import { emitExplicitCancel, newCancelIdentity } from '../useSocket-cancel-provenance';
import { createAgentMessageCoalescer } from '../useSocket-message-coalescer';
import { createStreamReplayRelay, dispatchAgentQueueItem } from '../useSocket-stream-replay';

async function drainMicrotasks(ticks = 50): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

describe('useSocket explicit cancel provenance', () => {
  it('uses the native randomUUID implementation when available', () => {
    const originalCrypto = globalThis.crypto;
    const randomUUID = vi.fn(() => '00112233-4455-4677-8899-aabbccddeeff');
    const getRandomValues = vi.fn();
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: { getRandomValues, randomUUID },
    });

    try {
      expect(newCancelIdentity('client')).toBe('client-00112233-4455-4677-8899-aabbccddeeff');
      expect(randomUUID).toHaveBeenCalledOnce();
      expect(getRandomValues).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(globalThis, 'crypto', { configurable: true, value: originalCrypto });
    }
  });

  it('uses browser random bytes for a UUIDv4 identity when randomUUID is unavailable', () => {
    const originalCrypto = globalThis.crypto;
    const getRandomValues = vi.fn((bytes: Uint8Array) => {
      bytes.set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
      return bytes;
    });
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: { getRandomValues, randomUUID: undefined },
    });

    try {
      expect(newCancelIdentity('action')).toBe('action-00010203-0405-4607-8809-0a0b0c0d0e0f');
      expect(getRandomValues).toHaveBeenCalledOnce();
      expect(getRandomValues.mock.calls[0]?.[0]).toBeInstanceOf(Uint8Array);
      expect(getRandomValues.mock.calls[0]?.[0]).toHaveLength(16);
    } finally {
      Object.defineProperty(globalThis, 'crypto', { configurable: true, value: originalCrypto });
    }
  });

  it('IR-9: sends a volatile attributed action only while connected', () => {
    const emit = vi.fn();
    const socket = { connected: true, volatile: { emit } };

    const sent = emitExplicitCancel(socket, {
      threadId: 'thread-1',
      catId: 'fable5',
      clientInstanceId: 'client-1',
      actionId: 'action-1',
      intent: { sourceControl: 'chat_input_action', gesture: 'pointer', trustedGesture: true },
    });

    expect(sent).toBe(true);
    expect(emit).toHaveBeenCalledWith('cancel_invocation', {
      threadId: 'thread-1',
      catId: 'fable5',
      origin: 'explicit_stop',
      actionId: 'action-1',
      clientInstanceId: 'client-1',
      sourceControl: 'chat_input_action',
      gesture: 'pointer',
      trustedGesture: true,
    });
  });

  it('drops a cancel that was not produced by a trusted browser gesture', () => {
    const emit = vi.fn();
    const socket = { connected: true, volatile: { emit } };

    const sent = emitExplicitCancel(socket, {
      threadId: 'thread-1',
      clientInstanceId: 'client-1',
      actionId: 'action-untrusted',
      intent: { sourceControl: 'chat_input_banner', gesture: 'pointer', trustedGesture: false },
    });

    expect(sent).toBe(false);
    expect(emit).not.toHaveBeenCalled();
  });

  it('IR-9: drops stop while disconnected so Socket.IO cannot replay it on reconnect', () => {
    const emit = vi.fn();
    const socket = { connected: false, volatile: { emit } };

    const sent = emitExplicitCancel(socket, {
      threadId: 'thread-1',
      clientInstanceId: 'client-1',
      actionId: 'action-2',
      intent: { sourceControl: 'parallel_status_bar', gesture: 'keyboard', trustedGesture: true },
    });

    expect(sent).toBe(false);
    expect(emit).not.toHaveBeenCalled();
  });
});

describe('createStreamReplayRelay and dispatchAgentQueueItem', () => {
  const T = 'relay-thread';
  const replayFor = (joinId: string, threadId = T): StreamReplay => ({ threadId, joinId, responses: [] });

  function relay() {
    const calls: string[] = [];
    const enqueued: StreamReplayItem[] = [];
    const subject = createStreamReplayRelay({
      runningResponses: () => new Set(),
      enqueue: (item) => {
        calls.push(`enqueue:${item.replay.joinId}`);
        enqueued.push(item);
      },
      beginRecovery: (threadId) => calls.push(`recovery:${threadId}`),
      requestCatchUp: (threadId) => calls.push(`catch-up:${threadId}`),
    });
    return { subject, calls, enqueued };
  }

  it('applies a replay with the confirmation of the join it was sent under', () => {
    const { subject, calls } = relay();
    subject.received(replayFor('j1'));
    subject.confirmed(`thread:${T}`, { joinId: 'j1', firstInNeededPeriod: true });
    expect(calls).toEqual([`recovery:${T}`, 'enqueue:j1', `catch-up:${T}`]);
  });

  it('drops a replay sent for a join the page gave up on', () => {
    const { subject, calls } = relay();
    subject.received(replayFor('j1'));
    subject.received(replayFor('j2'));
    subject.confirmed(`thread:${T}`, { joinId: 'j1', firstInNeededPeriod: false });
    expect(calls).toEqual([`catch-up:${T}`]);
    subject.confirmed(`thread:${T}`, { joinId: 'j2', firstInNeededPeriod: false });
    expect(calls).toEqual([`catch-up:${T}`, `catch-up:${T}`]);
  });

  it('applies nothing for an older server that names no join, and still catches up', () => {
    const { subject, calls } = relay();
    subject.confirmed(`thread:${T}`, { firstInNeededPeriod: true });
    expect(calls).toEqual([`recovery:${T}`, `catch-up:${T}`]);
  });

  it('forgets replays of a lost connection and ignores rooms other than threads', () => {
    const { subject, calls } = relay();
    subject.received(replayFor('j1'));
    subject.reset();
    subject.confirmed(`thread:${T}`, { joinId: 'j1', firstInNeededPeriod: false });
    subject.confirmed('workspace:global', { firstInNeededPeriod: true });
    expect(calls).toEqual([`catch-up:${T}`]);
  });

  it('ignores a payload that is not a replay', () => {
    const { subject, calls } = relay();
    subject.received({ threadId: T });
    subject.received(null);
    subject.confirmed(`thread:${T}`, { joinId: 'undefined', firstInNeededPeriod: false });
    expect(calls).toEqual([`catch-up:${T}`]);
  });

  it('keeps a replay in order with the live events around it', async () => {
    useChatStore.setState({ currentThreadId: 'elsewhere', messages: [], threadStates: {} });
    const response = {
      id: 'r',
      type: 'assistant',
      catId: 'opus',
      origin: 'stream',
      content: '',
      timestamp: 1,
      isStreaming: true,
      lifecycle: {
        kind: 'response',
        orderKey: '1:turn',
        invocationId: 'turn',
        targetId: 'opus',
        inputEntryIds: [],
        inputMessageIds: [],
        status: 'processing',
        startedAt: 1,
      },
    } as ChatMessage;
    writeStoredSnapshot(T, response);
    const target = { threadId: T, messageId: 'r', catId: 'opus' };
    const onMessage = vi.fn((message: { content?: string }) =>
      writeStreamText(target, { content: message.content ?? '' }),
    );
    const queue = createAgentMessageCoalescer((item) => dispatchAgentQueueItem(item, onMessage));
    const text = (content: string) => ({ type: 'text', catId: 'opus', messageId: 'r', content, threadId: T });

    queue.push(text('X|'));
    queue.push(
      new StreamReplayItem({
        threadId: T,
        joinId: 'j',
        responses: [
          {
            messageId: 'r',
            catId: 'opus',
            timestamp: 1,
            events: [text('A|'), text('X|')] as unknown as StreamReplay['responses'][0]['events'],
            complete: true,
            nextIndex: 2,
          },
        ],
      }),
    );
    queue.push(text('Y|'));
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();

    expect(
      useChatStore
        .getState()
        .getThreadState(T)
        .messages.find((message) => message.id === 'r')?.content,
    ).toBe('A|X|Y|');
    expect(onMessage).toHaveBeenCalledTimes(2);
  });
});

describe('createAgentMessageCoalescer', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('200 synchronous pushes → handler called exactly 200× after microtask drain', async () => {
    const handler = vi.fn();
    const coalescer = createAgentMessageCoalescer(handler);
    for (let i = 0; i < 200; i++) coalescer.push({ type: 'text', seq: i + 1, threadId: 'thread-burst' });
    expect(handler).not.toHaveBeenCalled();
    await drainMicrotasks();
    expect(handler).toHaveBeenCalledTimes(200);
  });

  it('preserves push order through the chunked flush', async () => {
    const received: number[] = [];
    const coalescer = createAgentMessageCoalescer((msg: unknown) => {
      received.push((msg as { seq: number }).seq);
    });
    for (let i = 1; i <= 50; i++) coalescer.push({ seq: i });
    await drainMicrotasks();
    expect(received).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });

  it('events arriving across macrotask boundaries flush independently', async () => {
    const handler = vi.fn();
    const coalescer = createAgentMessageCoalescer(handler);
    coalescer.push({ seq: 1 });
    coalescer.push({ seq: 2 });
    await drainMicrotasks();
    expect(handler).toHaveBeenCalledTimes(2);

    coalescer.push({ seq: 3 });
    await drainMicrotasks();
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it('only one microtask chain is scheduled per burst (flushScheduled guard)', async () => {
    const handler = vi.fn();
    const coalescer = createAgentMessageCoalescer(handler);
    for (let i = 0; i < 10; i++) coalescer.push({ seq: i });
    await drainMicrotasks();
    expect(handler).toHaveBeenCalledTimes(10);

    handler.mockClear();
    for (let i = 0; i < 10; i++) coalescer.push({ seq: i + 10 });
    expect(handler).not.toHaveBeenCalled();
    await drainMicrotasks();
    expect(handler).toHaveBeenCalledTimes(10);
  });

  it('chunks events to stay under React nested update limit', async () => {
    const handler = vi.fn();
    const coalescer = createAgentMessageCoalescer(handler);
    for (let i = 0; i < 20; i++) coalescer.push({ seq: i + 1 });

    await Promise.resolve();
    expect(handler).toHaveBeenCalledTimes(6);
    await Promise.resolve();
    expect(handler).toHaveBeenCalledTimes(12);
    await Promise.resolve();
    expect(handler).toHaveBeenCalledTimes(18);
    await Promise.resolve();
    expect(handler).toHaveBeenCalledTimes(20);
  });

  it('processes full 200-event burst without dropping events', async () => {
    const handler = vi.fn();
    const coalescer = createAgentMessageCoalescer(handler);
    expect(() => {
      for (let i = 0; i < 200; i++) coalescer.push({ type: 'text', seq: i + 1, threadId: 'thread-burst' });
    }).not.toThrow();
    await drainMicrotasks();
    expect(handler).toHaveBeenCalledTimes(200);
  });

  it('new events pushed during flush are processed in subsequent chunks', async () => {
    const received: number[] = [];
    const coalescer = createAgentMessageCoalescer((msg: unknown) => {
      const seq = (msg as { seq: number }).seq;
      received.push(seq);
      if (seq === 3) coalescer.push({ seq: 99 });
    });
    for (let i = 1; i <= 5; i++) coalescer.push({ seq: i });
    await drainMicrotasks();
    expect(received).toHaveLength(6);
    expect(received).toContain(99);
    expect(received.indexOf(99)).toBeGreaterThan(received.indexOf(3));
  });
});
