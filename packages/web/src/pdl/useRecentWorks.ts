import type { GlobalArtifactsResponse } from '@cat-cafe/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWorksSourceRefresh } from '@/hooks/useThreadArtifacts';
import type { ChatData } from './chat-models';
import { request } from './owner-api';
import { workKey } from './useReviewBindings';

const HISTORY_RETRY_DELAYS = [3_000, 7_000, 30_000];

/** The same recent-works reader feeds the new-conversation page and workbench home. */
export function useRecentWorks(data: ChatData, needed: boolean | number = false) {
  const projectId =
    data.threadId === 'default'
      ? data.newProjectId || null
      : data.threads.find((thread) => thread.id === data.threadId)?.projectPath;
  const [attempt, retry] = useState(0);
  const autoReads = useRef<{ projectId: typeof projectId; count: number }>({ projectId: undefined, count: 0 });
  const sourceChanged = useCallback(() => retry((n) => n + 1), []);
  useWorksSourceRefresh(undefined, Boolean(needed), sourceChanged);
  const [read, setRead] = useState<{
    projectId: string | null;
    load: string;
    historyPending?: boolean;
    artifacts: (GlobalArtifactsResponse['artifacts'][number] & { navigationId: string })[];
  }>({ projectId: null, load: 'loading', artifacts: [] });
  useEffect(() => {
    const scope = needed ? projectId : undefined;
    if (autoReads.current.projectId !== scope) autoReads.current = { projectId: scope, count: 0 };
    if (!needed || projectId === undefined) return;
    const abort = new AbortController();
    let historyRetry: number | undefined;
    setRead((current) => (current.projectId === projectId ? current : { projectId, load: 'loading', artifacts: [] }));
    void request<GlobalArtifactsResponse & { complete: boolean; historyPending?: true }>(
      `/api/artifacts?view=recent-works&limit=3${projectId === null ? '' : `&projectId=${encodeURIComponent(projectId)}`}`,
      { signal: abort.signal },
    ).then(
      (result) => {
        if (abort.signal.aborted) return;
        const load = result.artifacts.length
          ? ''
          : result.complete
            ? 'empty'
            : result.historyPending
              ? 'partial'
              : 'error';
        setRead({
          projectId,
          load,
          historyPending: result.historyPending === true,
          artifacts: result.artifacts.map((work) => ({ ...work, navigationId: workKey(work) })),
        });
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
          setRead((current) =>
            current.projectId === projectId && current.artifacts.length
              ? current
              : { projectId, load: 'error', artifacts: [] },
          );
        }
      },
    );
    return () => {
      abort.abort();
      window.clearTimeout(historyRetry);
    };
  }, [needed, projectId, attempt, sourceChanged]);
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
