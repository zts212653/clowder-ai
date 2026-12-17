import type { InvocationTrajectorySummary, ThreadArtifactDTO } from '@cat-cafe/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fetchThreadReplayEvents } from '@/lib/story-player/thread-replay-fetcher';
import { apiFetch } from '@/utils/api-client';
import { useBoardBindings } from '../useBoardBindings';
import { useExecutionBindings } from '../useExecutionBindings';
import { useOpsBindings } from '../useOpsBindings';
import { useRecentWorks } from '../useRecentWorks';
import { useReplayBindings } from '../useReplayBindings';
import { useReviewBindings } from '../useReviewBindings';
import { fixtureData, fixtureUi } from './chat-fixture';
import { act, cleanup, renderHook, waitFor } from './hook-host';
import { projectOwner, useOwnerProjection } from './owner-console';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn(), API_URL: 'https://api.test' }));
vi.mock('@/lib/story-player/thread-replay-fetcher', () => ({ fetchThreadReplayEvents: vi.fn() }));
let works: ThreadArtifactDTO[] = [];
vi.mock('@/hooks/useThreadArtifacts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useThreadArtifacts')>()),
  useThreadArtifacts: () => ({ works, loading: false, error: false }),
}));
vi.mock('@/hooks/useGlobalArtifacts', () => ({
  useGlobalArtifacts: () => ({ artifacts: [], loading: false, error: false, workLineage: 'resolved', complete: true }),
}));

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
beforeEach(() => {
  vi.resetAllMocks();
  works = [];
});
afterEach(async () => {
  await cleanup();
  vi.unstubAllGlobals();
});

const run: InvocationTrajectorySummary = {
  invocationId: 'old-invocation',
  sessionId: 'old-session',
  sessionSeq: 0,
  sessionStatus: 'sealed',
  threadId: 'pdl-test',
  catId: 'codex',
  status: 'done',
  startedAt: 1,
  durationMs: 2,
  eventCount: 1,
  statusEventCount: 0,
  toolUseCount: 0,
  toolResultCount: 0,
  messageCount: 1,
  errorCount: 0,
  toolNames: [],
  keyMessages: ['Original run'],
};
it('searches the full transcript owner and opens an exact hit outside the recent invocation list', async () => {
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    const url = new URL(String(path), 'https://api.test');
    if (url.pathname.endsWith('/sessions/search')) {
      expect(url.searchParams.get('scope')).toBe('transcripts');
      expect(url.searchParams.get('q')).toBe('buried text');
      return response({
        hits: [
          {
            kind: 'event',
            sessionId: 'old-session',
            snippet: 'buried text from the full record',
            pointer: { eventNo: 3, invocationId: 'old-invocation' },
          },
          {
            kind: 'event',
            sessionId: 'old-session',
            snippet: 'buried text without an invocation',
            pointer: { eventNo: 80 },
          },
        ],
      });
    }
    if (url.pathname.endsWith('/invocations/old-invocation'))
      return response({
        invocationId: run.invocationId,
        summary: run,
        total: 1,
        events: [
          {
            v: 1,
            t: 1,
            threadId: run.threadId,
            sessionId: run.sessionId,
            catId: run.catId,
            invocationId: run.invocationId,
            eventNo: 3,
            event: { type: 'text', content: 'Full owner record' },
          },
        ],
      });
    if (url.pathname.endsWith('/old-session/events')) {
      expect(url.searchParams.get('cursor')).toBe('80');
      return response({ messages: [{ eventNo: 80, content: 'Exact ungrouped hit' }] });
    }
    if (url.pathname.endsWith('/sessions'))
      return response({ sessions: [{ id: 'old-session', catId: 'codex', status: 'sealed', seq: 0, createdAt: 1 }] });
    if (url.pathname.endsWith('/invocations')) return response({ invocations: [] });
    if (url.pathname === '/api/external-runtime-sessions') return response({ sessions: [] });
    throw new Error(String(path));
  });
  const state = { tjMode: 'timeline', execQ: '' };
  const { result } = renderHook(() =>
    useOwnerProjection('execution', useExecutionBindings(fixtureData(), state, true), { ws: state }),
  );
  await waitFor(() => expect(result.current.project('').load).toBe(''));
  await act(() => result.current.action('execSearch', { q: 'buried text' }));
  await waitFor(() => expect(result.current.project(state.execQ).hits).toHaveLength(2));
  expect(result.current.project(state.execQ).hits[0]).toMatchObject({
    preview: 'buried text from the full record',
    args: { sessionId: 'old-session', v: 'old-invocation' },
  });
  await act(() => result.current.action('execOpen', { sessionId: 'old-session', v: 'old-invocation' }));
  expect(result.current.project(state.execQ)).toMatchObject({
    run: {
      id: 'old-invocation',
      rawRecords: expect.arrayContaining([
        expect.objectContaining({ event: expect.objectContaining({ content: 'Full owner record' }) }),
      ]),
    },
  });
  const hit = result.current.project(state.execQ).hits[1]!;
  expect(hit.args).toEqual({ sessionId: 'old-session', eventNo: '80' });
  await act(() =>
    result.current.action('externalSessionOpen', { sessionId: hit.args.sessionId, eventNo: hit.args.eventNo! }),
  );
  expect(result.current.project(state.execQ)).toMatchObject({ externalDetail: { body: ['Exact ungrouped hit'] } });
  await act(() => result.current.action('refresh', { k: 'exec' }));
  expect(result.current.project(state.execQ)).toMatchObject({ externalDetail: { body: ['Exact ungrouped hit'] } });
});

it('joins exact oversized event slices and then continues the external chat cursor', async () => {
  const content = 'BEGIN ' + 'x'.repeat(9000) + ' TAIL';
  const serialized = JSON.stringify({ type: 'text', content });
  const offsets: number[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    const url = new URL(String(path), 'https://api.test');
    if (url.pathname === '/api/external-runtime-sessions')
      return response({
        sessions: [
          {
            sessionId: 'external',
            threadId: 'pdl-test',
            binding: { mode: 'thread', threadId: 'pdl-test' },
            catId: 'codex',
            model: 'Real model',
            lifecycle: { state: 'active' },
            lastObservedAt: 1,
          },
        ],
      });
    if (url.pathname.endsWith('/sessions')) return response({ sessions: [] });
    if (url.pathname.endsWith('/invocations')) return response({ invocations: [] });
    if (url.pathname.endsWith('/events')) {
      if (url.searchParams.get('view') === 'chat')
        return response(
          url.searchParams.get('cursor') === '18'
            ? { messages: [{ content: 'Next page', eventNo: 18 }] }
            : { messages: [{ oversized: true, eventNo: 17 }], nextCursor: { eventNo: 18 } },
        );
      expect(url.searchParams.get('cursor')).toBe('17');
      expect(url.searchParams.get('limit')).toBe('1');
      const offset = Number(url.searchParams.get('charOffset'));
      offsets.push(offset);
      return response({
        eventNo: 17,
        charOffset: offset,
        eventSlice: serialized.slice(offset, offset + 8000),
        ...(offset === 0 ? { nextCharOffset: 8000 } : {}),
      });
    }
    throw new Error(String(path));
  });
  const { result } = renderHook(() =>
    useOwnerProjection('execution', useExecutionBindings(fixtureData(), { tjMode: 'timeline' }, true)),
  );
  await waitFor(() => expect(result.current.project('').load).toBe(''));
  await act(() => result.current.action('externalSessionOpen', { sessionId: 'external' }));
  expect(result.current.project('')).toMatchObject({ externalDetail: { body: [content], more: true } });
  expect(offsets).toEqual([0, 8000]);
  await act(() => result.current.action('runtimeExternalMore', { sessionId: 'external' }));
  expect(result.current.project('')).toMatchObject({
    externalDetail: { body: [content, 'Next page'], more: false },
  });
});

it('opens published Markdown, PR, audio and binary content in the existing work VM', async () => {
  works = [
    {
      type: 'file',
      name: 'owner.md',
      url: '/uploads/owner.md',
      ref: 'owner.md',
      sourceMessageId: 'message-md',
      catId: 'codex',
      createdAt: 1,
    },
    { type: 'pr', name: 'Owner PR', ref: 'org/repo#51', sourceMessageId: 'message-pr', catId: 'codex', createdAt: 2 },
    {
      type: 'audio',
      name: 'owner.mp3',
      url: '/uploads/owner.mp3',
      sourceMessageId: 'message-audio',
      catId: 'codex',
      createdAt: 3,
    },
    {
      type: 'file',
      name: 'owner.zip',
      url: '/uploads/owner.zip',
      sourceMessageId: 'message-bin',
      catId: 'codex',
      createdAt: 4,
    },
  ];
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/uploads/owner.md') return new Response('# Published owner text');
    if (path === '/api/uploads/owner.zip/file-info')
      return response({ local: false, mime: 'application/zip', byteLength: 2048 });
    throw new Error(String(path));
  });
  const { result } = renderHook(() =>
    useOwnerProjection('reviews', useReviewBindings('pdl-test', fixtureUi(), undefined, true)),
  );
  await act(() => result.current.action('workOpen', { i: '0' }));
  await waitFor(() =>
    expect(result.current.project().work?.text).toMatchObject({ md: '# Published owner text', mode: 'render' }),
  );
  expect(result.current.project().work?.media).toBeNull();
  result.current.project().workTextState.mode = 'src';
  expect(result.current.project().work?.text).toMatchObject({ mode: 'src' });
  await act(() => result.current.action('workOpen', { i: '1' }));
  expect(result.current.project().work?.pr).toMatchObject({ url: 'https://github.com/org/repo/pull/51' });
  await act(() => result.current.action('workOpen', { i: '2' }));
  expect(result.current.project().work?.media).toMatchObject({
    kind: 'audio',
    src: 'https://api.test/uploads/owner.mp3',
  });
  await act(() => result.current.action('workOpen', { i: '3' }));
  expect(result.current.project().work?.bin).toMatchObject({ source: 'https://api.test/uploads/owner.zip' });
});

it('reveals cinematic assistant text gradually and restores the complete canonical text when paused or seeking', async () => {
  const full = 'Cinematic owner answer. '.repeat(24);
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  vi.mocked(fetchThreadReplayEvents).mockResolvedValue({
    partial: false,
    events: [
      {
        v: 1,
        t: 1000,
        threadId: 'pdl-test',
        catId: 'codex',
        sessionId: 'session',
        cliSessionId: 'cli',
        eventNo: 0,
        event: { type: 'user', content: 'Question' },
      },
      {
        v: 1,
        t: 2000,
        threadId: 'pdl-test',
        catId: 'codex',
        sessionId: 'session',
        cliSessionId: 'cli',
        eventNo: 1,
        event: { type: 'assistant', content: full },
      },
      {
        v: 1,
        t: 11000,
        threadId: 'pdl-test',
        catId: 'codex',
        sessionId: 'session',
        cliSessionId: 'cli',
        eventNo: 2,
        event: { type: 'user', content: 'Later question' },
      },
    ],
  });
  const { result } = renderHook(() => useOwnerProjection('replay', useReplayBindings(undefined, true)));
  await act(() => result.current.action('replayOpen', { id: 'pdl-test' }));
  await waitFor(() => expect(result.current.project().theater.load).toBe(''));
  const frame = async (at: number) => {
    const [id, callback] = frames.entries().next().value!;
    frames.delete(id);
    await act(() => callback(at));
  };
  await act(() => result.current.action('rpPlay', {}));
  await frame(0);
  await frame(20);
  await frame(60);
  await frame(100);
  expect(result.current.project().replayState.on).toBe(true);
  expect(JSON.stringify(result.current.project().theater.items)).toContain('Cinematic');
  expect(JSON.stringify(result.current.project().theater.items)).not.toContain(full);
  await act(() => result.current.action('rpPlay', {}));
  expect(result.current.project().replayState.on).toBe(false);
  expect(JSON.stringify(result.current.project().theater.items)).toContain(full);
  await act(() => result.current.action('rpSeek', { v: '0' }));
  expect(JSON.stringify(result.current.project().theater.items)).not.toContain('Cinematic');
  await act(() => result.current.action('rpSeek', { v: '1' }));
  expect(JSON.stringify(result.current.project().theater.items)).toContain(full);
});

it('aggregates the selected feature lanes into the same replay engine and returns to the current thread', async () => {
  const raw = (threadId: string, t: number) => ({
    v: 1 as const,
    t,
    threadId,
    catId: 'codex',
    sessionId: threadId,
    cliSessionId: threadId,
    eventNo: 0,
    event: { type: 'user', content: 'Source ' + threadId },
  });
  const originals = [raw('lane-a', 1000), raw('lane-b', 2000)];
  const before = JSON.stringify(originals);
  vi.mocked(fetchThreadReplayEvents).mockImplementation(async (threadId) => ({
    events: threadId === 'pdl-test' ? [raw(threadId, 500)] : [originals.find((event) => event.threadId === threadId)!],
    partial: threadId === 'lane-b',
  }));
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    expect(path).toBe('/api/story/feat:F901/rendering');
    return response({ lanes: [{ threadId: 'lane-a' }, { threadId: 'lane-b' }] });
  });
  const { result } = renderHook(() =>
    useOwnerProjection(
      'replay',
      useReplayBindings(
        [
          {
            id: 'feature-owner',
            title: 'Owner feature',
            tags: ['F901'],
            userId: 'user',
            summary: '',
            priority: 'p2',
            status: 'open',
            createdBy: 'user',
            createdAt: 1,
            updatedAt: 1,
            audit: [],
          },
        ],
        true,
      ),
    ),
  );
  await act(() => result.current.action('replayOpen', { id: 'pdl-test' }));
  await waitFor(() => expect(result.current.project().theater.load).toBe(''));
  await act(() => result.current.action('rpSource', { v: 'F901' }));
  await waitFor(() => expect(result.current.project().theater.player?.time.count).toBe(1));
  await act(() => result.current.action('rpSeek', { v: '1' }));
  expect(JSON.stringify(result.current.project().theater.items)).toContain('Source lane-a');
  expect(JSON.stringify(result.current.project().theater.items)).toContain('Source lane-b');
  expect(result.current.project().theater.title).toBe('Owner feature');
  expect(result.current.project().theater.partial).toBe(true);
  expect(JSON.stringify(originals)).toBe(before);
  await act(() => result.current.action('rpSource', { v: 'thread' }));
  await waitFor(() => expect(result.current.project().theater.player?.time.count).toBe(1));
  expect(result.current.project().replayState.source).toBe('thread');
  expect(result.current.project().theater.partial).toBe(false);
  expect(JSON.stringify(result.current.project().theater.items)).toContain('Source pdl-test');
});

it('opens only the self-claim board dialog and writes claim commands to the backlog owner', async () => {
  const item = {
    id: 'backlog-owner',
    title: '[F901] Owner item',
    summary: 'Actual item',
    status: 'open',
    priority: 'p2',
    tags: ['F901'],
    createdBy: 'owner',
    createdAt: 1,
    updatedAt: 1,
  };
  const writes: { path: string; method: string; body: unknown }[] = [];
  vi.mocked(apiFetch).mockImplementation(async (raw, init) => {
    const path = new URL(String(raw), 'https://api.test').pathname;
    if (init?.method && init.method !== 'GET') {
      writes.push({ path, method: init.method, body: JSON.parse(String(init.body)) });
      return response({ ok: true });
    }
    if (path === '/api/backlog/items') return response({ items: [item] });
    if (path === '/api/backlog/self-claim-policy') return response({ scopes: { codex: 'once' } });
    throw new Error(String(raw));
  });
  const state = { boardV: 'list', hbItem: null, hbView: 'sug', depScope: 'all', node: null, zoom: 1, pan: [0, 0] };
  const { result } = renderHook(() =>
    useOwnerProjection('board', useBoardBindings(fixtureData(), state, true), { ws: state }),
  );
  await waitFor(() => expect(result.current.project().hubPanel.load).toBe(''));
  await act(async () => {
    expect(
      await result.current.action('boardDialog', { kind: 'triage', projectId: 'retired', cardId: 'retired' }),
    ).toBe(false);
  });
  expect(result.current.project().boardDialog).toBeNull();
  await act(() => result.current.action('boardDialog', { kind: 'hbSelfClaim', k: item.id }));
  expect(result.current.project().boardDialog).toMatchObject({
    scopes: { codex: 'once' },
    args: { kind: 'hbSelfClaim', k: item.id },
  });
  const claim = { catId: 'codex', why: 'Owner why', plan: 'Owner plan', requestedPhase: 'research' };
  await act(() => result.current.action('hbSelfClaim', { id: item.id, body: JSON.stringify(claim) }));
  await act(() => result.current.action('hbReclaim', { id: item.id }));
  expect(writes).toEqual([
    { path: '/api/backlog/items/backlog-owner/self-claim', method: 'POST', body: claim },
    { path: '/api/backlog/items/backlog-owner/lease/reclaim', method: 'POST', body: {} },
  ]);
});

it('opens a project recent work in the existing work owner with shared Office metadata and its actual binary source', async () => {
  const office = {
    type: 'file',
    name: 'owner.pptx',
    url: '/api/workspace/file/raw?worktreeId=source-wt&path=owner.pptx',
    ref: 'owner.pptx',
    catId: 'codex',
    createdAt: 1,
    threadId: 'source-thread',
    sourceMessageId: 'source-message',
    threadTitle: 'Source thread',
    work: { contentRef: 'owner-office', ownerRevision: 7, currentOwnerRevision: 7 },
  };
  vi.mocked(apiFetch).mockImplementation(async (raw) => {
    const url = new URL(String(raw), 'https://api.test');
    if (url.pathname === '/api/artifacts')
      return response({ artifacts: [office], complete: true, workLineage: 'resolved' });
    if (url.pathname === '/api/workspace/resolve-file-source')
      return response({ kind: 'file', worktreeId: 'source-wt', path: 'owner.pptx' });
    expect(url.pathname).toBe('/api/workspace/file');
    expect(Object.fromEntries(url.searchParams)).toEqual({ worktreeId: 'source-wt', path: 'owner.pptx' });
    return response({
      path: 'owner.pptx',
      content: '',
      binary: true,
      truncated: false,
      mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      size: 4096,
      modifiedAt: '2026-11-04',
      pageCount: 12,
      pageUnit: 'slides',
    });
  });
  const data = fixtureData(),
    ui = fixtureUi();
  const { result } = renderHook(() => {
    const recent = useOwnerProjection('recentWorks', useRecentWorks(data, true), { data, ui });
    const review = useOwnerProjection('reviews', useReviewBindings(data.threadId, ui, recent.owners, true), {
      data,
      ui,
    });
    return { recent, review };
  });
  await waitFor(() => expect(result.current.recent.project().recentWorks.rw.load).toBe(''));
  const row = result.current.recent.project().recentWorks.rw.works.items[0];
  expect(row).toMatchObject({ args: { id: row.id } });
  await act(() => result.current.review.action('workOpen', row.args));
  expect(result.current.review.project().work).toMatchObject({
    title: 'owner.pptx',
    bin: { source: 'https://api.test/api/workspace/file/raw?worktreeId=source-wt&path=owner.pptx' },
    fileInfo: {
      pageCount: 12,
      pageUnit: 'slides',
      mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    },
  });
  expect(ui.lb).not.toBeNull();
});

it('reads persistence warnings and per-route summaries without turning missing step counts into zero (#179/#180)', async () => {
  const summaryScopes: Record<string, string>[] = [];
  let memory = true,
    summaryFailed = false;
  vi.mocked(apiFetch).mockImplementation(async (raw) => {
    const url = new URL(String(raw), 'https://api.test');
    if (url.pathname === '/api/system/status')
      return response({
        storageMode: memory ? 'memory' : 'redis',
        storage: {
          mode: memory ? 'memory' : 'redis',
          persistent: !memory,
          warning: memory ? 'Memory mode: data will be lost on restart.' : null,
        },
      });
    if (url.pathname === '/api/telemetry/health')
      return response({
        status: 'healthy',
        uptime: 120,
        otelEnabled: true,
        errorRate: 0,
        traceStore: { spanCount: 3, maxSpans: 100, oldestStoredAt: 1 },
        metricsSnapshotStore: null,
        timestamp: 2,
      });
    if (url.pathname === '/api/config/env-summary') return response({ variables: [] });
    if (url.pathname === '/api/telemetry/metrics/history') return response({ snapshots: [] });
    if (url.pathname === '/api/telemetry/traces')
      return response({
        spans: [
          { traceId: 'trace-one', spanId: 'route-a', name: 'cat_cafe.route' },
          { traceId: 'trace-one', spanId: 'route-b', name: 'cat_cafe.route' },
          { traceId: 'trace-one', spanId: 'tool-a', name: 'cat_cafe.mcp_call' },
        ],
      });
    expect(url.pathname).toBe('/api/telemetry/step-summary');
    summaryScopes.push(Object.fromEntries(url.searchParams));
    return summaryFailed
      ? response({ error: 'summary_unavailable' }, 503)
      : response({
          traceId: 'trace-one',
          routeSpanId: url.searchParams.get('routeSpanId'),
          agent_loop_count: null,
          tool_call_count: null,
          a2a_dispatch_count: null,
          duration_ms: 123,
          token_total: 250,
          error_count: 1,
          is_restored: false,
          width_avg_tools_per_loop: null,
          agent_loop_partial: false,
        });
  });
  const state = {
    opsView: 'obs',
    obsV: 'overview',
    toolCat: '',
    toolType: '',
    toolRange: 7,
    rpReview: false,
    rpArch: false,
  };
  const { result } = renderHook(() => useOpsBindings(fixtureData(), state, true));
  await waitFor(() =>
    expect(projectOwner('ops', result.current, state, fixtureData()).cafeWsOps.obs).toMatchObject({
      telemetryOff: false,
      persistence: { mode: 'memory', persistent: false, warning: 'Memory mode: data will be lost on restart.' },
      steps: expect.arrayContaining([
        expect.objectContaining({
          summary: expect.objectContaining({
            routeSpanId: 'route-a',
            agent_loop_count: null,
            tool_call_count: null,
            a2a_dispatch_count: null,
            duration_ms: 123,
            width_avg_tools_per_loop: null,
          }),
        }),
      ]),
    }),
  );
  memory = false;
  await act(() => result.current.action('refresh', { k: 'obs' }));
  expect(projectOwner('ops', result.current, state, fixtureData()).cafeWsOps.obs).toMatchObject({
    telemetryOff: false,
    persistence: { mode: 'redis', persistent: true, warning: null },
  });
  summaryFailed = true;
  await act(async () => {
    await expect(result.current.action('refresh', { k: 'obs' })).rejects.toThrow('summary_unavailable');
  });
  expect(projectOwner('ops', result.current, state, fixtureData(), undefined).cafeWsOps.load).toBe('error');
});
