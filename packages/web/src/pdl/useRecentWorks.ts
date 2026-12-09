import type { GlobalArtifactsResponse } from '@cat-cafe/shared';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useWorksSourceRefresh } from '@/hooks/useThreadArtifacts';
import { type ApiSessionIdentity, apiSessionIdentity } from '@/utils/api-session-identity';
import type { ChatData } from './chat-models';
import { request } from './owner-api';
import { workKey } from './useReviewBindings';

const HISTORY_RETRY_DELAYS = [3_000, 7_000, 30_000];
type RecentWorksRead = {
  projectId: string | null;
  load: string;
  historyPending?: boolean;
  artifacts: (GlobalArtifactsResponse['artifacts'][number] & { navigationId: string })[];
};
const RECENT_WORKS_CACHE_TTL = 5_000;
const RECENT_WORKS_CACHE_LIMIT = 16;
const recentWorksCache = new WeakMap<
  ApiSessionIdentity,
  Map<string | null, { expiresAt: number; read: RecentWorksRead }>
>();

/** The same recent-works reader feeds the new-conversation page and workbench home. */
export function useRecentWorks(data: ChatData, needed: boolean | number = false) {
  const projectId =
    data.threadId === 'default'
      ? data.newProjectId || null
      : data.threads.find((thread) => thread.id === data.threadId)?.projectPath;
  const session = useSyncExternalStore(
    apiSessionIdentity.subscribe,
    apiSessionIdentity.getSnapshot,
    apiSessionIdentity.getSnapshot,
  );
  const [attempt, retry] = useState(0);
  const autoReads = useRef<{ projectId: typeof projectId; count: number }>({ projectId: undefined, count: 0 });
  const sourceChanged = useCallback(() => retry((n) => n + 1), []);
  useWorksSourceRefresh(undefined, Boolean(needed), sourceChanged);
  const [result, setResult] = useState<{ session: ApiSessionIdentity; read: RecentWorksRead }>();
  const cached = projectId === undefined ? undefined : recentWorksCache.get(session)?.get(projectId);
  const read =
    result?.session === session && result.read.projectId === projectId
      ? result.read
      : cached && cached.expiresAt > Date.now()
        ? cached.read
        : { projectId: projectId ?? null, load: 'loading', artifacts: [] };
  useEffect(() => {
    const scope = needed ? projectId : undefined;
    if (autoReads.current.projectId !== scope) autoReads.current = { projectId: scope, count: 0 };
    if (!needed || projectId === undefined) return;
    const abort = new AbortController();
    let historyRetry: number | undefined;
    const cache =
      recentWorksCache.get(session) ?? new Map<string | null, { expiresAt: number; read: RecentWorksRead }>();
    recentWorksCache.set(session, cache);
    const scopedCache = cache.get(projectId);
    if (scopedCache && scopedCache.expiresAt <= Date.now()) cache.delete(projectId);
    void request<GlobalArtifactsResponse & { complete: boolean; historyPending?: true }>(
      `/api/artifacts?view=recent-works&limit=3${projectId === null ? '' : `&projectId=${encodeURIComponent(projectId)}`}`,
      { signal: abort.signal },
    ).then(
      (result) => {
        if (abort.signal.aborted) return;
        const load = result.artifacts.length ? '' : result.complete ? 'empty' : 'partial';
        const next: RecentWorksRead = {
          projectId,
          load,
          historyPending: result.historyPending === true,
          artifacts: result.artifacts.map((work) => ({ ...work, navigationId: workKey(work) })),
        };
        setResult({ session, read: next });
        if (next.artifacts.length || result.complete) {
          cache.delete(projectId);
          cache.set(projectId, { read: next, expiresAt: Date.now() + RECENT_WORKS_CACHE_TTL });
          if (cache.size > RECENT_WORKS_CACHE_LIMIT) cache.delete(cache.keys().next().value ?? null);
        }
        if (result.historyPending) {
          const index = autoReads.current.count;
          historyRetry = window.setTimeout(() => {
            autoReads.current.count = Math.min(index + 1, HISTORY_RETRY_DELAYS.length - 1);
            sourceChanged();
          }, HISTORY_RETRY_DELAYS[index]);
        } else autoReads.current.count = 0;
      },
      () => {
        if (!abort.signal.aborted) {
          autoReads.current.count = 0;
          setResult((current) => ({
            session,
            read:
              current?.session === session && current.read.projectId === projectId && current.read.artifacts.length
                ? current.read
                : scopedCache?.expiresAt && scopedCache.expiresAt > Date.now() && scopedCache.read.artifacts.length
                  ? scopedCache.read
                  : { projectId, load: 'error', artifacts: [] },
          }));
        }
      },
    );
    return () => {
      abort.abort();
      window.clearTimeout(historyRetry);
    };
  }, [needed, projectId, attempt, sourceChanged, session]);
  const owners = useMemo(
    () => (read.projectId === projectId && read.load === '' ? read.artifacts : []),
    [read, projectId],
  );
  return {
    data: read,
    owners,
    action: async (name: string) => {
      if (name !== 'cafeRwRetry') return false;
      retry((n) => n + 1);
      return true;
    },
  };
}
