import { readFileSync } from 'node:fs';
import { useEffect } from 'react';
import { ScriptTarget, transpileModule } from 'typescript';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useMemoryRead } from '@/components/memory/page/use-memory-read';
import { useApprovalStatus } from '@/components/rich/use-approval-status';
import { approvalRow, okRead, storeItem } from '@/components/shell/mailbox/__tests__/mailbox-fixtures';
import { readScopedRecallJson } from '@/hooks/recall-scoped-read';
import { readApprovalProducerBody } from '@/lib/approval-producer-read';
import { approvalResultRead } from '@/lib/approval-result-read';
import { useApprovalHubStore } from '@/stores/approvalHubStore';
import { anchoredApprovalNavigation } from '@/test-support/approval-navigation';
import { apiFetch } from '@/utils/api-client';
import { markApiGetGeneration } from '@/utils/api-get-generation';
import { apiSessionIdentity, observeApiSessionOwner } from '@/utils/api-session-identity';
import { invalidateSidebarProjection } from '@/utils/sidebar-thread-snapshot';
import { MemoryMessageOwnerBinding } from '../memory-message-proposals';
import { request } from '../owner-api';
import { ProposalRecordBinding } from '../PdlAppHost';
import {
  type ProposalBinding,
  type ProposalTarget,
  proposalTarget,
  proposalView,
  readProposal,
  recheckProposal,
} from '../proposal-models';
import { useMessageSourceBindings } from '../useMessageSourceBindings';
import { useRecallBindings } from '../useRecallBindings';
import { useSidebarBindings } from '../useSidebarBindings';
import { fixtureData } from './chat-fixture';
import { act, cleanup, renderHook, waitFor } from './hook-host';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn(), API_URL: 'https://api.test' }));
beforeEach(() => {
  vi.mocked(apiFetch).mockReset();
  approvalResultRead.clear();
  observeApiSessionOwner('owner');
});
afterEach(cleanup);

it('keeps the shared native body intact and projects the proposal binding from that body', async () => {
  const target: ProposalTarget = {
    feature: 'F128',
    id: 'proposal',
    threadId: 'thread',
    mid: 'message',
    blockId: 'card',
  };
  const proposal = {
    proposalId: target.id,
    status: 'pending',
    sourceThreadId: target.threadId,
    sourceCatId: 'codex',
    cardMessageId: target.mid,
    title: 'A separate task',
    reason: 'Separate work',
    parentThreadId: target.threadId,
    preferredCats: ['codex'],
    projectPath: '/project',
    createdBy: 'owner',
    createdAt: 1,
  };
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ proposal }));
  let binding!: ProposalBinding;
  const changed = (value: ProposalBinding) => {
    binding = value;
  };
  renderHook(
    () => null,
    () => <ProposalRecordBinding target={target} generation={1} changed={changed} />,
  );
  await waitFor(() => expect(binding.current).toBe(true));
  const key = { owner: 'owner', producer: target.feature, proposalId: target.id };
  const held = approvalResultRead.snapshot<{ proposal: typeof proposal }>(key, 'native').value!;
  expect(held).toEqual({ proposal });
  expect(binding.record).toBe(held.proposal);
  expect(proposalView(binding, false, false, {})?.fields).toContainEqual({ field: 'members', v: ['codex'] });
  expect(await readApprovalProducerBody(key, '/api/proposals/proposal')).toBe(held);
  expect(await readProposal(target)).toBe(binding.record);
  const status = renderHook(() => useApprovalStatus('F128', target.id, '/api/proposals/proposal'));
  await waitFor(() => expect(status.result.current.status).toBe('pending'));
  expect(status.result.current.record).toBe(binding.record);
  expect(apiFetch).toHaveBeenCalledTimes(1);
  await act(() => approvalResultRead.seedFacts(key, { native: { proposal: { ...proposal, title: 'Updated task' } } }));
  expect(binding.record?.proposalId).toBe(target.id);
  expect(proposalView(binding, false, false, {})?.title).toBe('Updated task');
  expect(status.result.current.record).toBe(binding.record);
  expect(apiFetch).toHaveBeenCalledTimes(1);
});

it('shares one activation check across initial memory reads and leaves later reads on the fast path', async () => {
  observeApiSessionOwner('memory-owner');
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/memory/status?wait=initial') await ready;
    return Response.json({ state: 'ready' });
  });
  const reads = [request('/api/memory/recall?days=0'), request('/api/projects/index-state?projectPath=work')];
  const abort = new AbortController();
  const cancelled = request('/api/memory/catalog', { signal: abort.signal });
  abort.abort();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  expect(vi.mocked(apiFetch).mock.calls.map(([path]) => path)).toEqual(['/api/memory/status?wait=initial']);
  release();
  await Promise.all(reads);
  await request('/api/memory/catalog');
  expect(vi.mocked(apiFetch).mock.calls.map(([path]) => path)).toEqual([
    '/api/memory/status?wait=initial',
    '/api/memory/recall?days=0',
    '/api/projects/index-state?projectPath=work',
    '/api/memory/catalog',
  ]);
});

it('does not release owner reads after HTTP 200 while a cold memory install is still starting', async () => {
  observeApiSessionOwner('slow-memory-owner');
  const status = '/api/memory/status?wait=initial';
  const paths = ['/api/memory/catalog', '/api/memory/recall?days=0', '/api/projects/index-state?projectPath=work'];
  let checks = 0;
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === status && ++checks < 3) return Response.json({ state: 'starting', retryable: true });
    return Response.json({ state: 'ready', retryable: false });
  });
  await Promise.all(paths.map((path) => request(path)));
  expect(vi.mocked(apiFetch).mock.calls.map(([path]) => path)).toEqual([status, status, status, ...paths]);
});

it('shares restart across the memory workbench and drops recall reads for departed threads', async () => {
  observeApiSessionOwner('restarting-memory-owner');
  const status = '/api/memory/status?wait=initial';
  const ready = Promise.withResolvers<Response>();
  vi.mocked(apiFetch).mockImplementation(async (path) => (path === status ? ready.promise : Response.json({})));
  const paths = [
    '/api/memory/people?limit=20',
    '/api/memory/profile',
    '/api/memory/events?limit=20',
    '/api/memory/entities',
    '/api/memory/taste',
    '/api/memory/library-feed',
    '/api/memory/maintenance',
    '/api/memory/catalog',
    '/api/evidence/status',
    '/api/f163/health-report',
  ];
  const reads = paths.map((path) => request(path));
  let visible = true;
  const closed = renderHook(() => useMemoryRead('/api/memory/taste?limit=1', undefined, visible));
  visible = false;
  await act(closed.rerender);
  const previous = new AbortController();
  const departed = request('/api/memory/recall?threadId=previous', { signal: previous.signal });
  const current = '/api/memory/recall?days=7&source=all';
  const recall = readScopedRecallJson(current, 'v1', new AbortController().signal);
  previous.abort();
  await expect(departed).rejects.toMatchObject({ name: 'AbortError' });
  expect(vi.mocked(apiFetch).mock.calls.map(([path]) => path)).toEqual([status]);
  ready.resolve(Response.json({ state: 'ready' }));
  await Promise.all([...reads, recall]);
  expect(vi.mocked(apiFetch).mock.calls.map(([path]) => path)).toEqual([status, ...paths, current]);
});

it('leaves a disabled memory provider unavailable without retrying its status', async () => {
  observeApiSessionOwner('disabled-memory-owner');
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(Response.json({ state: 'unavailable', retryable: false }))
    .mockResolvedValueOnce(Response.json({ error: 'memory_unavailable' }, { status: 503 }));
  await expect(request('/api/memory/catalog')).rejects.toMatchObject({ status: 503 });
  expect(apiFetch).toHaveBeenCalledTimes(2);
});

it('bounds a stalled activation once for all consumers and lets the next owner read check again', async () => {
  observeApiSessionOwner('stalled-memory-owner');
  const status = '/api/memory/status?wait=initial';
  vi.mocked(apiFetch).mockImplementation(async () => Response.json({ state: 'starting', retryable: true }));
  await Promise.all([
    expect(request('/api/memory/catalog')).rejects.toThrow('still starting'),
    expect(request('/api/memory/taste')).rejects.toThrow('still starting'),
  ]);
  expect(vi.mocked(apiFetch).mock.calls.map(([path]) => path)).toEqual([status, status, status]);
  vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ state: 'ready', retryable: false }));
  vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ collections: [] }));
  await expect(request('/api/memory/catalog')).resolves.toEqual({ collections: [] });
  const retried = vi.mocked(apiFetch).mock.calls.slice(3);
  expect(retried.map(([path]) => path)).toEqual([status, '/api/memory/catalog']);
});

it('pulls recall once on entry and uses message increments without re-reading when history or a final reply arrives', async () => {
  vi.mocked(apiFetch).mockImplementation(async () =>
    Response.json({
      days: 0,
      from: 0,
      to: 20,
      readStatus: 'ready',
      records: [
        {
          threadId: 'pdl-test',
          threadTitle: 'A conversation',
          event: { id: 'history', query: 'Stored search', timestamp: 1 },
        },
      ],
      replies: [],
      nextCursor: null,
    }),
  );
  let data = { ...fixtureData(), messages: [] as ReturnType<typeof fixtureData>['messages'] },
    needed: number | false = false;
  const ui = { recallFor: null, recallExpected: 0 };
  const hook = renderHook(() => useRecallBindings(data, ui, needed));
  expect(apiFetch).not.toHaveBeenCalled();
  needed = 1;
  await act(hook.rerender);
  await waitFor(() => expect(hook.result.current.data.load).toBe(''));
  expect(apiFetch).toHaveBeenCalledTimes(2);
  expect(vi.mocked(apiFetch).mock.calls[0]?.[0]).toBe('/api/memory/status?wait=initial');
  expect(apiFetch).toHaveBeenLastCalledWith(
    '/api/memory/recall?days=0&threadId=pdl-test&limit=100',
    expect.anything(),
    undefined,
  );
  data = { ...data, messages: fixtureData().messages };
  await act(hook.rerender);
  expect(apiFetch).toHaveBeenCalledTimes(2);
  const streaming = {
    ...data.messages[1],
    id: 'streaming',
    isStreaming: true,
    toolEvents: [
      {
        id: 'live-search',
        type: 'tool_use' as const,
        label: 'search_evidence',
        detail: '{"query":"Live search"}',
        toolUseId: 'tool',
        timestamp: 10,
      },
    ],
  };
  data = { ...data, messages: [...data.messages, streaming] };
  await act(hook.rerender);
  expect(hook.result.current.data.events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 'history', query: 'Stored search' }),
      expect.objectContaining({ id: 'live-search', query: 'Live search', messageId: 'streaming' }),
    ]),
  );
  data = {
    ...data,
    messages: [
      ...data.messages.slice(0, -1),
      {
        ...streaming,
        isStreaming: false,
        toolEvents: [
          ...streaming.toolEvents,
          {
            id: 'live-result',
            type: 'tool_result',
            label: 'search_evidence',
            toolUseId: 'tool',
            timestamp: 11,
            detail: 'Evidence search results:\nFound 2 result(s) for "Live search":',
          },
        ],
      },
    ],
  };
  await act(hook.rerender);
  expect(hook.result.current.data.events.find((event) => event.id === 'live-search')).toMatchObject({ resultCount: 2 });
  expect(apiFetch).toHaveBeenCalledTimes(2);
  needed = false;
  await act(hook.rerender);
  needed = 1;
  await act(hook.rerender);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(3));
  await act(() => hook.result.current.action('refresh', { k: 'recall' }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(4));
  needed = 2;
  await act(hook.rerender);
  await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(5));
});

function readReceiptHarness() {
  const source = readFileSync('src/pdl/PdlAppHost.tsx', 'utf8');
  const effect = source.split('  const messageCount = history.messages.length;')[1].split('\n  const patchThread =')[0];
  const invoke = new Function(
    'useEffect',
    'history',
    'exportMids',
    'documentVisible',
    'engineMounted',
    'need',
    'request',
    'threadId',
    'notifyHandledMentionRead',
    'scheduleSidebarBackgroundInvalidation',
    'useSidebarProjectionStore',
    'apiSessionIdentity',
    transpileModule('const messageCount = history.messages.length;' + effect, {
      compilerOptions: { target: ScriptTarget.ES2022 },
    }).outputText,
  );
  return (...args: unknown[]) => invoke(...args, apiSessionIdentity);
}

it('skips scheduling for no-op acknowledgements and schedules a read on advance', async () => {
  const readReceipt = readReceiptHarness();
  const notify = vi.fn(),
    invalidate = vi.fn(async () => true);
  let advanced = false;
  vi.mocked(apiFetch).mockImplementation(async () =>
    Response.json({ caughtUp: true, advanced, handledMention: false, messageId: 'latest' }),
  );
  let messages: ReturnType<typeof fixtureData>['messages'] = [],
    needed: number | false = false;
  const hook = renderHook(() =>
    readReceipt(useEffect, { messages }, undefined, true, true, () => needed, request, 'thread', notify, invalidate, {
      getState: () => ({ rows: [] }),
    }),
  );
  expect(apiFetch).not.toHaveBeenCalled();
  needed = 1;
  await act(hook.rerender);
  await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  expect(invalidate).not.toHaveBeenCalled();

  advanced = true;
  messages = fixtureData().messages;
  await act(hook.rerender);
  await waitFor(() => expect(invalidate).toHaveBeenCalledExactlyOnceWith('read_latest'));
  expect(notify).toHaveBeenCalledTimes(2);
});

it('keeps the canonical read when an acknowledgement is not caught up', async () => {
  const readReceipt = readReceiptHarness();
  const notify = vi.fn(),
    invalidate = vi.fn(async () => true);
  vi.mocked(apiFetch).mockImplementation(async () => Response.json({ caughtUp: false, messageId: 'latest' }));
  let needed: number | false = 1;
  renderHook(() =>
    readReceipt(
      useEffect,
      { messages: fixtureData().messages },
      undefined,
      true,
      true,
      () => needed,
      request,
      'thread',
      notify,
      invalidate,
      { getState: () => ({ rows: [] }) },
    ),
  );
  await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(1));
  needed = false;
});

it('keeps the sidebar source through conversation changes and re-pulls it only on an explicit invalidation', async () => {
  const canonical = '/api/threads?view=sidebar&scope=startup';
  const directory = `${canonical}&details=deferred`;
  let generation = 0;
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === directory || path === canonical) {
      const response = Response.json({ threads: [], detailsDeferred: path === directory });
      markApiGetGeneration(response, ++generation);
      return response;
    }
    if (path === '/api/labels') return Response.json([]);
    if (path === '/api/config/thread-attention') return Response.json({ groups: [], open: {} });
    throw new Error('Unexpected source read: ' + path);
  });
  let data = fixtureData();
  const hook = renderHook(() => useSidebarBindings(data, 1));
  const reads = () => vi.mocked(apiFetch).mock.calls.filter(([path]) => path === directory || path === canonical);
  const paths = () => reads().map(([path]) => path);
  await waitFor(() => expect(paths()).toEqual([directory, canonical]));
  data = { ...data, threadId: 'another-thread', messages: [] };
  await act(hook.rerender);
  data = { ...data, messages: fixtureData().messages };
  await act(hook.rerender);
  expect(paths()).toEqual([directory, canonical]);
  await act(invalidateSidebarProjection);
  expect(paths()).toEqual([directory, canonical, canonical]);
  expect(reads().every(([, init]) => init?.method === undefined || init.method === 'GET')).toBe(true);
});

it('shares uncertain approval and explicit readback between inbox and native cards, then reads back sidebar Group placement', async () => {
  const target: ProposalTarget = {
    feature: 'F128',
    id: 'shared-proposal',
    threadId: 'source',
    mid: 'card',
    blockId: 'block',
  };
  let approved = false,
    attempts = 0;
  const proposal = () => ({
    proposalId: target.id,
    status: approved ? 'approved' : 'pending',
    sourceThreadId: target.threadId,
    sourceCatId: 'codex',
    cardMessageId: target.mid,
    title: 'Task',
    reason: 'Separate work',
    parentThreadId: 'source',
    preferredCats: ['codex'],
    projectPath: '/project',
    createdBy: 'owner',
    createdAt: 1,
    ...(approved ? { createdThreadId: 'created', attentionGroupId: 'group' } : {}),
  });
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path.endsWith('/approve') && init?.method === 'POST') {
      if (++attempts === 1) throw new Error('unknown result');
      approved = true;
      return Response.json({ status: 'approved', threadId: 'created' });
    }
    if (path === '/api/proposals/shared-proposal') return Response.json({ proposal: proposal() });
    if (path === '/api/config/thread-attention')
      return Response.json({ groups: approved ? [{ id: 'group', threadIds: ['created'] }] : [] });
    if (path === '/api/labels') return Response.json([]);
    return Response.json({ threads: [] });
  });
  const oldHub = useApprovalHubStore.getState();
  useApprovalHubStore.setState({
    ensurePending: vi.fn(async () => {}),
    items: [
      {
        proposalId: target.id,
        sourceFeatureId: 'F128',
        requesterCatId: 'codex',
        ownerUserId: 'owner',
        summary: 'Task',
        detail: {},
        navigation: anchoredApprovalNavigation('source', { cardMessageId: 'card' }),
        inlineApprovable: true,
        resolution: 'open',
        materialization: { state: 'not_started' },
        createdAt: 1,
      },
    ],
    pendingOwnerUserId: 'owner',
    pendingReadAvailable: true,
    pendingReadFailureCode: null,
    pendingReadRetryAt: null,
    isLoading: false,
  });
  try {
    let native!: ProposalBinding;
    const changed = (binding: ProposalBinding) => {
      native = binding;
    };
    renderHook(
      () => null,
      () => <ProposalRecordBinding target={target} generation={1} changed={changed} />,
    );
    const inbox = renderHook(() => useMessageSourceBindings(fixtureData()));
    const sidebar = renderHook(() => useSidebarBindings(fixtureData(), true));
    await waitFor(() => expect(native?.record).toBeDefined());
    await act(async () => {
      await expect(
        inbox.result.current.action('inboxDecide', { id: target.id, owner: 'owner', res: 'accept' }),
      ).rejects.toThrow('unknown result');
    });
    expect(proposalView(native, false, false, {})).toMatchObject({ recovery: 'uncertain', canApprove: false });
    await act(() => window.dispatchEvent(new Event('focus')));
    expect(proposalView(native, false, false, {})).toMatchObject({ recovery: 'uncertain', canApprove: false });
    await act(async () => {
      await expect(
        inbox.result.current.action('inboxDecide', { id: target.id, owner: 'owner', res: 'accept' }),
      ).rejects.toThrow('proposalRecovery.blocked');
    });
    expect(attempts).toBe(1);
    await act(() => recheckProposal(native));
    expect(proposalView(native, false, false, {})?.canApprove).toBe(true);
    await act(() => inbox.result.current.action('inboxDecide', { id: target.id, owner: 'owner', res: 'accept' }));
    expect(attempts).toBe(2);
    expect(proposalView(native, false, false, {})).toMatchObject({
      recovery: 'placement',
      canApprove: false,
      openId: 'created',
    });
    expect(sidebar.result.current.data.owner?.preferences.groups).toMatchObject([
      { id: 'group', threadIds: ['created'] },
    ]);
    expect(inbox.result.current.data.inboxRecoveries?.[target.id]?.phase).toBe('placement');
    await act(() => inbox.result.current.action('inboxReadback', { id: target.id }));
    expect(attempts).toBe(2);
  } finally {
    useApprovalHubStore.setState(oldHub);
  }
});

it('does not decide a cached F128 card while the pending read is unavailable', async () => {
  const target: ProposalTarget = {
    feature: 'F128',
    id: 'stale-cache',
    threadId: 'source',
    mid: 'card',
    blockId: 'block',
  };
  const previous = useApprovalHubStore.getState();
  useApprovalHubStore.setState({
    ensurePending: vi.fn(async () => {}),
    items: [
      storeItem({
        proposalId: target.id,
        sourceFeatureId: 'F128',
        ownerUserId: 'owner',
        navigation: anchoredApprovalNavigation('source', { cardMessageId: target.mid }),
      }),
    ],
    pendingOwnerUserId: 'owner',
    // The exact post-503 shape: ensurePending returns at once and leaves the last cards behind.
    pendingReadAvailable: false,
    pendingReadFailureCode: 'APPROVAL_HISTORY_PREPARING',
    pendingReadRetryAt: Date.now() + 4_000,
    isLoading: false,
  });
  vi.mocked(apiFetch).mockRejectedValue(new Error('a stale cache must not decide'));
  try {
    const inbox = renderHook(() => useMessageSourceBindings(fixtureData()));
    await act(async () => {
      await expect(
        inbox.result.current.action('inboxDecide', { id: target.id, owner: 'owner', res: 'accept' }),
      ).rejects.toThrow('proposalRecovery.blocked');
    });
    expect(apiFetch).not.toHaveBeenCalled();
  } finally {
    useApprovalHubStore.setState(previous);
  }
});

it("does not decide another owner's cached approval after the session owner changes", async () => {
  const target = { id: 'other-owner', mid: 'card' };
  observeApiSessionOwner('another-owner');
  const previous = useApprovalHubStore.getState();
  useApprovalHubStore.setState({
    ensurePending: vi.fn(async () => {}),
    items: [
      storeItem({
        proposalId: target.id,
        sourceFeatureId: 'F193',
        ownerUserId: 'owner',
        navigation: anchoredApprovalNavigation('source', { cardMessageId: target.mid }),
      }),
    ],
    pendingOwnerUserId: 'owner',
    pendingReadAvailable: true,
    pendingReadFailureCode: null,
    pendingReadRetryAt: null,
    isLoading: false,
  });
  vi.mocked(apiFetch).mockRejectedValue(new Error("another owner's card must not decide"));
  try {
    const inbox = renderHook(() => useMessageSourceBindings(fixtureData()));
    await act(async () => {
      await expect(
        inbox.result.current.action('inboxDecide', { id: target.id, owner: 'owner', res: 'accept' }),
      ).rejects.toThrow('proposalRecovery.blocked');
    });
    expect(apiFetch).not.toHaveBeenCalled();
  } finally {
    useApprovalHubStore.setState(previous);
  }
});

it('reconciles a durable read receipt after a newer request or a thread switch', async () => {
  const readReceipt = readReceiptHarness();
  const notify = vi.fn();
  const invalidate = vi.fn(async () => true);
  const late = Promise.withResolvers<Response>();
  const wrongOwner = Promise.withResolvers<Response>();
  const committed = () => Response.json({ caughtUp: true, advanced: true, handledMention: true });
  vi.mocked(apiFetch)
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(Response.json({ caughtUp: true, advanced: false, handledMention: false }))
    .mockReturnValueOnce(wrongOwner.promise);
  let threadId = 'first';
  let messages: ReturnType<typeof fixtureData>['messages'] = [];
  const hook = renderHook(() =>
    readReceipt(useEffect, { messages }, undefined, true, true, () => 1, request, threadId, notify, invalidate, {
      getState: () => ({ rows: [] }),
    }),
  );
  messages = fixtureData().messages;
  await act(hook.rerender);
  await waitFor(() => expect(notify).toHaveBeenCalledOnce());
  threadId = 'second';
  await act(hook.rerender);
  await act(() => late.resolve(committed()));
  expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ handledMention: true }));
  expect(invalidate).toHaveBeenCalledExactlyOnceWith('read_latest');
  observeApiSessionOwner('another owner');
  await act(() => wrongOwner.resolve(committed()));
  expect(invalidate).toHaveBeenCalledOnce();
});

it.each([
  ['F221', 'initial'],
  ['F231', 'initial'],
  ['F221', 'superseded'],
  ['F231', 'superseded'],
] as const)('enables the actual %s original-card binding after a %s read', async (feature, mode) => {
  const block = {
    kind: 'card' as const,
    v: 1 as const,
    id: `${feature === 'F221' ? 'taste-proposal' : 'profile-update'}-flat`,
    title: 'Original proposal',
    meta: { approval: { producerId: feature, canonicalProposalId: 'flat' } },
  };
  const item = storeItem({
    proposalId: 'flat',
    sourceFeatureId: feature,
    ownerUserId: 'owner',
    expiresAt: Date.now() - 1,
    detail: { decisionDigest: 'original-digest' },
    navigation: {
      state: 'anchored',
      originRef: { kind: 'message', threadId: 'thread', messageId: 'origin' },
      approvalCardRef: { threadId: 'thread', messageId: 'message' },
    },
  });
  const row = {
    ...approvalRow(item),
    originalApprovalCard: { cardRef: { threadId: 'thread', messageId: 'message', blockId: block.id }, block },
  };
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/session') return Response.json({ userId: 'owner' });
    if (String(path).includes('/approval-hub/pending')) return Response.json({ items: [item], count: 1 });
    if (String(path).includes('/concierge/work/decisions')) {
      const state = okRead([row], { identity: { ownerUserId: 'owner' } });
      return Response.json(state.kind === 'ok' ? state.read : null);
    }
    if (mode === 'superseded') throw new DOMException('Stale approval read', 'AbortError');
    return Response.json({ proposalId: 'flat', status: 'pending' });
  });
  let binding: { current: boolean } | undefined;
  const changed = (value: { current: boolean }) => {
    binding = value;
  };
  renderHook(
    () => null,
    () =>
      feature === 'F221' ? (
        <MemoryMessageOwnerBinding
          target={{ feature, id: 'flat', threadId: 'thread', mid: 'message', block }}
          generation={1}
          changed={changed}
        />
      ) : (
        <ProposalRecordBinding target={proposalTarget(block, 'thread', 'message')!} generation={1} changed={changed} />
      ),
  );
  if (mode === 'superseded') {
    const key = { owner: 'owner', producer: feature, proposalId: 'flat' };
    await waitFor(() => expect(approvalResultRead.snapshot(key, 'message-native').failed).toBe(true));
    await act(() => approvalResultRead.seed(key, 'native', { proposalId: 'flat', status: 'pending' }));
  }
  await waitFor(() => expect(binding?.current).toBe(true));
  expect(
    approvalResultRead.snapshot({ owner: 'owner', producer: feature, proposalId: 'flat' }, 'native').value,
  ).toEqual({ proposalId: 'flat', status: 'pending' });
});
