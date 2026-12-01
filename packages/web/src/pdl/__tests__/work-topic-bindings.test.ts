import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from '@/utils/api-client';
import { useWorkTopicBindings } from '../useWorkTopicBindings';
import { act, cleanup, renderHook, waitFor } from './hook-host';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));
beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const listBody = {
  topics: [
    {
      topic: {
        id: 'wtopic_1',
        ownerUserId: 'default-user',
        title: '主题一',
        status: 'active',
        membershipVersion: 1,
        createdAt: 1,
        updatedAt: 2,
      },
      threadCount: 1,
      directoryCount: 0,
    },
  ],
};
const detailBody = {
  topic: {
    id: 'wtopic_1',
    ownerUserId: 'default-user',
    title: '主题一',
    status: 'active',
    membershipVersion: 1,
    createdAt: 1,
    updatedAt: 2,
  },
  directories: [],
  threadIds: ['thread-a'],
  topicDirectory: { available: false, reason: 'workspace_unavailable' },
};

function route(url: string): unknown {
  if (url === '/api/work-topics?status=all') return listBody;
  if (url === '/api/work-topics/wtopic_1') return detailBody;
  if (url === '/api/work-topics' || url.startsWith('/api/work-topics?')) return { id: 'wtopic_new' };
  if (url.endsWith('/threads')) return {};
  if (url.includes('/threads/')) return {};
  if (url.startsWith('/api/work-topics/wtopic_1/deliveries')) {
    throw Object.assign(new Error('来源查询未完成'), { status: 503, code: 'SOURCE_LOOKUP_INCOMPLETE' });
  }
  return {};
}

describe('useWorkTopicBindings', () => {
  it('reads the owner topic list and the active topic detail', async () => {
    vi.mocked(apiFetch).mockImplementation(async (url: string) => json(route(url)));
    const hook = renderHook(() => useWorkTopicBindings(true, { activeTopicId: 'wtopic_1' }));
    await waitFor(() => expect(hook.result.current.data.list.load).toBe('ready'));
    await waitFor(() => expect(hook.result.current.data.detail.detail?.title).toBe('主题一'));
    expect(hook.result.current.owners[0]?.href).toBe('#topic/wtopic_1');
    expect(vi.mocked(apiFetch)).toHaveBeenCalledWith('/api/work-topics?status=all', undefined, {
      afterCurrentGet: true,
    });
    expect(vi.mocked(apiFetch)).toHaveBeenCalledWith('/api/work-topics/wtopic_1', undefined, {
      afterCurrentGet: true,
    });
  });

  it('creates a topic, attaches and detaches a thread, then archives', async () => {
    vi.mocked(apiFetch).mockImplementation(async (url: string) => json(route(url)));
    const hook = renderHook(() => useWorkTopicBindings(true, { activeTopicId: 'wtopic_1' }));
    await waitFor(() => expect(hook.result.current.data.list.load).toBe('ready'));

    const created = await act(() => hook.result.current.action('wtCreate', { title: '新主题' }));
    expect(created.ok).toBe(true);
    // The Host returns the WorkTopic itself; the PDL must surface its id.
    expect(created.details).toEqual({ topicId: 'wtopic_new' });
    const createCall = vi
      .mocked(apiFetch)
      .mock.calls.find(([url, init]) => url === '/api/work-topics' && (init as RequestInit)?.method === 'POST');
    expect(createCall?.[0]).toBe('/api/work-topics');
    expect(JSON.parse(String((createCall?.[1] as RequestInit).body))).toMatchObject({ title: '新主题' });

    const attached = await act(() =>
      hook.result.current.action('wtAttachThread', { topicId: 'wtopic_1', threadId: 'thread-x' }),
    );
    expect(attached.ok).toBe(true);
    expect(vi.mocked(apiFetch)).toHaveBeenCalledWith(
      '/api/work-topics/wtopic_1/threads',
      expect.objectContaining({ method: 'POST' }),
      undefined,
    );

    const detached = await act(() =>
      hook.result.current.action('wtDetachThread', { topicId: 'wtopic_1', threadId: 'thread-x' }),
    );
    expect(detached.ok).toBe(true);
    expect(vi.mocked(apiFetch)).toHaveBeenCalledWith(
      '/api/work-topics/wtopic_1/threads/thread-x',
      expect.objectContaining({ method: 'DELETE' }),
      undefined,
    );

    const archived = await act(() => hook.result.current.action('wtArchive', { topicId: 'wtopic_1' }));
    expect(archived.ok).toBe(true);
    const archiveCall = vi
      .mocked(apiFetch)
      .mock.calls.find(
        ([url, init]) => url === '/api/work-topics/wtopic_1' && (init as RequestInit)?.method === 'PATCH',
      );
    expect(JSON.parse(String((archiveCall?.[1] as RequestInit).body))).toEqual({ status: 'archived' });
  });

  it('returns the typed incomplete-source failure instead of writing a delivery', async () => {
    vi.mocked(apiFetch).mockImplementation(async (url: string) => json(route(url)));
    const hook = renderHook(() => useWorkTopicBindings(true, { activeTopicId: 'wtopic_1' }));
    await waitFor(() => expect(hook.result.current.data.list.load).toBe('ready'));
    const result = await act(() =>
      hook.result.current.action('wtSaveDelivery', {
        topicId: 'wtopic_1',
        contentBase64: 'aGk=',
        relativePath: 'saved.txt',
        sourceWorkContentRef: 'work-x',
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.code).toBe('SOURCE_LOOKUP_INCOMPLETE');
    expect(result.message).toContain('未写入台账');
  });
});
it('creates a conversation through the topic binding so the Host owns the directory', async () => {
  const hook = renderHook(() => useWorkTopicBindings(true, { activeTopicId: 'wtopic_1' }));
  await waitFor(() => expect(hook.result.current.data.detail.detail?.title).toBe('主题一'));
  await act(() =>
    hook.result.current.action('wtCreateThread', { topicId: 'wtopic_1', directoryBindingId: 'wtbind_1' }),
  );
  const call = vi
    .mocked(apiFetch)
    .mock.calls.find((entry) => String(entry[0]) === '/api/threads' && entry[1]?.method === 'POST');
  expect(call).toBeTruthy();
  const body = JSON.parse(String(call?.[1]?.body ?? '{}')) as Record<string, unknown>;
  expect(body.workTopicId).toBe('wtopic_1');
  expect(body.directoryBindingId).toBe('wtbind_1');
  expect(typeof body.idempotencyKey).toBe('string');
});
