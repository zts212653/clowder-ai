import type { GlobalArtifactsResponse } from '@cat-cafe/shared';
import { projectRecentWorks } from '@cat-cafe/shared/recent-works';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useWorksSourceRefresh } from '@/hooks/useThreadArtifacts';
import type { ChatData } from './chat-models';
import { request } from './owner-api';
import { workKey } from './useReviewBindings';

/** The same recent-works reader feeds the new-conversation page and workbench home. */
export function useRecentWorks(data: ChatData, needed: boolean | number = false) {
  const projectId =
    data.threadId === 'default'
      ? data.newProjectId || null
      : data.threads.find((thread) => thread.id === data.threadId)?.projectPath;
  const [attempt, retry] = useState(0);
  const sourceChanged = useCallback(() => retry((n) => n + 1), []);
  useWorksSourceRefresh(undefined, Boolean(needed), sourceChanged);
  const [read, setRead] = useState<{
    projectId: string | null;
    load: string;
    artifacts: (GlobalArtifactsResponse['artifacts'][number] & { navigationId: string })[];
  }>({ projectId: null, load: 'loading', artifacts: [] });
  useEffect(() => {
    if (!needed || projectId === undefined) return;
    const abort = new AbortController();
    setRead((current) => (current.projectId === projectId ? current : { projectId, load: 'loading', artifacts: [] }));
    const path = `/api/artifacts?view=recent-works&limit=3${projectId === null ? '' : `&projectId=${encodeURIComponent(projectId)}`}`;
    void (async () => {
      let cursor: string | undefined;
      let lineage: GlobalArtifactsResponse['workLineage'] = 'resolved';
      const encountered = new Map<string, GlobalArtifactsResponse['artifacts'][number]>();
      const positions = new Set<string>();
      do {
        const page: GlobalArtifactsResponse = await request(
          path + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''),
          { signal: abort.signal },
        );
        if (abort.signal.aborted) return;
        if (page.workLineage === 'unavailable') lineage = 'unavailable';
        for (const work of page.artifacts) encountered.set(workKey(work), work);
        const artifacts = projectRecentWorks([...encountered.values()], lineage);
        const next = page.nextCursor;
        cursor = next && artifacts.length < 3 && !positions.has(next) ? next : undefined;
        if (cursor) positions.add(cursor);
        if (artifacts.length || !cursor) {
          setRead({
            projectId,
            load: artifacts.length ? '' : page.complete ? 'empty' : 'error',
            artifacts: artifacts.map((work) => ({ ...work, navigationId: workKey(work) })),
          });
        }
      } while (cursor);
    })().catch(() => {
      if (!abort.signal.aborted) {
        setRead((current) =>
          current.projectId === projectId && current.artifacts.length
            ? current
            : { projectId, load: 'error', artifacts: [] },
        );
      }
    });
    return () => abort.abort();
  }, [needed, projectId, attempt]);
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
