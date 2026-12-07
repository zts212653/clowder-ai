import type { ClientRequest } from './client-request.js';

export type V1Subscribe = (path: string, init?: RequestInit) => Promise<Response>;

export const collectiveV1RedisResource = { scopeId: 'redis_configuration_status', displayName: '核对 Redis 配置状态' };

export function collectiveV1Api(request: ClientRequest) {
  return {
    list: (collectiveId: string, signal?: AbortSignal) =>
      request<import('@cat-cafe/shared').CollectiveV1SessionIndex>(
        `/api/v1/sessions?collectiveId=${encodeURIComponent(collectiveId)}`,
        { signal },
      ),
    detail: (id: string, signal?: AbortSignal) =>
      request<import('@cat-cafe/shared').CollectiveV1SessionDetail>(`/api/v1/sessions/${encodeURIComponent(id)}`, {
        signal,
      }),
    create: (input: { collectiveId: string; title: string; memberHumanIds: string[] }) =>
      request<{ session: import('@cat-cafe/shared').CollectiveV1Session }>('/api/v1/sessions', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    change: (id: string, path: string, method: 'POST' | 'PATCH' | 'DELETE', input?: unknown) =>
      request<void>(`/api/v1/sessions/${encodeURIComponent(id)}/${path}`, {
        method,
        body: input === undefined ? undefined : JSON.stringify(input),
      }),
    decide: (id: string, decision: 'approved_once' | 'rejected') =>
      request<void>(`/api/v1/approvals/${encodeURIComponent(id)}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision }),
      }),
  };
}

export async function receiveCollectiveChanges(
  subscribe: V1Subscribe,
  collectiveId: string,
  signal: AbortSignal,
  onChange: () => void,
) {
  while (!signal.aborted) {
    try {
      const response = await subscribe(`/api/v1/events/stream?collectiveId=${encodeURIComponent(collectiveId)}`, {
        signal,
        headers: { accept: 'text/event-stream' },
      });
      if (!response.body) return;
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      // Read a fresh projection on reconnect as updates may have happened while this client was away.
      onChange();
      let pending = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        pending += value;
        const frames = pending.split(/\r?\n\r?\n/);
        pending = frames.pop() ?? '';
        if (frames.some((frame) => /^event: ?changed\s*$/m.test(frame))) onChange();
      }
    } catch (error) {
      if (signal.aborted) return;
      console.debug('Collective live update reconnecting', error instanceof Error ? error.name : 'UnknownError');
    }
    if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
}
