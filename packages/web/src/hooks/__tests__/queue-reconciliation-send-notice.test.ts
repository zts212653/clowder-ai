// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueueEntry } from '@/stores/chat-types';
import { useChatStore } from '@/stores/chatStore';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('@/utils/api-client', () => ({ apiFetch }));

import { reconcileThreadWithServer } from '../queue-reconciliation';
import { sendErrorNoticeId } from '../send-error-notice';

const THREAD = 'thread-reconnect-receipt';

function publishNotice(attemptId: string) {
  useChatStore.getState().addMessageToThread(THREAD, {
    id: sendErrorNoticeId(attemptId),
    type: 'system',
    variant: 'error',
    content: 'Failed to send message: timeout',
    timestamp: Date.now(),
  });
}

function errorIds(): string[] {
  return useChatStore
    .getState()
    .getThreadState(THREAD)
    .messages.filter((row) => row.variant === 'error')
    .map((row) => row.id);
}

function queueEntry(clientMessageId?: string): QueueEntry {
  return {
    id: 'queue:reconnect',
    threadId: THREAD,
    clientMessageId,
  } as QueueEntry;
}

function queueResponse(queue: QueueEntry[]) {
  return new Response(JSON.stringify({ queue, activeInvocations: [] }), { status: 200 });
}

beforeEach(() => {
  apiFetch.mockReset();
  useChatStore.setState({
    currentThreadId: THREAD,
    messages: [],
    queue: [],
    queueFull: false,
    queueFullSource: undefined,
    deletedMessageIds: {},
    threadStates: {},
  });
});

describe('reconnect Queue reconciliation settles the admitted send attempt', () => {
  it('removes the same attempt notice and keeps another failed attempt', async () => {
    publishNotice('reconnect-attempt');
    publishNotice('other-failed-attempt');
    apiFetch.mockResolvedValueOnce(queueResponse([queueEntry('reconnect-attempt')]));

    await reconcileThreadWithServer(THREAD, () => false, 'Reconnect');

    expect(errorIds()).toEqual([sendErrorNoticeId('other-failed-attempt')]);
    expect(useChatStore.getState().getThreadState(THREAD).queue).toHaveLength(1);
  });

  it('recovers missing History once after the queued first input retires, never while still waiting', async () => {
    const entry = { ...queueEntry('first'), from: { kind: 'user' as const, userId: 'owner' }, messageId: 'first-id' };
    useChatStore.setState({ queue: [entry], streamCatchUpVersionByThread: {} });
    const version = () => useChatStore.getState().streamCatchUpVersionByThread[THREAD] ?? 0;
    apiFetch.mockResolvedValueOnce(queueResponse([entry])).mockImplementation(() => Promise.resolve(queueResponse([])));

    await reconcileThreadWithServer(THREAD, () => false, 'Watchdog');
    expect(version()).toBe(0);
    await reconcileThreadWithServer(THREAD, () => true, 'Watchdog');
    expect(version()).toBe(0);
    await reconcileThreadWithServer(THREAD, () => false, 'Watchdog');
    expect(version()).toBe(1);
    expect(useChatStore.getState().messages).toEqual([]);
    await reconcileThreadWithServer(THREAD, () => false, 'Watchdog');
    expect(version()).toBe(1);
  });

  it('does not settle a notice when the Queue entry has no attempt key', async () => {
    publishNotice('reconnect-attempt');
    apiFetch.mockResolvedValueOnce(queueResponse([queueEntry()]));

    await reconcileThreadWithServer(THREAD, () => false, 'Reconnect');

    expect(errorIds()).toEqual([sendErrorNoticeId('reconnect-attempt')]);
  });
});
