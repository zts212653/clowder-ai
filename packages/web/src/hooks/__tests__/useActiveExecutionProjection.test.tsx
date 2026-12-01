import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeExecutionKey, useActiveExecutionStore } from '@/stores/activeExecutionStore';
import { useChatStore } from '@/stores/chatStore';
import { type SidebarSnapshotRow, useSidebarProjectionStore } from '@/stores/sidebarProjectionStore';

import { useToastStore } from '@/stores/toastStore';
import { observeApiSessionOwner } from '@/utils/api-session-identity';

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(async (path: string, init?: RequestInit) => {
    void path;
    void init;
    return new Response(JSON.stringify({ projectPath: '/project/cafe', executions: [] }), { status: 200 });
  }),
}));

vi.mock('@/utils/api-client', () => ({ apiFetch: mocks.apiFetch }));

import { cancelProjectedExecution, useActiveExecutionProjection } from '../useActiveExecutionProjection';

function liveExecution(): ActiveExecutionProjection {
  return {
    executionId: 'inv-exact',
    threadId: 'thread-a',
    threadTitle: 'Thread A',
    catId: 'codex-sol',
    kind: 'live_invocation',
    startedAt: 1,
    cancelability: {
      state: 'cancelable',
      target: {
        kind: 'live_invocation',
        threadId: 'thread-a',
        catId: 'codex-sol',
        executionId: 'inv-exact',
      },
    },
  };
}

function sidebarRow(id: string): SidebarSnapshotRow {
  return {
    id,
    title: id,
    participants: [],
    pinned: false,
    favorited: false,
    labels: [],
    preferredCats: [],
    projectPath: '/project/cafe',
    lastActiveAt: 1,
    systemKind: null,
    isHubThread: false,
    unreadCount: 0,
    hasUserMention: false,
    presence: { status: 'idle' },
  };
}

function Harness({ threadId, connected }: { threadId: string; connected: boolean | null }) {
  useActiveExecutionProjection(threadId, connected);
  return null;
}

describe('F295 canonical execution hydration', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.apiFetch.mockReset();
    mocks.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      void path;
      void init;
      return new Response(JSON.stringify({ projectPath: '/project/cafe', executions: [] }), { status: 200 });
    });
    useActiveExecutionStore.getState().reset();
    useSidebarProjectionStore.setState({ rows: [sidebarRow('thread-a'), sidebarRow('thread-b')] });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('preserves verified project work during navigation and hides it while scope is unresolved', async () => {
    const execution = liveExecution();
    mocks.apiFetch.mockResolvedValueOnce(Response.json({ projectPath: '/project/cafe', executions: [execution] }));
    await act(async () => {
      root.render(<Harness threadId="thread-a" connected={false} />);
    });
    useActiveExecutionStore.getState().beginCancellation(execution);
    mocks.apiFetch.mockImplementation(() => new Promise<Response>(() => {}));
    await act(async () => {
      root.render(<Harness threadId="thread-b" connected={false} />);
    });
    expect(useActiveExecutionStore.getState()).toMatchObject({
      hydration: 'ready',
      projectPath: '/project/cafe',
      executionsByKey: { [activeExecutionKey(execution)]: execution },
      cancelPendingByKey: { [activeExecutionKey(execution)]: true },
    });
    await act(async () => {
      root.render(<Harness threadId="thread-missing" connected={false} />);
    });
    expect(useActiveExecutionStore.getState()).toMatchObject({
      hydration: 'loading',
      projectPath: null,
      executionsByKey: {},
    });
  });

  it('cold-discovers another project without a sidebar start event or a current project', async () => {
    const execution = { ...liveExecution(), threadId: 'unseen-planet-thread', projectPath: '/project/planet' };
    mocks.apiFetch.mockResolvedValueOnce(Response.json({ scope: 'all', executions: [execution] }));
    useSidebarProjectionStore.setState({ rows: [] });
    await act(async () => root.render(<Harness threadId="unindexed-current" connected={false} />));
    expect(mocks.apiFetch).toHaveBeenCalledWith('/api/executions/active?scope=all', {
      signal: expect.any(AbortSignal),
    });
    expect(useActiveExecutionStore.getState()).toMatchObject({
      projectPath: null,
      scope: 'all',
      hydration: 'ready',
      executionsByKey: { [activeExecutionKey(execution)]: execution },
    });
  });

  it('hydrates on first mount, reconnect, navigation, and bounded cold-discovery polling', async () => {
    await act(async () => {
      root.render(<Harness threadId="thread-a" connected={false} />);
    });
    expect(mocks.apiFetch).toHaveBeenLastCalledWith('/api/executions/active?scope=all', {
      signal: expect.any(AbortSignal),
    });

    await act(async () => {
      root.render(<Harness threadId="thread-a" connected />);
    });
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2);

    await act(async () => {
      vi.advanceTimersByTime(4_000);
    });
    expect(mocks.apiFetch).toHaveBeenCalledTimes(3);

    await act(async () => {
      root.render(<Harness threadId="thread-b" connected />);
    });
    expect(mocks.apiFetch).toHaveBeenLastCalledWith('/api/executions/active?scope=all', {
      signal: expect.any(AbortSignal),
    });
  });

  it('switches exact thread resource identity and rejects the late generation', async () => {
    let resolveThreadA!: (response: Response) => void;
    let resolveThreadB!: (response: Response) => void;
    mocks.apiFetch
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveThreadA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveThreadB = resolve;
          }),
      );

    await act(async () => {
      root.render(<Harness threadId="thread-a" connected={false} />);
    });
    await act(async () => {
      root.render(<Harness threadId="thread-b" connected={false} />);
    });

    const threadBExecution = {
      ...liveExecution(),
      executionId: 'inv-b',
      threadId: 'thread-b',
      threadTitle: 'Thread B',
      cancelability: {
        state: 'cancelable' as const,
        target: {
          kind: 'live_invocation' as const,
          threadId: 'thread-b',
          catId: 'codex-sol',
          executionId: 'inv-b',
        },
      },
    };
    await act(async () => {
      resolveThreadB(
        new Response(JSON.stringify({ projectPath: '/project/cafe', executions: [threadBExecution] }), {
          status: 200,
        }),
      );
    });
    await act(async () => {
      resolveThreadA(
        new Response(JSON.stringify({ projectPath: '/project/cafe', executions: [liveExecution()] }), {
          status: 200,
        }),
      );
    });

    expect(mocks.apiFetch).toHaveBeenCalledTimes(2);
    expect(mocks.apiFetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/executions/active?scope=all',
      '/api/executions/active?scope=all',
    ]);
    expect(useActiveExecutionStore.getState().anchorThreadId).toBe('thread-b');
    expect(useActiveExecutionStore.getState().executionsByKey).toEqual({
      [activeExecutionKey(threadBExecution)]: threadBExecution,
    });
  });

  it('restores a tracker-less scheduler provider from the canonical snapshot after a cold mount', async () => {
    const schedulerExecution: ActiveExecutionProjection = {
      executionId: 'inv-scheduler-process',
      threadId: 'thread-a',
      threadTitle: 'Thread A',
      catId: 'opus5',
      kind: 'live_invocation',
      startedAt: 450,
      cancelability: {
        state: 'cancelable',
        target: {
          kind: 'live_invocation',
          threadId: 'thread-a',
          catId: 'opus5',
          executionId: 'inv-scheduler-process',
        },
      },
    };
    mocks.apiFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ projectPath: '/project/cafe', executions: [schedulerExecution] }), {
        status: 200,
      }),
    );

    await act(async () => {
      root.render(<Harness threadId="thread-a" connected={false} />);
    });

    expect(useActiveExecutionStore.getState().executionsByKey).toEqual({
      [activeExecutionKey(schedulerExecution)]: schedulerExecution,
    });
  });

  it('treats an exact 409 retry as terminal convergence and refreshes the projection', async () => {
    const execution = liveExecution();
    const request = useActiveExecutionStore.getState().beginHydration('thread-a', '/project/cafe');
    useActiveExecutionStore.getState().applySnapshot('thread-a', request, {
      projectPath: '/project/cafe',
      executions: [execution],
    });
    mocks.apiFetch.mockImplementation(async (url: string) =>
      url.includes('/cancel')
        ? new Response(JSON.stringify({ error: 'already terminal' }), { status: 409 })
        : new Response(JSON.stringify({ projectPath: '/project/cafe', executions: [] }), { status: 200 }),
    );

    await expect(cancelProjectedExecution(execution)).resolves.toBeUndefined();

    expect(mocks.apiFetch).toHaveBeenCalledWith('/api/threads/thread-a/executions/live/inv-exact/cancel', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ catId: 'codex-sol' }),
    });
    expect(useActiveExecutionStore.getState().executionsByKey).toEqual({});
    expect(useActiveExecutionStore.getState().cancelPendingByKey).toEqual({});
  });

  it('warns in the initiating workspace when an exact Stop could not be recorded for restart', async () => {
    const execution = liveExecution();
    const store = useActiveExecutionStore.getState();
    store.applySnapshot('thread-b', store.beginHydration('thread-b', '/project/cafe'), {
      projectPath: '/project/cafe',
      executions: [execution],
    });
    useChatStore.setState({ currentThreadId: 'thread-b' });
    useToastStore.setState({ toasts: [] });
    mocks.apiFetch.mockImplementation(async (url: string) =>
      url.endsWith('/cancel')
        ? new Response(JSON.stringify({ cancellationRequested: true, stopIntentPersistence: 'unconfirmed' }), {
            status: 202,
          })
        : new Response(JSON.stringify({ projectPath: '/project/cafe', executions: [execution] }), { status: 200 }),
    );

    await cancelProjectedExecution(execution);

    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ message: expect.stringContaining('重启') }),
    ]);
    expect(useToastStore.getState().toasts[0]?.threadId).toBe('thread-b');
    expect(useActiveExecutionStore.getState().executionsByKey[activeExecutionKey(execution)]).toEqual(execution);
    expect(useActiveExecutionStore.getState().cancelPendingByKey).toEqual({});
    useToastStore.setState({ toasts: [] });
  });

  it('discards a late Stop receipt after the API account changes', async () => {
    const execution = liveExecution();
    const store = useActiveExecutionStore.getState();
    store.applySnapshot('thread-b', store.beginHydration('thread-b', '/project/cafe'), {
      projectPath: '/project/cafe',
      executions: [execution],
    });
    observeApiSessionOwner('stop-owner-a');
    useToastStore.setState({ toasts: [] });
    mocks.apiFetch.mockImplementationOnce(async () => {
      observeApiSessionOwner('stop-owner-b');
      return Response.json({ cancellationRequested: true, stopIntentPersistence: 'unconfirmed' }, { status: 202 });
    });

    try {
      await cancelProjectedExecution(execution);
      expect(useToastStore.getState().toasts).toEqual([]);
    } finally {
      observeApiSessionOwner(null);
      useToastStore.setState({ toasts: [] });
    }
  });

  it('sends both exact cancel targets when parallel cats share a parent execution', async () => {
    const executions = ['codex-astra', 'fable5'].map(
      (catId): ActiveExecutionProjection => ({
        ...liveExecution(),
        catId,
        cancelability: {
          state: 'cancelable',
          target: { kind: 'live_invocation', threadId: 'thread-a', catId, executionId: 'inv-exact' },
        },
      }),
    );
    const store = useActiveExecutionStore.getState();
    store.applySnapshot('thread-a', store.beginHydration('thread-a', '/project/cafe'), {
      projectPath: '/project/cafe',
      executions,
    });

    await Promise.all(executions.map((execution) => cancelProjectedExecution(execution)));

    const cancels = mocks.apiFetch.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(cancels).toEqual(
      ['codex-astra', 'fable5'].map((catId) => [
        '/api/threads/thread-a/executions/live/inv-exact/cancel',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ catId }),
        },
      ]),
    );
  });

  it('releases cancelPendingByKey after a 202 pending cancel so a still-active command can be stopped again', async () => {
    const execution: ActiveExecutionProjection = {
      executionId: 'hold-ball-parked',
      threadId: 'thread-a',
      threadTitle: 'Thread A',
      catId: 'codex-sol',
      kind: 'managed_command',
      startedAt: 400,
      cancelability: {
        state: 'cancelable',
        target: { kind: 'managed_command', taskId: 'hold-ball-parked' },
      },
    };
    const key = activeExecutionKey(execution);
    const store = useActiveExecutionStore.getState();
    store.applySnapshot('thread-a', store.beginHydration('thread-a', '/project/cafe'), {
      projectPath: '/project/cafe',
      executions: [execution],
    });

    let deleteCount = 0;
    const refreshGate = { release: () => {} };
    mocks.apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE' && url === '/api/callbacks/hold-ball/hold-ball-parked') {
        deleteCount += 1;
        if (deleteCount === 1) {
          return new Response(JSON.stringify({ status: 'pending', cancelled: false, cancellationRequested: true }), {
            status: 202,
          });
        }
        return new Response(JSON.stringify({ status: 'ok', cancelled: true }), { status: 200 });
      }
      if (deleteCount === 1) {
        await new Promise<void>((resolve) => {
          refreshGate.release = resolve;
        });
        return new Response(JSON.stringify({ projectPath: '/project/cafe', executions: [execution] }), { status: 200 });
      }
      return new Response(JSON.stringify({ projectPath: '/project/cafe', executions: [] }), { status: 200 });
    });

    const firstCancel = cancelProjectedExecution(execution);
    await Promise.resolve();
    await Promise.resolve();
    // Concurrent click while 202 + refresh is in flight stays fenced.
    await cancelProjectedExecution(execution);
    expect(deleteCount).toBe(1);
    expect(useActiveExecutionStore.getState().cancelPendingByKey[key]).toBe(true);

    refreshGate.release();
    await firstCancel;

    expect(useActiveExecutionStore.getState().executionsByKey[key]).toEqual(execution);
    expect(useActiveExecutionStore.getState().cancelPendingByKey).toEqual({});

    await cancelProjectedExecution(execution);
    expect(deleteCount).toBe(2);
    expect(useActiveExecutionStore.getState().executionsByKey).toEqual({});
    expect(useActiveExecutionStore.getState().cancelPendingByKey).toEqual({});
  });
});
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

import type { ActiveExecutionProjection } from '@cat-cafe/shared';
