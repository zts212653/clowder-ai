/**
 * Consolidated real-store `useAgentMessages` regressions (no store mocks):
 * - Thread-switch isolation for background events (F173 AC-B4)
 * - Background `provider_capability` silent consumption + semantic projections (#939)
 * - Thinking-first placeholder metadata & usage flow (F045)
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { configureDebug } from '@/debug/invocationEventDebug';
import { type BackgroundAgentMessage, handleBackgroundAgentMessage } from '@/hooks/useAgentMessages';
import type { TokenUsage } from '@/stores/chat-types';
import { useChatStore } from '@/stores/chatStore';
import { useToastStore } from '@/stores/toastStore';

let bgSeq = 0;

function resetRealStore(currentThreadId: string) {
  configureDebug({ enabled: false });
  useChatStore.setState({
    messages: [],
    isLoading: false,
    isLoadingHistory: false,
    hasMore: true,
    hasActiveInvocation: false,
    intentMode: null,
    targetCats: [],
    catStatuses: {},
    catInvocations: {},
    activeInvocations: {},
    threadStates: {},
    viewMode: 'single',
    splitPaneThreadIds: [],
    splitPaneTargetId: null,
    currentThreadId,
    currentProjectPath: 'default',
    threads: [],
    isLoadingThreads: false,
  });
  useToastStore.setState({ toasts: [] });
  bgSeq = 0;
}

function dispatchBg(msg: BackgroundAgentMessage) {
  handleBackgroundAgentMessage(msg, {
    store: useChatStore.getState(),
    nextBgSeq: () => bgSeq++,
    addToast: (toast) => useToastStore.getState().addToast(toast),
  });
}

describe('F173 AC-B4 — thread switch ghost-bubble isolation', () => {
  beforeEach(() => resetRealStore('thread-a'));

  it('stream chunk for non-current thread updates threadStates only, never flat', () => {
    const now = Date.now();
    useChatStore.getState().addMessageToThread('thread-a', {
      id: 'resp-a',
      type: 'assistant',
      catId: 'opus',
      content: 'hello',
      timestamp: now,
      isStreaming: true,
      origin: 'stream',
      extra: { stream: { invocationId: 'inv-a' } },
    });

    useChatStore.getState().setCurrentThread('thread-b');
    expect(useChatStore.getState().currentThreadId).toBe('thread-b');
    expect(useChatStore.getState().messages).toHaveLength(0);

    dispatchBg({
      type: 'text',
      catId: 'opus',
      threadId: 'thread-a',
      content: ' world',
      origin: 'stream',
      messageId: 'resp-a',
      timestamp: now + 1,
      invocationId: 'inv-a',
    });

    const tsA = useChatStore.getState().getThreadState('thread-a');
    expect(tsA.messages).toHaveLength(1);
    expect(tsA.messages[0].id).toBe('resp-a');
    expect(tsA.messages[0].content).toBe('hello world');

    const flat = useChatStore.getState();
    expect(flat.currentThreadId).toBe('thread-b');
    expect(flat.messages).toHaveLength(0);
  });

  it('concurrent streams in two threads stay isolated across switch', () => {
    const now = Date.now();
    useChatStore.getState().addMessageToThread('thread-a', {
      id: 'resp-a',
      type: 'assistant',
      catId: 'opus',
      content: 'A:',
      timestamp: now,
      isStreaming: true,
      origin: 'stream',
      extra: { stream: { invocationId: 'inv-a' } },
    });
    useChatStore.getState().addMessageToThread('thread-b', {
      id: 'resp-b',
      type: 'assistant',
      catId: 'opus',
      content: 'B:',
      timestamp: now,
      isStreaming: true,
      origin: 'stream',
      extra: { stream: { invocationId: 'inv-b' } },
    });

    useChatStore.getState().setCurrentThread('thread-b');

    dispatchBg({
      type: 'text',
      catId: 'opus',
      threadId: 'thread-a',
      content: ' aaa',
      origin: 'stream',
      messageId: 'resp-a',
      timestamp: now + 1,
      invocationId: 'inv-a',
    });
    dispatchBg({
      type: 'text',
      catId: 'opus',
      threadId: 'thread-b',
      content: ' bbb',
      origin: 'stream',
      messageId: 'resp-b',
      timestamp: now + 2,
      invocationId: 'inv-b',
    });
    dispatchBg({
      type: 'text',
      catId: 'opus',
      threadId: 'thread-a',
      content: ' aaa2',
      origin: 'stream',
      messageId: 'resp-a',
      timestamp: now + 3,
      invocationId: 'inv-a',
    });

    const tsA = useChatStore.getState().getThreadState('thread-a');
    const tsB = useChatStore.getState().getThreadState('thread-b');
    expect(tsA.messages).toHaveLength(1);
    expect(tsA.messages[0].id).toBe('resp-a');
    expect(tsA.messages[0].content).toBe('A: aaa aaa2');
    expect(tsB.messages).toHaveLength(1);
    expect(tsB.messages[0].id).toBe('resp-b');
    expect(tsB.messages[0].content).toBe('B: bbb');
  });

  it('done event for previous thread after switch finalizes that thread, not the current one', () => {
    const now = Date.now();
    useChatStore.getState().addMessageToThread('thread-a', {
      id: 'resp-a',
      type: 'assistant',
      catId: 'opus',
      content: 'hello',
      timestamp: now,
      isStreaming: true,
      origin: 'stream',
      extra: { stream: { invocationId: 'inv-a' } },
    });
    useChatStore.getState().updateThreadCatStatus('thread-a', 'opus', 'streaming');

    dispatchBg({
      type: 'text',
      catId: 'opus',
      threadId: 'thread-a',
      content: ' more',
      origin: 'stream',
      messageId: 'resp-a',
      timestamp: now + 1,
      invocationId: 'inv-a',
    });

    useChatStore.getState().setCurrentThread('thread-b');
    expect(useChatStore.getState().currentThreadId).toBe('thread-b');

    dispatchBg({
      type: 'done',
      catId: 'opus',
      threadId: 'thread-a',
      messageId: 'resp-a',
      timestamp: now + 2,
      invocationId: 'inv-a',
    });

    const tsA = useChatStore.getState().getThreadState('thread-a');
    expect(tsA.catStatuses.opus).toBe('done');
    expect(tsA.messages[0].isStreaming).toBe(false);
    expect(useChatStore.getState().catStatuses.opus).toBeUndefined();
  });
});

describe('#939 part A (background chain): provider_capability silent consume + invocation snapshot', () => {
  beforeEach(() => resetRealStore('thread-bg'));

  it('projects provider-neutral warning through the same registry in a background thread', () => {
    dispatchBg({
      type: 'system_info',
      catId: 'codex',
      threadId: 'thread-bg',
      content: '{"method":"raw/provider/warning"}',
      semanticEvent: {
        v: 1,
        id: 'warning-background-1',
        kind: 'warning',
        occurredAt: 1700000000000,
        category: 'safety',
        severity: 'warning',
        message: '受保护操作已拒绝。',
        provenance: { provider: 'codex', carrier: 'app_server', nativeType: 'warning' },
      },
      timestamp: 1700000000000,
    });

    expect(useChatStore.getState().getThreadState('thread-bg').messages).toEqual([
      expect.objectContaining({
        id: 'semantic:warning-background-1',
        type: 'system',
        content: '警告：受保护操作已拒绝。',
      }),
    ]);
  });

  it('keeps plan visible in a background timeline until a real Workspace host owns it', () => {
    dispatchBg({
      type: 'provider_signal',
      catId: 'codex',
      threadId: 'thread-bg',
      content: 'raw plan copy must not become a system bubble',
      semanticEvent: {
        v: 1,
        id: 'plan-background-1',
        kind: 'plan',
        occurredAt: 1700000000000,
        stage: 'updated',
        text: 'Locate the contract, then fix it.',
      },
      timestamp: 1700000000000,
    });

    expect(useChatStore.getState().getThreadState('thread-bg').messages).toEqual([
      expect.objectContaining({
        id: 'semantic:plan-background-1',
        type: 'system',
        content: 'Locate the contract, then fix it.',
      }),
    ]);
  });

  it('background chain consumes provider_capability silently and stores on thread invocation snapshot', () => {
    dispatchBg({
      type: 'system_info',
      catId: 'kimi',
      threadId: 'thread-bg',
      content: JSON.stringify({
        type: 'provider_capability',
        capability: 'thinking',
        status: 'unavailable',
        provider: 'kimi',
        reason: 'kimi-cli 本次流式输出未提供可解析的 think/reasoning 内容',
      }),
      timestamp: 1700000000000,
    });

    const ts = useChatStore.getState().getThreadState('thread-bg');
    expect(ts.messages.filter((m: { type: string }) => m.type === 'system').length).toBe(0);
    expect(ts.catInvocations.kimi?.providerCapabilities?.thinking).toEqual(
      expect.objectContaining({
        status: 'unavailable',
        provider: 'kimi',
        reason: expect.stringContaining('think/reasoning'),
      }),
    );
  });

  it('background chain merges multiple capabilities on the same cat without clobbering', () => {
    dispatchBg({
      type: 'system_info',
      catId: 'kimi',
      threadId: 'thread-bg',
      content: JSON.stringify({
        type: 'provider_capability',
        capability: 'thinking',
        status: 'unavailable',
        provider: 'kimi',
        reason: 'reason-thinking',
      }),
      timestamp: 1700000000001,
    });
    dispatchBg({
      type: 'system_info',
      catId: 'kimi',
      threadId: 'thread-bg',
      content: JSON.stringify({
        type: 'provider_capability',
        capability: 'image_input',
        status: 'limited',
        provider: 'kimi',
        reason: 'reason-image',
      }),
      timestamp: 1700000000002,
    });

    const ts = useChatStore.getState().getThreadState('thread-bg');
    expect(ts.messages.filter((m: { type: string }) => m.type === 'system').length).toBe(0);
    expect(ts.catInvocations.kimi?.providerCapabilities).toEqual(
      expect.objectContaining({
        thinking: expect.objectContaining({ reason: 'reason-thinking' }),
        image_input: expect.objectContaining({ reason: 'reason-image', status: 'limited' }),
      }),
    );
  });

  it('background chain coerces unknown status to "unavailable" rather than surfacing raw JSON', () => {
    dispatchBg({
      type: 'system_info',
      catId: 'kimi',
      threadId: 'thread-bg',
      content: JSON.stringify({
        type: 'provider_capability',
        capability: 'thinking',
        status: 'mystery-value-from-new-backend',
        provider: 'kimi',
        reason: 'unknown status from a new backend version',
      }),
      timestamp: 1700000000003,
    });

    const ts = useChatStore.getState().getThreadState('thread-bg');
    expect(ts.messages.filter((m: { type: string }) => m.type === 'system').length).toBe(0);
    expect(ts.catInvocations.kimi?.providerCapabilities?.thinking?.status).toBe('unavailable');
  });
});

describe('F045: thinking-first placeholder metadata flow', () => {
  const THREAD_ID = 'thread-active';
  const CAT_ID = 'opus';
  const MSG_ID = 'resp-1';

  function findResponse() {
    const message = useChatStore.getState().messages.find((m) => m.id === MSG_ID);
    if (!message) throw new Error(`expected message ${MSG_ID}`);
    return message;
  }

  beforeEach(() => resetRealStore(THREAD_ID));

  it('RED→GREEN: metadata and usage survive the thinking→text→usage sequence', () => {
    const store = useChatStore.getState();

    store.addMessageToThread(THREAD_ID, {
      id: MSG_ID,
      type: 'assistant',
      catId: CAT_ID,
      content: '',
      origin: 'stream',
      timestamp: Date.now(),
      isStreaming: true,
    });
    store.setThreadMessageThinking(THREAD_ID, MSG_ID, 'I am planning my response...');

    const afterThinking = findResponse();
    expect(afterThinking.thinking).toBe('I am planning my response...');
    expect(afterThinking.metadata).toBeUndefined();

    const metadata = { provider: 'anthropic', model: 'claude-opus-4-5-20250514' };
    store.appendToThreadMessage(THREAD_ID, MSG_ID, 'Hello, I am responding.');
    store.setThreadMessageMetadata(THREAD_ID, MSG_ID, metadata);

    const afterText = findResponse();
    expect(afterText.content).toBe('Hello, I am responding.');
    expect(afterText.metadata?.provider).toBe('anthropic');

    const usage: TokenUsage = { inputTokens: 100, outputTokens: 50 };
    store.setThreadMessageUsage(THREAD_ID, MSG_ID, usage);

    expect(findResponse().metadata?.usage).toEqual(usage);
  });

  it('setMessageMetadata skips when metadata already exists (streaming perf guard)', () => {
    const store = useChatStore.getState();
    store.addMessage({
      id: MSG_ID,
      type: 'assistant',
      catId: CAT_ID,
      content: 'hi',
      origin: 'stream',
      metadata: { provider: 'anthropic', model: 'claude-opus-4-5-20250514' },
      timestamp: Date.now(),
    });
    store.setMessageMetadata(MSG_ID, { provider: 'openai', model: 'gpt-4' });

    const msg = findResponse();
    expect(msg.metadata?.provider).toBe('anthropic');
    expect(msg.metadata?.model).toBe('claude-opus-4-5-20250514');
  });

  it('setMessageMetadata is idempotent (same metadata applied twice produces same state)', () => {
    const store = useChatStore.getState();
    const metadata = { provider: 'anthropic', model: 'claude-opus-4-5-20250514' };

    store.addMessage({
      id: MSG_ID,
      type: 'assistant',
      catId: CAT_ID,
      content: 'hi',
      origin: 'stream',
      timestamp: Date.now(),
    });
    store.setMessageMetadata(MSG_ID, metadata);
    const afterFirst = findResponse().metadata;
    store.setMessageMetadata(MSG_ID, metadata);
    expect(findResponse().metadata).toEqual(afterFirst);
  });
});
