import { apiFetch } from './api-client';
import { type ApiSessionIdentity, apiSessionIdentity } from './api-session-identity';
import { waitForPromiseWithSignal } from './bounded-fetch';

const initialReads = new Set(['/api/memory/catalog', '/api/memory/recall', '/api/projects/index-state']);
const startup = new WeakMap<ApiSessionIdentity, Promise<void> | null>();

/** Share one bounded readiness request. A dismissed view cannot cancel another view's first read. */
export function waitForInitialMemory(path: string, signal?: AbortSignal | null) {
  const session = apiSessionIdentity.getSnapshot();
  if (!session.ownerUserId || !initialReads.has(path.split('?', 1)[0]!)) return;
  let waiting = startup.get(session);
  if (waiting === null) return;
  if (!waiting) {
    waiting = apiFetch('/api/memory/status?wait=initial', undefined, { sessionIdentity: session })
      .then(async (response) => {
        if (!response.ok) throw new Error('Memory status unavailable');
        // The following read remains authoritative, including a disabled or failed provider.
        await response.json();
      })
      .finally(() => startup.set(session, null));
    startup.set(session, waiting);
  }
  return waitForPromiseWithSignal(waiting, signal).then(() => {
    if (apiSessionIdentity.getSnapshot() !== session) throw new DOMException('Session changed', 'AbortError');
  });
}
