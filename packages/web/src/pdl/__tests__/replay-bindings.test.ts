import { afterEach, expect, it, vi } from 'vitest';
import { apiFetch } from '@/utils/api-client';
import { useReplayBindings } from '../useReplayBindings';
import { act, cleanup, renderHook, waitFor } from './hook-host';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));
afterEach(async () => {
  await cleanup();
  vi.resetAllMocks();
});

it('opens on a readable Hub bubble and cancels sealed detail on leaving', async () => {
  const detail = Promise.withResolvers<Response>();
  let transcriptSignal: AbortSignal | null | undefined;
  vi.mocked(apiFetch).mockImplementation(async (url, init) => {
    const path = String(url);
    if (path.startsWith('/api/messages?'))
      return Response.json({
        messages: [
          { id: 'placeholder', type: 'system', timestamp: 1, content: '' },
          { id: 'first', type: 'user', timestamp: 2, content: 'Readable first message' },
        ],
      });
    if (path.endsWith('/sessions')) return Response.json({ sessions: [{ id: 's1', status: 'sealed' }] });
    transcriptSignal = init?.signal;
    return detail.promise;
  });
  let needed = true;
  const hook = renderHook(() => useReplayBindings([], needed));
  await act(() => hook.result.current.action('replayOpen', { id: 'thread' }));
  await waitFor(() => {
    expect(hook.result.current.data.messages.find((m) => m.content === 'Readable first message')).toBeDefined();
    expect(transcriptSignal).toBeDefined();
  });
  needed = false;
  await act(async () => hook.rerender());
  expect(transcriptSignal?.aborted).toBe(true);
  detail.resolve(Response.json({ events: [] }));
});
