import { afterEach, expect, it, vi } from 'vitest';
import { useRoutingPreview } from '@/hooks/useRoutingPreview';
import { apiFetch } from '@/utils/api-client';
import { API_HTTP_RECOVERED, apiSessionIdentity, observeApiSessionOwner } from '@/utils/api-session-identity';
import { act, cleanup, renderHook } from './hook-host';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));
afterEach(async () => {
  await cleanup();
  observeApiSessionOwner(null);
  vi.useRealTimers();
});

it.each([
  true,
  false,
])('retries the failed new conversation recipient only for the original session (%s)', async (sameOwner) => {
  vi.useFakeTimers();
  observeApiSessionOwner('owner');
  const sessionIdentity = apiSessionIdentity.getSnapshot();
  const fetch = vi.mocked(apiFetch).mockReset();
  fetch
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(Response.json({ targetCats: ['codex'], reason: { kind: 'default_cat' } }));
  const hook = renderHook(() =>
    useRoutingPreview({
      enabled: true,
      content: 'draft',
      scope: { scope: 'new-thread', preferredCats: [] },
      sessionIdentity,
    }),
  );
  await act(async () => vi.advanceTimersByTimeAsync(150));
  expect(hook.result.current.status).toBe('error');
  if (!sameOwner) observeApiSessionOwner('other');
  await act(() => {
    window.dispatchEvent(new Event(API_HTTP_RECOVERED));
    window.dispatchEvent(new Event(API_HTTP_RECOVERED));
  });
  await act(async () => vi.advanceTimersByTimeAsync(150));
  expect(fetch).toHaveBeenCalledTimes(sameOwner ? 2 : 1);
  expect(fetch.mock.calls[0]?.[2]?.sessionIdentity).toBe(sessionIdentity);
  expect(hook.result.current.status).toBe(sameOwner ? 'ready' : 'error');
});

it('keeps unchanged idle and pending routing data while the draft changes', async () => {
  vi.useFakeTimers();
  let text = '',
    enabled = false;
  vi.mocked(apiFetch).mockClear();
  vi.mocked(apiFetch).mockImplementation(() => new Promise(() => {}));
  const hook = renderHook(() =>
    useRoutingPreview({ enabled, content: text, scope: { scope: 'thread', threadId: 'thread' } }),
  );
  const idle = hook.result.current;
  text = 'h';
  await act(hook.rerender);
  expect(hook.result.current).toBe(idle);
  expect(apiFetch).not.toHaveBeenCalled();
  enabled = true;
  await act(hook.rerender);
  const pending = hook.result.current;
  expect(pending.status).toBe('loading');
  text = 'he';
  await act(hook.rerender);
  expect(hook.result.current).toBe(pending);
  await act(async () => vi.advanceTimersByTimeAsync(150));
  expect(apiFetch).toHaveBeenCalledTimes(1);
});

it('retains an identical routing receipt while still asking the router about the complete draft', async () => {
  vi.useFakeTimers();
  let text = '',
    cats = ['codex'],
    requiresConfirmation = false;
  vi.mocked(apiFetch).mockImplementation(async () =>
    Response.json({ targetCats: cats, reason: { kind: 'default_cat' }, requiresConfirmation }),
  );
  const hook = renderHook(() =>
    useRoutingPreview({ enabled: true, content: text, scope: { scope: 'thread', threadId: 'thread' } }),
  );
  await act(async () => vi.advanceTimersByTimeAsync(150));
  const base = hook.result.current;
  expect(base.status).toBe('ready');
  text = 'hello world';
  await act(hook.rerender);
  await act(async () => vi.advanceTimersByTimeAsync(150));
  expect(hook.result.current).toBe(base);
  expect(apiFetch).toHaveBeenLastCalledWith(
    '/api/routing/preview',
    expect.objectContaining({
      body: JSON.stringify({ scope: 'thread', threadId: 'thread', content: text }),
    }),
    undefined,
  );
  cats = ['other'];
  text += '!';
  await act(hook.rerender);
  await act(async () => vi.advanceTimersByTimeAsync(150));
  expect(hook.result.current).not.toBe(base);
  expect(hook.result.current.targetCats).toEqual(['other']);
  requiresConfirmation = true;
  text += '!';
  await act(hook.rerender);
  await act(async () => vi.advanceTimersByTimeAsync(150));
  expect(hook.result.current).toMatchObject({ status: 'ready', targetCats: ['other'], requiresConfirmation: true });
});

it('clears a confirmed home route when switching projects and waits for the new receipt', async () => {
  vi.useFakeTimers();
  let project = '/first';
  const next = Promise.withResolvers<Response>();
  vi.mocked(apiFetch)
    .mockReset()
    .mockResolvedValueOnce(Response.json({ targetCats: ['codex'], reason: { kind: 'default_cat' } }))
    .mockReturnValueOnce(next.promise);
  const hook = renderHook(() =>
    useRoutingPreview({
      enabled: true,
      content: '',
      scope: { scope: 'new-thread', preferredCats: [] },
      refreshKey: project,
    }),
  );
  expect(hook.result.current.status).toBe('loading');
  await act(async () => vi.advanceTimersByTimeAsync(150));
  expect(hook.result.current.targetCats).toEqual(['codex']);

  project = '/next';
  await act(hook.rerender);
  expect(hook.result.current).toMatchObject({ status: 'loading', targetCats: [] });
  await act(async () => vi.advanceTimersByTimeAsync(150));
  expect(apiFetch).toHaveBeenLastCalledWith(
    '/api/routing/preview',
    expect.objectContaining({ body: JSON.stringify({ scope: 'new-thread', preferredCats: [], content: '' }) }),
    undefined,
  );
  await act(() => next.resolve(Response.json({ targetCats: ['owner-target'], reason: { kind: 'default_cat' } })));
  expect(hook.result.current).toMatchObject({ status: 'ready', targetCats: ['owner-target'] });
});
