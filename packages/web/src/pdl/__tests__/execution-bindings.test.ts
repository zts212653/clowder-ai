import type { InvocationTrajectorySummary } from '@cat-cafe/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiFetch } from '@/utils/api-client';
import { useExecutionBindings } from '../useExecutionBindings';
import { fixtureData } from './chat-fixture';
import { act, cleanup, renderHook, waitFor } from './hook-host';
import { useOwnerProjection } from './owner-console';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn(), API_URL: 'https://api.test' }));
const summary = (): InvocationTrajectorySummary => ({
  invocationId: 'child-owner',
  sessionId: 'foreign-session',
  sessionSeq: 2,
  sessionStatus: 'active',
  threadId: 'foreign-thread',
  catId: 'codex',
  status: 'running',
  startedAt: 1,
  durationMs: 2,
  eventCount: 1,
  statusEventCount: 0,
  toolUseCount: 0,
  toolResultCount: 0,
  messageCount: 1,
  errorCount: 0,
  toolNames: [],
  keyMessages: ['Foreign owner run'],
});
const response = (value: unknown) => new Response(JSON.stringify(value));
let calls: string[], wrongList: boolean, wrongDetail: boolean;
beforeEach(() => {
  calls = [];
  wrongList = wrongDetail = false;
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    const p = String(path);
    calls.push(p);
    if (p.includes('/invocations/'))
      return response({
        invocationId: 'child-owner',
        summary: { ...summary(), ...(wrongDetail ? { threadId: 'unrelated' } : {}) },
        total: 1,
        events: [
          {
            v: 1,
            t: 1,
            threadId: 'foreign-thread',
            sessionId: 'foreign-session',
            catId: 'codex',
            invocationId: 'child-owner',
            eventNo: 1,
            event: { type: 'text', content: 'Foreign canonical output' },
          },
        ],
      });
    if (p.startsWith('/api/threads/foreign-thread/invocations?'))
      return response({
        invocations: [{ ...summary(), ...(wrongList ? { catId: 'unrelated' } : {}) }],
        total: 1,
      });
    if (p.endsWith('/sessions') || p.startsWith('/api/external-runtime-sessions')) return response({ sessions: [] });
    if (p.startsWith('/api/threads/pdl-test/invocations?')) return response({ invocations: [], total: 0 });
    throw new Error('Unexpected execution owner ' + p);
  });
});
afterEach(async () => {
  await cleanup();
  vi.resetAllMocks();
});
async function ready() {
  const data = fixtureData();
  data.executions = [
    {
      executionId: 'parent-control',
      turnInvocationId: 'child-owner',
      threadId: 'foreign-thread',
      threadTitle: 'Foreign owner',
      catId: 'codex',
      kind: 'live_invocation',
      startedAt: 1,
      cancelability: {
        state: 'cancelable',
        target: { kind: 'live_invocation', executionId: 'parent-control', catId: 'codex', threadId: 'foreign-thread' },
      },
    },
  ];
  const state = { tjMode: 'timeline' };
  const hook = renderHook(() =>
    useOwnerProjection('execution', useExecutionBindings(data, state, true), { data, ws: state }),
  );
  await waitFor(() => expect(hook.result.current.project('').load).toBe(''));
  return { ...hook, data };
}
it('opens the exact live child across threads and can refresh it after the live control disappears', async () => {
  const { result, data } = await ready();
  await act(() => result.current.action('execOpen', { v: 'child-owner' }));
  expect(result.current.project('')).toMatchObject({
    run: {
      id: 'child-owner',
      who: 'codex',
      title: 'Foreign owner run',
      rawRecords: expect.arrayContaining([
        expect.objectContaining({ event: { type: 'text', content: 'Foreign canonical output' } }),
      ]),
    },
  });
  expect(calls).toContain('/api/threads/foreign-thread/invocations?limit=20');
  expect(calls).toContain('/api/sessions/foreign-session/invocations/child-owner');
  expect(data.threadId).toBe('pdl-test');
  data.executions = [];
  await act(() => result.current.action('refresh', { k: 'exec' }));
  expect(calls.filter((p) => p === '/api/sessions/foreign-session/invocations/child-owner')).toHaveLength(2);
  expect(calls.some((p) => p.includes('/invocations/parent-control'))).toBe(false);
});
it.each([
  'list',
  'detail',
])('rejects a mismatched foreign %s owner without showing another invocation', async (where) => {
  const { result } = await ready();
  wrongList = where === 'list';
  wrongDetail = where === 'detail';
  await act(async () => {
    await expect(result.current.action('execOpen', { v: 'child-owner' })).rejects.toThrow('运行来源不一致');
  });
  expect(result.current.project('')).not.toHaveProperty('run');
});

it('reads only the first twenty runs until explicitly asked to load earlier entries', async () => {
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/threads/pdl-test/invocations?limit=20')
      return response({ invocations: [summary()], total: 2, nextCursor: 'older' });
    if (path === '/api/threads/pdl-test/invocations?limit=20&cursor=older')
      return response({ invocations: [{ ...summary(), invocationId: 'older-run' }], total: 2 });
    return response({ sessions: [] });
  });
  const data = fixtureData();
  const { result } = renderHook(() => useExecutionBindings(data, { tjMode: 'timeline' }, true));
  await waitFor(() => expect(result.current.data.read.nextCursor).toBe('older'));
  expect(vi.mocked(apiFetch).mock.calls.some(([path]) => String(path).includes('cursor='))).toBe(false);
  expect(vi.mocked(apiFetch).mock.calls.some(([path]) => String(path) === '/api/accounts')).toBe(false);
  await act(() => result.current.action('execMore', {}));
  expect(result.current.data.read.runs.map((run) => run.invocationId)).toEqual(['child-owner', 'older-run']);
  expect(result.current.data.read.nextCursor).toBeUndefined();
});

it('shows sessions while the first invocation page is still pending', async () => {
  const page = Promise.withResolvers<Response>();
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (String(path).includes('/invocations?')) return page.promise;
    if (String(path).startsWith('/api/external-runtime-sessions')) return response({ sessions: [] });
    return response({
      sessions: [{ id: 'session-now', catId: 'opus', seq: 1, status: 'active', messageCount: 0, createdAt: 1 }],
    });
  });
  const data = fixtureData();
  const hook = renderHook(() => useExecutionBindings(data, { tjMode: 'timeline' }, true));
  await waitFor(() =>
    expect(hook.result.current.data.read).toMatchObject({
      load: '',
      sessions: [expect.objectContaining({ id: 'session-now' })],
      runs: [],
    }),
  );
  await act(async () => page.resolve(response({ invocations: [summary()] })));
  await waitFor(() => expect(hook.result.current.data.read.runs).toHaveLength(1));
});

it('merges pinned unfinished runs ahead of page 1 and deduplicates older pages', async () => {
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/threads/pdl-test/invocations?limit=20')
      return response({
        pinned: [{ ...summary(), invocationId: 'running-old', status: 'running' }],
        invocations: [summary()],
        total: 2,
        nextCursor: 'older',
      });
    if (path === '/api/threads/pdl-test/invocations?limit=20&cursor=older')
      return response({
        invocations: [
          { ...summary(), invocationId: 'running-old', status: 'running' },
          { ...summary(), invocationId: 'older-run' },
        ],
        total: 2,
      });
    return response({ sessions: [] });
  });
  const data = fixtureData();
  const { result } = renderHook(() => useExecutionBindings(data, { tjMode: 'timeline' }, true));
  await waitFor(() =>
    expect(result.current.data.read.runs.map((run) => run.invocationId)).toEqual(['running-old', 'child-owner']),
  );
  await act(() => result.current.action('execMore', {}));
  expect(result.current.data.read.runs.map((run) => run.invocationId)).toEqual([
    'running-old',
    'child-owner',
    'older-run',
  ]);
});

// Native compaction on the workbench: member-level capability and the exact native session are required evidence.
const compactionSessions = [
  {
    id: 'rec-m4',
    catId: 'mcode-m4',
    seq: 1,
    status: 'active',
    messageCount: 0,
    createdAt: 1,
    cliSessionId: 'native-m4',
  },
  {
    id: 'rec-opus',
    catId: 'opus',
    seq: 1,
    status: 'active',
    messageCount: 0,
    createdAt: 1,
    cliSessionId: 'native-opus',
  },
];
/** The transport deadline each compact-native call asked for, in call order. */
const compactionDeadlines: Array<number | null | undefined> = [];
function compactionApi(capability: () => Response, compact: () => Response, sessions = compactionSessions) {
  const posts: string[] = [];
  compactionDeadlines.length = 0;
  vi.mocked(apiFetch).mockImplementation(async (path, init, options) => {
    const p = String(path);
    if (p === '/api/threads/pdl-test/native-compaction-capabilities') return capability();
    if (p.endsWith('/compact-native')) {
      posts.push(String(init?.body));
      compactionDeadlines.push(options?.mutationTimeoutMs);
      return compact();
    }
    if (p.startsWith('/api/threads/pdl-test/invocations?')) return response({ invocations: [], total: 0 });
    if (p.startsWith('/api/external-runtime-sessions')) return response({ sessions: [] });
    return response({ sessions });
  });
  return posts;
}
async function compactionWorkbench() {
  const data = fixtureData();
  const state = { tjMode: 'timeline' };
  const hook = renderHook(() =>
    useOwnerProjection('execution', useExecutionBindings(data, state, true), { data, ws: state }),
  );
  const member = (id: string) =>
    hook.result.current.project('').now.find((candidate: { id: string }) => candidate.id === id);
  await waitFor(() => expect(hook.result.current.project('').load).toBe(''));
  return { ...hook, member };
}
it('native compaction sends the exact native session only for a capable member and reports the result', async () => {
  let reply = (): Response => response({ outcome: 'observed', cursorState: 'preserved' });
  const posts = compactionApi(
    () => response({ catIds: ['mcode-m4'] }),
    () => reply(),
  );
  const { result, member } = await compactionWorkbench();
  await waitFor(() => expect(member('mcode-m4').nativeCompact).toBe(true));
  expect(member('opus').nativeCompact).toBe(false);
  await act(async () => {
    await expect(result.current.action('stCompress', { k: 'opus' })).rejects.toThrow('此会话不支持原生压缩。');
  });
  expect(posts).toHaveLength(0);
  await act(() => result.current.action('stCompress', { k: 'mcode-m4' }));
  expect(posts).toEqual([JSON.stringify({ sessionId: 'native-m4' })]);
  expect(member('mcode-m4').compactResult).toEqual({ outcome: 'observed', usageUnavailable: false });
  expect(member('opus').compactResult).toBeNull();
  reply = () => response({ outcome: 'not_needed', cursorState: 'preserved', contextUsageStatus: 'unavailable' });
  await act(() => result.current.action('stCompress', { k: 'mcode-m4' }));
  expect(member('mcode-m4').compactResult).toEqual({ outcome: 'not_needed', usageUnavailable: true });
});
it('native compaction waits past the route native deadline instead of the default transport deadline', async () => {
  compactionApi(
    () => response({ catIds: ['mcode-m4'] }),
    () => response({ outcome: 'observed', cursorState: 'preserved' }),
  );
  const { result, member } = await compactionWorkbench();
  await waitFor(() => expect(member('mcode-m4').nativeCompact).toBe(true));
  await act(() => result.current.action('stCompress', { k: 'mcode-m4' }));
  // Admission and initialize may take 30 s before the native compact starts its
  // own 120 s, so the client has to outwait 150 s of server budgets. A real
  // session took 28–75 s, so the default 30 s gave up first and the server
  // finished a compaction the client had already reported as failed.
  expect(compactionDeadlines).toHaveLength(1);
  expect(compactionDeadlines[0]).toBeGreaterThan(150_000);
  // The same-origin rewrite proxy closes the request at 190 s.
  expect(compactionDeadlines[0]).toBeLessThan(190_000);
});
it('an unconfirmed capability leaves native compaction unavailable and never writes', async () => {
  const posts = compactionApi(
    () => new Response(JSON.stringify({ error: 'Identity required' }), { status: 401 }),
    () => response({ outcome: 'observed' }),
  );
  const { result, member } = await compactionWorkbench();
  await waitFor(() => expect(member('mcode-m4').nativeCompact).toBeNull());
  await act(async () => {
    await expect(result.current.action('stCompress', { k: 'mcode-m4' })).rejects.toThrow(
      '尚未确认此部署的原生压缩能力',
    );
  });
  expect(posts).toHaveLength(0);
});
it('a replaced native session is reported by its code and the earlier result does not follow the new record', async () => {
  const posts = compactionApi(
    () => response({ catIds: ['mcode-m4'] }),
    () =>
      new Response(JSON.stringify({ error: 'Native session changed', code: 'NATIVE_SESSION_CHANGED' }), {
        status: 409,
      }),
  );
  const { result, member } = await compactionWorkbench();
  await waitFor(() => expect(member('mcode-m4').nativeCompact).toBe(true));
  await act(async () => {
    await expect(result.current.action('stCompress', { k: 'mcode-m4' })).rejects.toThrow(
      '会话状态已变化，请刷新后重试。',
    );
  });
  expect(posts).toEqual([JSON.stringify({ sessionId: 'native-m4' })]);
  expect(member('mcode-m4').compactResult).toBeNull();
});
