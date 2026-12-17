import type { BacklogItem, EntrustedWorkOwnerReadV1 } from '@cat-cafe/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  cancelHoldWait,
  cancelProjectedExecution,
  refreshActiveExecutionProjection,
} from '@/hooks/useActiveExecutionProjection';
import { useActiveExecutionStore } from '@/stores/activeExecutionStore';
import { apiFetch } from '@/utils/api-client';
import { useBoardBindings } from '../useBoardBindings';
import { useHomeBindings } from '../useHomeBindings';
import { useScheduleBindings } from '../useScheduleBindings';
import { fixtureData } from './chat-fixture';
import { act, cleanup, renderHook, waitFor } from './hook-host';
import { useOwnerProjection } from './owner-console';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn(), API_URL: 'https://api.test' }));
vi.mock('@/hooks/useActiveExecutionProjection', () => ({
  cancelProjectedExecution: vi.fn(),
  cancelHoldWait: vi.fn().mockResolvedValue(true),
  refreshActiveExecutionProjection: vi.fn().mockResolvedValue(undefined),
}));
const projection = vi.hoisted(() => ({
  ownerReads: [] as EntrustedWorkOwnerReadV1[],
  loading: false,
  error: false,
  partial: false,
  confirmed: true,
}));
vi.mock('@/hooks/useEntrustedWorkProjection', () => ({ useEntrustedWorkProjection: () => projection }));
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let backlog: BacklogItem[], writes: { path: string; body: Record<string, unknown> }[], rejectWrite: boolean;
let managedExitCode: number | null | undefined;
let managedRecovery: Record<string, unknown> = { version: 1, attempts: 0, nextAttemptAt: 99 };
beforeEach(() => {
  vi.clearAllMocks();
  window.clowderChat = {} as unknown as typeof window.clowderChat;
  vi.mocked(refreshActiveExecutionProjection).mockReset().mockResolvedValue(undefined);
  rejectWrite = false;
  managedExitCode = undefined;
  writes = [];
  useActiveExecutionStore.setState({ hydration: 'ready', unavailableProjectPaths: [], waits: [] });
  backlog = [
    {
      id: 'owner-item',
      title: '[F901] Real feature',
      summary: 'Owner summary',
      priority: 'p1',
      tags: ['feature:f901'],
      status: 'suggested',
      createdBy: 'user',
      createdAt: 1,
      updatedAt: 2,
      audit: [],
      suggestion: {
        catId: 'codex',
        why: 'why',
        plan: 'plan',
        requestedPhase: 'research',
        status: 'pending',
        suggestedAt: 2,
      },
    },
  ] as unknown as BacklogItem[];
  vi.mocked(apiFetch).mockImplementation(async (raw, init) => {
    const path = String(raw),
      url = new URL(path, 'https://api.test'),
      method = init?.method ?? 'GET';
    if (method !== 'GET') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      writes.push({ path: url.pathname, body });
      if (rejectWrite) return response({ error: 'owner_conflict' }, 409);
      if (url.pathname.endsWith('/decide-claim'))
        backlog = [{ ...backlog[0], status: 'dispatched', dispatchedThreadId: 'dispatched-owner' }];
      return response({ ok: true });
    }
    if (url.pathname === '/api/runtime-deployment/waits')
      return response({
        scope: 'all',
        projectPath: null,
        items: [
          {
            taskId: 'wait',
            threadId: 'other',
            taskTitle: 'Deploy actual revision',
            createdAt: 1,
            matchedAt: 10,
            ownerCatId: 'codex',
            condition: { kind: 'revision_included', revision: 'abcdef123', services: ['api'] },
            state: 'ready_to_return',
            nextStep: 'Resume owner work',
          },
        ],
        candidate: null,
      });
    if (url.pathname.includes('/hold-ball/'))
      return response({
        taskId: 'managed',
        catId: 'codex',
        access: { lifecycleVisibility: 'full' },
        cancelable: true,
        job: {
          originTaskId: 'managed',
          createdAt: 1,
          state: 'running',
          command: 'pnpm test -- actual',
          tail: 'native output',
          result: managedExitCode === undefined ? undefined : { exitCode: managedExitCode, durationMs: 0 },
          recovery: managedRecovery,
          transitions: [{ revision: 3, state: 'running', at: 5 }],
        },
      });
    if (url.pathname === '/api/backlog/items') return response({ items: backlog });
    if (url.pathname === '/api/threads')
      return response({
        threads: [
          {
            id: 'owner-thread',
            title: 'F901 actual',
            participants: ['codex'],
            lastActiveAt: 3,
            backlogItemId: 'owner-item',
          },
        ],
      });
    if (url.pathname === '/api/backlog/feature-doc-detail')
      return response({
        featureId: 'F901',
        dependencies: { blockedBy: ['F902'] },
        phases: [{ id: 'p1', name: 'Real phase', acs: [{ id: 'ac', text: 'Actual AC', done: true }] }],
      });
    if (url.pathname.endsWith('/workflow-sop')) return response({ error: 'not_found' }, 404);
    throw new Error('Unexpected operation owner ' + path);
  });
});
afterEach(async () => {
  await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('force resets the requested thread and refreshes the execution owner only after acknowledgement', async () => {
  const state = { execDetail: 'managed' as string | null };
  const { result } = renderHook(() => useHomeBindings(fixtureData(), state, true));
  rejectWrite = true;
  await act(async () => {
    await expect(result.current.action('opForceReset', { threadId: 'owner/thread' })).rejects.toThrow('owner_conflict');
  });
  expect(state.execDetail).toBe('managed');
  expect(refreshActiveExecutionProjection).not.toHaveBeenCalled();
  rejectWrite = false;
  await act(() => result.current.action('opForceReset', { threadId: 'owner/thread' }));
  expect(state.execDetail).toBeNull();
  expect(refreshActiveExecutionProjection).toHaveBeenCalledOnce();
  expect(writes.at(-1)).toEqual({ path: '/api/threads/owner%2Fthread/force-reset', body: {} });
});
it('projects held-ball waits separately and cancels the original owner wait', async () => {
  const wait = {
    waitId: 'held-task',
    threadId: 'other-thread',
    threadTitle: 'Held work',
    catId: 'codex',
    since: 10,
    wakeAt: 20,
    cancelability: { state: 'cancelable' as const, target: { kind: 'hold_ball' as const, taskId: 'held-task' } },
  };
  useActiveExecutionStore.setState({ waits: [wait] });
  const data = fixtureData(),
    ui = { execDetail: null },
    hook = renderHook(() => useOwnerProjection('home', useHomeBindings(data, ui, true), { data, ws: ui }));
  const row = hook.result.current
    .project()
    .live.waits.items.find((item: { kind: string }) => item.kind === 'hold_ball');
  expect(row).toMatchObject({
    key: 'held-task',
    since: 10,
    wakeAt: 20,
    owner: 'codex',
    actions: { thread: 'other-thread', waitId: 'held-task', cancelable: true },
  });
  await act(() => hook.result.current.action('cancelHoldWait', { waitId: 'held-task' }));
  expect(cancelHoldWait).toHaveBeenCalledWith(wait, false);
  await act(() => hook.result.current.action('cancelHoldWait', { waitId: 'held-task', feedback: '1' }));
  expect(cancelHoldWait).toHaveBeenLastCalledWith(wait, true);
});

it.each([
  undefined,
  null,
  0,
])('uses the shared live execution identities and the real command result (%s)', async (exitCode) => {
  managedExitCode = exitCode;
  const data = fixtureData();
  data.executions = [
    {
      executionId: 'managed',
      threadId: 'other',
      threadTitle: 'Other owner',
      catId: 'codex',
      kind: 'managed_command',
      startedAt: 1,
      cancelability: { state: 'cancelable', target: { kind: 'managed_command', taskId: 'managed' } },
    },
  ];
  const ui = { execDetail: null as string | null },
    hook = renderHook(() => useOwnerProjection('home', useHomeBindings(data, ui, true), { data, ws: ui }));
  await waitFor(() => expect(hook.result.current.project().live.load).toBe(''));
  expect(hook.result.current.project().live.runs[0]).toMatchObject({
    key: 'managed',
    command: true,
    actions: { thread: 'other' },
  });
  expect(hook.result.current.project().live.waits.items[0]).toMatchObject({
    key: 'wait',
    revision: 'abcdef123',
    nextStep: 'Resume owner work',
  });
  await act(() => hook.result.current.action('homeExecOpen', { k: 'managed' }));
  expect(hook.result.current.project().live.execDetail).toBe(true);
  await waitFor(() =>
    expect(hook.result.current.project().execDetail).toMatchObject({
      command: 'pnpm test -- actual',
      tail: 'native output',
    }),
  );
  expect(hook.result.current.project().execDetail).toMatchObject({
    exitCode,
    elapsed: exitCode === undefined ? expect.any(Number) : 0,
  });
  // A healthy job's routine next check is not recovery; times read as whole seconds, the trace as how long ago.
  const detail = hook.result.current.project().execDetail;
  expect(detail.recovery).toBeNull();
  expect(Number.isInteger(detail.elapsed)).toBe(true);
  expect(Math.abs(detail.trace[0].time - (Date.now() - 5) / 1000)).toBeLessThan(2);
  managedRecovery = { version: 1, attempts: 2, nextAttemptAt: 99 };
  await act(() => hook.result.current.action('refresh', { k: 'live' }));
  await waitFor(() => expect(hook.result.current.project().execDetail.recovery).toMatchObject({ pending: true }));
  managedRecovery = { version: 1, attempts: 0, nextAttemptAt: 99 };
  await act(() => hook.result.current.action('opLiveStop', { k: 'managed', feedback: '1' }));
  expect(cancelProjectedExecution).toHaveBeenCalledWith(data.executions[0], true);
  await act(() => useActiveExecutionStore.setState({ hydration: 'error' }));
  expect(hook.result.current.project().live.load).toBe('error');
  await act(() => useActiveExecutionStore.setState({ hydration: 'ready', unavailableProjectPaths: ['/project'] }));
  expect(hook.result.current.project().live.load).toBe('stale');
});

it.each(['home', 'live'])('retries %s through the existing execution and deployment owners', async (key) => {
  const original = vi.mocked(apiFetch).getMockImplementation()!;
  const reads: string[] = [];
  vi.mocked(apiFetch).mockImplementation((path, init, options) => {
    reads.push(String(path));
    return original(path, init, options);
  });
  useActiveExecutionStore.setState({ projectPath: '/canonical-project' });
  const data = fixtureData();
  const ui = { execDetail: null };
  const { result } = renderHook(() => useOwnerProjection('home', useHomeBindings(data, ui, true), { data, ws: ui }));
  await waitFor(() => expect(result.current.project().live.load).toBe(''));
  const before = reads.filter((p) => p === '/api/runtime-deployment/waits?scope=all').length;
  await act(() => useActiveExecutionStore.setState({ hydration: 'error' }));
  vi.mocked(refreshActiveExecutionProjection).mockImplementationOnce(async () => {
    useActiveExecutionStore.setState({ hydration: 'ready' });
  });
  await act(() => result.current.action('refresh', { k: key }));
  expect(refreshActiveExecutionProjection).toHaveBeenCalledWith(data.threadId, '/canonical-project');
  expect(reads.filter((p) => p === '/api/runtime-deployment/waits?scope=all')).toHaveLength(before + 1);
  expect(result.current.project().live.load).toBe('');
});

it('projects board phases, canonical suggestions and guarded owner receipts rather than demo transitions', async () => {
  const data = fixtureData();
  const ui = { boardV: 'list', hbItem: 'owner-item', hbView: 'sug', depScope: 'all', node: '', zoom: 1, pan: [0, 0] },
    hook = renderHook(
      () => useOwnerProjection('board', useBoardBindings(data, ui, true, ['F901']), { data, ws: ui }),
      (value) => value.ownerView,
    );
  await waitFor(() => expect(hook.result.current.project().hubPanel.load).toBe(''));
  await waitFor(() => expect(hook.result.current.project().hubPanel.feats[0].phases).toHaveLength(1));
  const feature = hook.result.current.project().hubPanel.feats[0];
  expect(feature.phases).toEqual([{ label: 'Real phase', pct: 100, hasPct: true, criteria: ['Actual AC'] }]);
  expect(feature.sel).toMatchObject({ k: 'owner-item', canApprove: true });
  rejectWrite = true;
  await act(async () => {
    await expect(hook.result.current.action('hbApprove', { k: 'owner-item' })).rejects.toThrow('owner_conflict');
  });
  expect(hook.result.current.project().boardItems[0].status).toBe('suggested');
  rejectWrite = false;
  await act(() => hook.result.current.action('hbApprove', { k: 'owner-item' }));
  await waitFor(() => expect(hook.result.current.project().boardItems[0].dispatchedThreadId).toBe('dispatched-owner'));
  expect(writes.at(-1)).toEqual({
    path: '/api/backlog/items/owner-item/decide-claim',
    body: { decision: 'approve', threadPhase: 'research' },
  });
  ui.hbView = 'sop';
  await act(() => hook.result.current.action('boardSelect', {}));
  await waitFor(() => expect(hook.result.current.project().hubPanel.load).toBe(''));
  expect(hook.result.current.project().hubPanel.feats[0].sel?.sop).toBeNull();
});

it('deduplicates current Work identities and uses actual start/deadline dates, leaving wakeups out of the calendar', () => {
  const date = new Date(2026, 0, 31, 12).getTime();
  const read = (subjectRef: string, revision: number, freshness: string, timeRefs: unknown[]) =>
    ({
      envelope: { subjectRef, revision, freshness: { state: freshness } },
      brief: { current: { state: 'doing' }, outcome: { state: 'known', value: 'Work goal' } },
      timeRefs,
      work: {
        title: 'Actual work',
        ownerCatId: 'codex',
        threadId: 'work-thread',
        progress: { summary: 'Owner progress' },
      },
    }) as EntrustedWorkOwnerReadV1;
  projection.ownerReads = [
    read('work', 1, 'current', [{ role: 'business_deadline', value: date - 86400000 }]),
    read('work', 2, 'current', [
      { role: 'actual_start', value: date },
      { role: 'execution_trigger', value: date },
    ]),
    read('stale', 1, 'stale', [{ role: 'business_deadline', value: date }]),
    read('undated', 1, 'current', [{ role: 'execution_trigger', value: date }]),
  ];
  projection.partial = true;
  const ws = { scheduleDate: date, scheduleMode: 'month' };
  const hook = renderHook(() => useOwnerProjection('schedule', useScheduleBindings(true), { ws })),
    model = hook.result.current.project().schedule;
  expect(model.calendar.marks).toEqual([{ at: date }]);
  expect(model.items.map((x: { id: string }) => x.id)).toEqual(['work']);
  expect(model.undated.map((x: { id: string }) => x.id)).toEqual(['undated']);
  expect(new Date(model.next).getDate()).toBe(28);
  expect(model.partial).not.toBe('');
});

it("stops all of one member's cancellable background tasks in this conversation through the single stop", async () => {
  const data = fixtureData();
  const task = (executionId: string, over: Record<string, unknown>) =>
    ({
      executionId,
      threadId: data.threadId,
      catId: 'codex',
      kind: 'managed_command',
      startedAt: 1,
      cancelability: { state: 'cancelable' },
      ...over,
    }) as unknown as (typeof data.executions)[number];
  data.executions = [
    task('a', {}),
    task('b', {}),
    task('reply', { kind: 'live_invocation' }),
    task('other-member', { catId: 'opus' }),
    task('elsewhere', { threadId: 'other-thread' }),
    task('locked', { cancelability: { state: 'not_cancelable', reason: 'foreign_principal' } }),
  ];
  vi.mocked(cancelProjectedExecution).mockReset().mockResolvedValue(undefined);
  const { result } = renderHook(() => useHomeBindings(data, { execDetail: null }, true));
  await act(() => result.current.action('execStopAll', { who: 'codex' }));
  expect(vi.mocked(cancelProjectedExecution).mock.calls.map(([e]) => e.executionId)).toEqual(['a', 'b']);
});
