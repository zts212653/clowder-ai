import type { GlobalArtifactsResponse } from '@cat-cafe/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWorksSourceRefresh } from '@/hooks/useThreadArtifacts';
import type { ChatData } from './chat-models';
import { request } from './owner-api';
import { workKey } from './useReviewBindings';
import { workTopicWorksPageRequest } from './work-topic-models';

export interface RecentWorksOptions {
  /** WorkTopic (v1): read the topic's dual-track works instead of a project's. */
  readonly workTopicId?: string | null;
}

interface WorksPageResponse {
  readonly artifacts: GlobalArtifactsResponse['artifacts'];
  readonly nextCursor?: string;
  readonly workTopicScope?: string;
}

type ReadState = {
  /** Kept as projectId for the existing default-UI model contract. */
  projectId: string | null;
  load: string;
  artifacts: (GlobalArtifactsResponse['artifacts'][number] & { navigationId: string })[];
  cursor?: string;
  complete: boolean;
};

const EMPTY_READ: ReadState = { projectId: null, load: 'loading', artifacts: [], complete: true };

/** The same recent-works reader feeds the new-conversation page and workbench home. */
export function useRecentWorks(
  data: ChatData | null,
  needed: boolean | number = false,
  options: RecentWorksOptions = {},
) {
  const topicId = options.workTopicId ?? null;
  // One scope key covers both modes so a topic switch never shows the previous
  // project's cards while the new read is in flight.
  const scopeKey = topicId
    ? `topic:${topicId}`
    : data === null
      ? null
      : data.threadId === 'default'
        ? data.newProjectId || null
        : data.threads.find((thread) => thread.id === data.threadId)?.projectPath;
  const readRef = useRef<() => void>(() => {});
  const sourceChanged = useCallback(() => readRef.current(), []);
  useWorksSourceRefresh(undefined, Boolean(needed), sourceChanged);
  const [read, setRead] = useState<ReadState>(EMPTY_READ);

  const runRead = useCallback((): (() => void) => {
    if (!needed || scopeKey === undefined) return () => {};
    const abort = new AbortController();
    const scope = topicId ?? scopeKey;
    setRead((current) =>
      current.projectId === scopeKey
        ? current
        : { projectId: scopeKey, load: 'loading', artifacts: [], complete: true },
    );
    const url = topicId
      ? workTopicWorksPageRequest(topicId)
      : `/api/artifacts?view=recent-works&limit=3${scope === null ? '' : `&projectId=${encodeURIComponent(scope)}`}`;
    void request<GlobalArtifactsResponse & WorksPageResponse>(url, { signal: abort.signal }).then(
      (result) => {
        if (abort.signal.aborted) return;
        setRead({
          projectId: scopeKey,
          // A bounded read that stopped early still shows what it found; only an empty one cannot claim "none".
          load: result.artifacts.length || result.nextCursor ? '' : result.complete === true ? 'empty' : 'error',
          artifacts: result.artifacts.map((work) => ({ ...work, navigationId: workKey(work) })),
          ...(result.nextCursor ? { cursor: result.nextCursor } : {}),
          complete: result.complete === true,
        });
      },
      () => {
        if (!abort.signal.aborted) setRead({ projectId: scopeKey, load: 'error', artifacts: [], complete: true });
      },
    );
    return () => abort.abort();
  }, [needed, scopeKey, topicId]);

  readRef.current = () => {
    runRead();
  };
  useEffect(() => runRead(), [runRead]);

  const owners = useMemo(
    () => (read.projectId === scopeKey && read.load === '' ? read.artifacts : []),
    [read, scopeKey],
  );
  return {
    data: read,
    owners,
    action: async (name: string) => {
      if (name === 'cafeRwRetry') {
        runRead();
        return true;
      }
      if (name === 'cafeRwMore') {
        if (!topicId || !read.cursor) return false;
        const next = await request<WorksPageResponse>(workTopicWorksPageRequest(topicId, read.cursor));
        setRead((current) => ({
          ...current,
          artifacts: [
            ...current.artifacts,
            ...next.artifacts.map((work) => ({ ...work, navigationId: workKey(work) })),
          ],
          ...(next.nextCursor ? { cursor: next.nextCursor } : { cursor: undefined }),
          complete: next.nextCursor === undefined,
        }));
        return true;
      }
      return false;
    },
  };
}
