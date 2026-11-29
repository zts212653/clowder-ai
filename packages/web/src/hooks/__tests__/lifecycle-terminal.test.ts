// @vitest-environment jsdom
/**
 * PR-3a (docs/plans/2026-11-05-hub-pr3-background-thread-contract.md 3.5–3.7): a user-room lifecycle
 * snapshot is the background thread's "this turn ended". Writing it and alerting are separate; only
 * a snapshot the store seam marked `applied` may alert.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@/stores/chat-types';
import { __resetOwnerMentionNotificationsForTests, useChatStore } from '@/stores/chatStore';
import { useToastStore } from '@/stores/toastStore';

const invalidateSidebarProjection = vi.fn(() => Promise.resolve(true));
vi.mock('@/utils/sidebar-thread-snapshot', () => ({
  invalidateSidebarProjection: () => invalidateSidebarProjection(),
}));
vi.mock('@/hooks/useCatData', () => ({
  getCachedCats: () => [{ id: 'cat-eqdvbcxw', displayName: '缅因猫', variantLabel: 'sol' }],
}));
vi.mock('@/lib/cat-display-name', () => ({
  formatCatDisplayName: (cat: { displayName: string; variantLabel?: string }) =>
    cat.variantLabel ? `${cat.displayName}（${cat.variantLabel}）` : cat.displayName,
}));

const { __resetLifecycleAlertsForTests, lifecycleCommitOf, observeLifecycleSnapshot } = await import(
  '../agent-messages/lifecycle-terminal'
);
const { writeStoredSnapshot } = await import('../named-message-writer');

type Status = 'processing' | 'completed' | 'failed' | 'canceled' | 'interrupted';

function response(status: Status, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'resp-1',
    type: 'assistant',
    from: { kind: 'agent', catId: 'opus' },
    catId: 'opus',
    content: '完整内容。'.repeat(40),
    timestamp: 100,
    extra: { stream: { invocationId: 'parent-1', turnInvocationId: 'turn-1' } },
    lifecycle: {
      kind: 'response',
      orderKey: '100:turn-1',
      invocationId: 'turn-1',
      targetId: 'opus',
      inputEntryIds: ['entry-1'],
      inputMessageIds: ['source-1'],
      status,
      startedAt: 90,
      ...(status === 'processing' ? {} : { completedAt: 120 }),
      ...(status === 'failed' ? { reason: 'provider exited' } : {}),
    },
    ...overrides,
  } as ChatMessage;
}

function deliveryFailure(): ChatMessage {
  return {
    id: 'failure-1',
    type: 'system',
    variant: 'error',
    content: '没有可用成员可以处理这条消息。',
    timestamp: 100,
    lifecycle: {
      kind: 'delivery_failure',
      orderKey: '100:source-1:failure',
      status: 'failed',
      sourceEntryId: 'entry-1',
      inputMessageId: 'source-1',
      requestedTargets: [],
      reason: 'no_available_target',
      createdAt: 100,
    },
  } as ChatMessage;
}

/** What the user-room handler does: write the snapshot into the store, then observe it. */
function observe(message: ChatMessage, options: { commit?: unknown; threadId?: string } = {}) {
  const threadId = options.threadId ?? 'thread-bg';
  writeStoredSnapshot(threadId, message);
  observeLifecycleSnapshot({ threadId, message, commit: lifecycleCommitOf(options.commit) });
}

/** A record this page already holds for the message before the snapshot arrives. */
function hold(message: ChatMessage, threadId = 'thread-bg') {
  useChatStore.getState().upsertLifecycleMessage(threadId, message);
}

const toasts = () => useToastStore.getState().toasts;

describe('lifecycle snapshot: background terminal alerts', () => {
  beforeEach(() => {
    useChatStore.setState({ currentThreadId: 'thread-open', threadStates: {} });
    useToastStore.setState({ toasts: [] });
    invalidateSidebarProjection.mockClear();
    __resetLifecycleAlertsForTests();
  });

  it('alerts once for an applied completion and keeps the whole answer', () => {
    const message = response('completed');
    observe(message, { commit: 'applied' });
    observe(message, { commit: 'applied' });

    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({ type: 'success', title: 'opus 完成', threadId: 'thread-bg' });
    expect(toasts()[0].message).toBe(message.content);
    expect(toasts()[0].reply).toEqual({ catId: message.catId, messageId: message.id });
  });

  it('projects the cached member name', () => {
    observe(response('completed', { catId: 'cat-eqdvbcxw' }), { commit: 'applied' });
    expect(toasts()[0].title).toBe('缅因猫（sol） 完成');
  });

  it('does not alert a replayed terminal, even with nothing cached here', () => {
    observe(response('completed'), { commit: 'replayed' });
    expect(toasts()).toHaveLength(0);
  });

  it('does not alert an unmarked snapshot that an exit still emits itself', () => {
    observe(response('completed'));
    expect(toasts()).toHaveLength(0);
  });

  it('alerts once whichever order the unmarked and the applied snapshot of one terminal arrive in', () => {
    // The seam resolves its owner room asynchronously, so the exit's own unmarked snapshot can
    // write the terminal into the store before the applied one lands.
    observe(response('completed'));
    expect(toasts()).toHaveLength(0);
    observe(response('completed'), { commit: 'applied' });
    observe(response('completed'), { commit: 'applied' });
    expect(toasts()).toHaveLength(1);

    observe(response('completed', { id: 'resp-2' }), { commit: 'applied' });
    observe(response('completed', { id: 'resp-2' }));
    expect(toasts()).toHaveLength(2);
  });

  it('alerts a response that so far had only streamed body and no lifecycle', () => {
    hold({ ...response('completed'), lifecycle: undefined, isStreaming: true } as ChatMessage);
    observe(response('completed'), { commit: 'applied' });
    expect(toasts()).toHaveLength(1);
  });

  it('alerts processing → failed and interrupted as errors', () => {
    hold(response('processing'));
    observe(response('failed'), { commit: 'applied' });
    observe(response('interrupted', { id: 'resp-2' }), { commit: 'applied' });

    expect(toasts().map((toast) => [toast.type, toast.title, toast.message])).toEqual([
      ['error', 'opus 出错', 'provider exited'],
      ['error', 'opus 出错', response('interrupted').content],
    ]);
  });

  it('does not alert a cancel', () => {
    hold(response('processing'));
    observe(response('canceled'), { commit: 'applied' });
    expect(toasts()).toHaveLength(0);
  });

  it('alerts an applied delivery failure', () => {
    observe(deliveryFailure(), { commit: 'applied' });
    expect(toasts()).toEqual([
      expect.objectContaining({ type: 'error', title: '出错', message: '没有可用成员可以处理这条消息。' }),
    ]);
  });

  it('does not alert the open thread but still refreshes the Sidebar', () => {
    observe(response('completed'), { commit: 'applied', threadId: 'thread-open' });
    expect(toasts()).toHaveLength(0);
    expect(invalidateSidebarProjection).toHaveBeenCalledOnce();
  });

  it('refreshes the Sidebar on any terminal, marked or not, and never on processing', () => {
    observe(response('processing'), { commit: 'applied' });
    expect(invalidateSidebarProjection).not.toHaveBeenCalled();

    observe(response('completed'));
    observe(deliveryFailure(), { commit: 'replayed' });
    expect(invalidateSidebarProjection).toHaveBeenCalledTimes(2);
  });
});

describe('lifecycle snapshot: background slot ending', () => {
  beforeEach(() => {
    useChatStore.setState({ currentThreadId: 'thread-open', threadStates: {} });
    useToastStore.setState({ toasts: [] });
    invalidateSidebarProjection.mockClear();
    __resetLifecycleAlertsForTests();
  });

  it('ends the slot this turn held and leaves a newer turn of the same cat alone', () => {
    const store = useChatStore.getState();
    store.addThreadActiveInvocation('thread-bg', 'parent-1', 'opus', 'execute', 90);
    store.addThreadActiveInvocation('thread-bg', 'parent-2', 'opus', 'execute', 130);

    observe(response('completed'), { commit: 'applied' });

    const slots = useChatStore.getState().getThreadState('thread-bg').activeInvocations;
    expect(Object.keys(slots ?? {})).toEqual(['parent-2']);
  });

  it('leaves the hydrated placeholder of a newer run when an older run ends', () => {
    // Reconnect hydration stood the cat's current run up as a placeholder; catInvocations names it.
    const store = useChatStore.getState();
    store.addThreadActiveInvocation('thread-bg', 'hydrated-opus', 'opus', 'execute', 300);
    store.setThreadCatInvocation('thread-bg', 'opus', { invocationId: 'parent-2', turnInvocationId: 'turn-2' });

    // An old run's terminal, as a replay repair, an unmarked exit snapshot, or even a fresh commit.
    observe(response('completed'), { commit: 'replayed' });
    observe(response('completed', { id: 'resp-1b' }));
    observe(response('failed', { id: 'resp-1c' }), { commit: 'applied' });

    const thread = useChatStore.getState().getThreadState('thread-bg');
    expect(Object.keys(thread.activeInvocations ?? {})).toEqual(['hydrated-opus']);
    expect(thread.catInvocations.opus).toMatchObject({ invocationId: 'parent-2', turnInvocationId: 'turn-2' });
    // Ending the slot and alerting are separate: a fresh commit of the old run still alerts.
    expect(toasts()).toHaveLength(1);
    expect(invalidateSidebarProjection).toHaveBeenCalledTimes(3);
  });

  it('still sweeps the placeholder when catInvocations names this very turn', () => {
    const store = useChatStore.getState();
    store.addThreadActiveInvocation('thread-bg', 'hydrated-opus', 'opus', 'execute', 300);
    store.setThreadCatInvocation('thread-bg', 'opus', { invocationId: 'parent-1', turnInvocationId: 'turn-1' });

    observe(response('completed'), { commit: 'replayed' });

    const thread = useChatStore.getState().getThreadState('thread-bg');
    expect(Object.keys(thread.activeInvocations ?? {})).toEqual([]);
    expect(thread.catInvocations.opus?.invocationId).toBeUndefined();
  });

  it('ends nothing when the snapshot carries no parent liveness id', () => {
    const store = useChatStore.getState();
    store.addThreadActiveInvocation('thread-bg', 'parent-2', 'opus', 'execute', 130);

    observe(response('completed', { extra: {} }), { commit: 'applied' });

    expect(Object.keys(useChatStore.getState().getThreadState('thread-bg').activeInvocations ?? {})).toEqual([
      'parent-2',
    ]);
  });
});

describe('lifecycle snapshot: background owner mention alerts', () => {
  const shown: Array<{ title: string; tag?: string }> = [];
  class FakeNotification {
    static permission = 'granted';
    static requestPermission = vi.fn();
    onclick: (() => void) | null = null;
    constructor(title: string, options?: { tag?: string }) {
      shown.push({ title, tag: options?.tag });
    }
    close() {}
  }

  let originalNotification: unknown;

  beforeEach(() => {
    originalNotification = (window as unknown as { Notification?: unknown }).Notification;
    (window as unknown as { Notification: unknown }).Notification = FakeNotification;
    (globalThis as unknown as { Notification: unknown }).Notification = FakeNotification;
    shown.length = 0;
    useChatStore.setState({
      currentThreadId: 'thread-open',
      threadStates: {},
      threads: [
        {
          id: 'thread-bg',
          title: 'A5 指挥线',
          createdAt: 1,
          updatedAt: 1,
        } as never,
      ],
    });
    useToastStore.setState({ toasts: [] });
    invalidateSidebarProjection.mockClear();
    __resetLifecycleAlertsForTests();
    __resetOwnerMentionNotificationsForTests();
  });

  afterEach(() => {
    (window as unknown as { Notification?: unknown }).Notification = originalNotification;
    (globalThis as unknown as { Notification?: unknown }).Notification = originalNotification;
    vi.restoreAllMocks();
  });

  it('notifies desktop, marks background hasUserMention, and shows a persistent mention toast on applied @user completion', () => {
    const message = response('completed', {
      id: 'resp-mention-1',
      catId: 'cat-eqdvbcxw',
      content: '@co-creator A5 指挥线需要你拍板',
      mentionsUser: true,
    });

    observe(message, { commit: 'applied' });

    expect(shown).toEqual([{ title: '缅因猫（sol） @ 了你', tag: 'cocreator-mention-resp-mention-1' }]);
    const bgState = useChatStore.getState().getThreadState('thread-bg');
    expect(bgState.hasUserMention).toBe(true);
    expect(bgState.unreadCount).toBeGreaterThanOrEqual(1);

    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({
      type: 'mention',
      title: '缅因猫（sol） @ 了你',
      contextLabel: 'A5 指挥线',
      message: '@co-creator A5 指挥线需要你拍板',
      duration: 0,
      pinned: true,
      action: {
        label: '跳到消息',
        threadId: 'thread-bg',
        messageId: 'resp-mention-1',
      },
    });
    expect(toasts()[0].threadId).toBeUndefined();
  });

  it('leaves non-mention background completions unchanged (no desktop notification, no red dot, 5s success toast)', () => {
    const message = response('completed', { id: 'resp-normal-1', content: '普通回复完成' });

    observe(message, { commit: 'applied' });

    expect(shown).toHaveLength(0);
    expect(useChatStore.getState().getThreadState('thread-bg').hasUserMention).toBe(false);
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({
      type: 'success',
      title: 'opus 完成',
      message: '普通回复完成',
      threadId: 'thread-bg',
      duration: 5000,
    });
  });

  it('alerts only once across processing, unmarked, duplicate applied, and replayed snapshots of one reply', () => {
    const processing = response('processing', {
      id: 'resp-multi-1',
      content: '@co-creator 草稿中…',
      mentionsUser: true,
    });
    const completed = response('completed', {
      id: 'resp-multi-1',
      content: '@co-creator 终稿请看',
      mentionsUser: true,
    });

    observe(processing, { commit: 'applied' });
    expect(shown).toHaveLength(0);
    expect(useChatStore.getState().getThreadState('thread-bg').hasUserMention).toBe(false);
    expect(toasts()).toHaveLength(0);

    observe(completed);
    expect(shown).toHaveLength(0);
    expect(toasts()).toHaveLength(0);

    observe(completed, { commit: 'applied' });
    observe(completed, { commit: 'applied' });
    observe(completed, { commit: 'replayed' });

    expect(shown).toHaveLength(1);
    expect(toasts()).toHaveLength(1);
    expect(useChatStore.getState().getThreadState('thread-bg').hasUserMention).toBe(true);
  });

  it('suppresses desktop notification, red dot, and mention toast for whisper replies', () => {
    const whisper = response('completed', {
      id: 'resp-whisper-1',
      content: '@co-creator 悄悄话',
      mentionsUser: true,
      visibility: 'whisper',
    });

    observe(whisper, { commit: 'applied' });

    expect(shown).toHaveLength(0);
    expect(useChatStore.getState().getThreadState('thread-bg').hasUserMention).toBe(false);
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({
      type: 'success',
      title: 'opus 完成',
      threadId: 'thread-bg',
      duration: 5000,
    });
  });

  it('does not notify or mark red dot for a replayed terminal mention', () => {
    const replayed = response('completed', {
      id: 'resp-replay-1',
      content: '@co-creator 旧消息补发',
      mentionsUser: true,
    });

    observe(replayed, { commit: 'replayed' });

    expect(shown).toHaveLength(0);
    expect(useChatStore.getState().getThreadState('thread-bg').hasUserMention).toBe(false);
    expect(toasts()).toHaveLength(0);
  });

  it('notifies desktop for an open-thread mention only while the page is unfocused, without background toast or red dot', () => {
    const focusSpy = vi.spyOn(document, 'hasFocus');
    focusSpy.mockReturnValue(true);

    observe(
      response('completed', { id: 'resp-open-focused', content: '@co-creator 当前页已聚焦', mentionsUser: true }),
      {
        commit: 'applied',
        threadId: 'thread-open',
      },
    );
    expect(shown).toHaveLength(0);
    expect(toasts()).toHaveLength(0);

    focusSpy.mockReturnValue(false);
    observe(
      response('completed', { id: 'resp-open-blurred', content: '@co-creator 当前页在后台', mentionsUser: true }),
      {
        commit: 'applied',
        threadId: 'thread-open',
      },
    );
    expect(shown).toEqual([{ title: 'opus @ 了你', tag: 'cocreator-mention-resp-open-blurred' }]);
    expect(toasts()).toHaveLength(0);
    expect(useChatStore.getState().getThreadState('thread-open').hasUserMention).toBe(false);
  });

  it('keeps the pinned mention toast even when >10 transient completion toasts arrive afterward', () => {
    observe(
      response('completed', {
        id: 'resp-mention-pinned',
        content: '@co-creator 重要提醒',
        mentionsUser: true,
      }),
      { commit: 'applied' },
    );

    for (let index = 0; index < 12; index += 1) {
      observe(response('completed', { id: `resp-transient-${index}`, content: `完成 ${index}` }), {
        commit: 'applied',
      });
    }

    expect(
      toasts().some((toast) => toast.type === 'mention' && toast.action?.messageId === 'resp-mention-pinned'),
    ).toBe(true);
  });
});
