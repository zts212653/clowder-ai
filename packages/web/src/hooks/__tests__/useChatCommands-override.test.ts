// @vitest-environment jsdom
/**
 * Tests that processCommand uses overrideThreadId when provided,
 * rather than falling back to currentThreadId from the store.
 *
 * Covers the R2 P1-2 fix: command path ignores split target thread.
 */
import React, { act, useEffect, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ── Capture apiFetch calls ──
const mockApiFetch = vi.fn();

vi.mock('@/utils/api-client', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
}));

vi.mock('@/hooks/useCatData', () => ({
  useCatData: () => ({
    cats: [
      { id: 'opus', displayName: '布偶猫', mentionPatterns: ['@opus', '@布偶猫', '@布偶'] },
      { id: 'codex', displayName: '缅因猫', mentionPatterns: ['@codex', '@缅因猫', '@缅因'] },
      { id: 'gemini', displayName: '暹罗猫', mentionPatterns: ['@gemini', '@暹罗猫', '@暹罗'] },
    ],
    getCatById: () => undefined,
    getCatsByBreed: () => new Map(),
  }),
}));

vi.mock('@/utils/userId', () => ({
  getUserId: () => 'test-user',
}));

// ── Mock chatStore with a known currentThreadId ──
// Note: vi.mock is hoisted, so values must be inlined (no top-level refs)
vi.mock('@/stores/chatStore', () => {
  const addMessage = vi.fn();
  const addMessageToThread = vi.fn();
  const state = {
    currentThreadId: 'store-current-thread',
    addMessage,
    addMessageToThread,
  };
  const hook = Object.assign((selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state), {
    getState: () => state,
  });
  return { useChatStore: hook };
});

import { useChatCommands } from '@/hooks/useChatCommands';
import { useChatStore } from '@/stores/chatStore';

/**
 * Thin component that extracts processCommand and invokes it
 * with the provided args on mount.
 */
function CommandRunner({
  input,
  overrideThreadId,
  onDone,
}: {
  input: string;
  overrideThreadId?: string;
  onDone: (result: boolean) => void;
}) {
  const { processCommand } = useChatCommands();
  const called = useRef(false);

  useEffect(() => {
    if (called.current) return;
    called.current = true;
    processCommand(input, overrideThreadId).then(onDone);
  }, [input, overrideThreadId, onDone, processCommand]);

  return null;
}

describe('processCommand overrideThreadId (P1-2 R2)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    (globalThis as { React?: typeof React }).React = React;
  });

  afterAll(() => {
    delete (globalThis as { React?: typeof React }).React;
  });

  beforeEach(() => {
    mockApiFetch.mockReset();
    const state = useChatStore.getState() as unknown as {
      currentThreadId: string;
      addMessage: ReturnType<typeof vi.fn>;
      addMessageToThread: ReturnType<typeof vi.fn>;
    };
    state.currentThreadId = 'store-current-thread';
    state.addMessage.mockClear();
    state.addMessageToThread.mockClear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it.each([
    ['split-pane', 'split-pane'],
    [undefined, 'store-current-thread'],
  ])('sends a plugin command to the captured thread when the override is %s', async (overrideThreadId, expected) => {
    const emit = vi.fn(async () => true);
    vi.stubGlobal('clowderChat', { emit });
    const result = vi.fn();
    await act(async () => {
      root.render(
        React.createElement(CommandRunner, {
          input: '/remember key value',
          overrideThreadId,
          onDone: result,
        }),
      );
    });
    expect(emit).toHaveBeenCalledWith('plugins:commands', {
      name: '/remember',
      args: 'key value',
      threadId: expected,
    });
    expect(result).toHaveBeenCalledWith(true);
    expect(mockApiFetch).not.toHaveBeenCalled();
  });

  it('has no built-in handler or write when the contribution is absent', async () => {
    const result = vi.fn();
    await act(async () => {
      root.render(React.createElement(CommandRunner, { input: '/remember key value', onDone: result }));
    });
    expect(result).toHaveBeenCalledWith(false);
    expect(mockApiFetch).not.toHaveBeenCalled();
  });

  it('keeps the command error on the original split thread across a selection change', async () => {
    let fail!: (err: Error) => void;
    const pending = new Promise<boolean>((_, reject) => {
      fail = reject;
    });
    vi.stubGlobal('clowderChat', { emit: () => pending });
    const state = useChatStore.getState();
    await act(async () => {
      root.render(
        React.createElement(CommandRunner, {
          input: '/remember key value',
          overrideThreadId: 'thread-A',
          onDone: vi.fn(),
        }),
      );
    });
    state.currentThreadId = 'thread-B';
    await act(async () => {
      fail(new Error('sample'));
    });
    expect(state.addMessageToThread).toHaveBeenCalledWith('thread-A', expect.objectContaining({ type: 'system' }));
    expect(state.addMessage).not.toHaveBeenCalled();
    expect(mockApiFetch).not.toHaveBeenCalled();
  });
});
