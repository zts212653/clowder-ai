import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';

export interface MockChatMessage {
  id: string;
  type: string;
  catId?: string;
  content: string;
  isStreaming?: boolean;
  origin?: string;
  timestamp: number;
  extra?: Record<string, unknown>;
  lifecycle?: Record<string, unknown>;
}

/**
 * Shared mock state factory for `useAgentMessages` foreground React-hook tests.
 * Centralizes the `chatStore` method stubs so store signature changes only need
 * a single update instead of editing dozens of copy-pasted test files.
 */
export function createChatStoreMockState() {
  const state = {
    messages: [] as MockChatMessage[],
    currentThreadId: 'thread-1',
    catInvocations: {} as Record<string, { invocationId?: string; turnInvocationId?: string }>,
    activeInvocations: {} as Record<string, { catId?: string }>,

    addMessage: vi.fn(),
    appendToMessage: vi.fn(),
    appendToolEvent: vi.fn(),
    appendRichBlock: vi.fn(),
    setStreaming: vi.fn(),
    setLoading: vi.fn(),
    setHasActiveInvocation: vi.fn(),
    clearAllActiveInvocations: vi.fn(),
    setIntentMode: vi.fn(),
    setCatStatus: vi.fn(),
    clearCatStatuses: vi.fn(),
    setCatInvocation: vi.fn(),
    setMessageUsage: vi.fn(),
    requestStreamCatchUp: vi.fn(),
    setMessageMetadata: vi.fn(),
    setMessageThinking: vi.fn(),
    mergeMessageServedFacts: vi.fn(),
    removeActiveInvocation: vi.fn(),
    patchMessage: vi.fn(),

    // Thread-scoped named-message writers
    getThreadState: vi.fn((threadId: string): { messages: MockChatMessage[] } => ({
      messages: threadId === state.currentThreadId ? state.messages : [],
    })),
    addMessageToThread: vi.fn(),
    appendToThreadMessage: vi.fn(),
    patchThreadMessage: vi.fn(),
    appendToolEventToThread: vi.fn(),
    setThreadMessageThinking: vi.fn(),
    appendRichBlockToThread: vi.fn(),
    setThreadMessageStreaming: vi.fn(),
    setThreadMessageMetadata: vi.fn(),
    setThreadMessageUsage: vi.fn(),
    incrementUnread: vi.fn(),
    clearThreadActiveInvocation: vi.fn(),
    resetThreadInvocationState: vi.fn(),
    updateThreadCatStatus: vi.fn(),

    reset() {
      state.messages = [];
      state.currentThreadId = 'thread-1';
      state.catInvocations = {};
      state.activeInvocations = {};
      vi.clearAllMocks();
      state.getThreadState.mockImplementation((threadId: string) => ({
        messages: threadId === state.currentThreadId ? state.messages : [],
      }));
    },
  };

  return state;
}

export type ChatStoreMockState = ReturnType<typeof createChatStoreMockState>;

/**
 * Installs jsdom React root lifecycle hooks for testing `useAgentMessages`
 * without repeating `beforeAll`/`afterAll`/`beforeEach`/`afterEach` boilerplate.
 */
export function installUseAgentMessagesHarness<THook>(useHook: () => THook, storeState: ChatStoreMockState) {
  let container: HTMLDivElement;
  let root: Root;
  let captured: THook | undefined;

  function Harness() {
    captured = useHook();
    return null;
  }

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
    captured = undefined;
    storeState.reset();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  return {
    mount() {
      act(() => {
        root.render(React.createElement(Harness));
      });
    },
    get current() {
      return captured;
    },
  };
}
