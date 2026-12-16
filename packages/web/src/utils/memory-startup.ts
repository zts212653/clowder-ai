import { apiFetch } from './api-client';
import { type ApiSessionIdentity, apiSessionIdentity } from './api-session-identity';
import { waitForPromiseWithSignal } from './bounded-fetch';

const initialReads = new Set([
  '/api/memory/catalog',
  '/api/memory/recall',
  '/api/memory/people',
  '/api/memory/profile',
  '/api/memory/events',
  '/api/memory/entities',
  '/api/memory/taste',
  '/api/memory/library-feed',
  '/api/memory/maintenance',
  '/api/evidence/status',
  '/api/f163/health-report',
  '/api/projects/index-state',
]);
const startup = new WeakMap<ApiSessionIdentity, Promise<void> | null>();

/** Share startup across views. A dismissed view cannot cancel another view's first read. */
export function waitForInitialMemory(path: string, signal?: AbortSignal | null) {
  const session = apiSessionIdentity.getSnapshot();
  if (!session.ownerUserId || !initialReads.has(path.split('?', 1)[0]!)) return;
  let waiting = startup.get(session);
  if (waiting === null) return;
  if (!waiting) {
    waiting = (async () => {
      // A 20s status wait can expire before the provider is admitted. Rejoin
      // only a live startup, leaving terminal failures to the requested read.
      for (let attempt = 0; attempt < 3; attempt++) {
        const response = await apiFetch('/api/memory/status?wait=initial', undefined, { sessionIdentity: session });
        if (!response.ok) throw new Error('Memory status unavailable');
        const status = await response.json();
        if (status.state !== 'starting' || status.retryable !== true) {
          startup.set(session, null);
          return;
        }
      }
      throw new Error('Memory plugin is still starting');
    })().catch((error) => {
      startup.delete(session);
      throw error;
    });
    startup.set(session, waiting);
  }
  return waitForPromiseWithSignal(waiting, signal).then(() => {
    if (apiSessionIdentity.getSnapshot() !== session) throw new DOMException('Session changed', 'AbortError');
  });
}
