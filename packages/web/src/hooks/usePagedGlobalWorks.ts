import {
  artifactCatalogueTime,
  type GlobalArtifactsResponse,
  type GlobalWorksPageResponse,
  projectThreadWorks,
  type WorkTypeFilter,
} from '@cat-cafe/shared';
import { projectRecentWorks } from '@cat-cafe/shared/recent-works';
import { useCallback, useEffect, useRef, useState } from 'react';
import { mergeArtifactPages } from '@/lib/merge-artifact-pages';
import { apiFetch } from '@/utils/api-client';

type Snapshot = {
  artifacts: GlobalWorksPageResponse['artifacts'];
  workLineage: GlobalArtifactsResponse['workLineage'];
  complete: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: boolean;
  hasMore: boolean;
  stale: boolean;
  incompleteSources: boolean;
};
const empty = (): Snapshot => ({
  artifacts: [],
  workLineage: 'resolved',
  complete: false,
  loading: true,
  loadingMore: false,
  error: false,
  hasMore: false,
  stale: false,
  incompleteSources: false,
});
const EMPTY_SNAPSHOT = empty();
class WorksSnapshotInvalid extends Error {}
type ReadMode = 'restart' | 'append' | 'head';
const OPEN_PAGE_LIMIT = 5;
const CONTINUE_PAGE_LIMIT = 4;
type ReadHistory = { oldestTime: number; nextCursor?: string; refreshCursor?: string };
type InPlaceRefresh = {
  oldestTime: number;
  revision: number;
  scopeCursor?: string;
  nextCursor?: string;
  visited: Set<string>;
};

async function fetchPage(
  token: string | undefined,
  type: WorkTypeFilter,
  home: boolean,
  signal: AbortSignal,
  scopeCursor?: string,
): Promise<GlobalWorksPageResponse> {
  const position = token
    ? `&cursor=${encodeURIComponent(token)}`
    : scopeCursor
      ? `&refresh=${encodeURIComponent(scopeCursor)}`
      : '';
  const response = await apiFetch(
    `/api/artifacts?view=works&read=pages${home ? '&surface=home' : ''}${type === 'all' ? '' : `&type=${encodeURIComponent(type)}`}${position}`,
    { signal },
  );
  if ([400, 409, 401, 403].includes(response.status)) throw new WorksSnapshotInvalid();
  if (!response.ok) throw new Error(`Works page failed: ${response.status}`);
  const body: GlobalWorksPageResponse = await response.json();
  if (body.view !== 'works' || !Array.isArray(body.artifacts) || typeof body.complete !== 'boolean')
    throw new Error('Invalid Works page');
  for (const value of [body.nextCursor, body.refreshCursor]) {
    if (value !== undefined && (typeof value !== 'string' || !value)) throw new Error('Invalid Works cursor');
  }
  if (body.complete ? !!body.nextCursor : !body.nextCursor) throw new Error('Invalid Works continuation');
  return body;
}

/** Bounded, serial reads. On entry, skip empty pages until there is something to show. */
export function usePagedGlobalWorks(
  enabled: boolean | number,
  ownerKey?: string | null,
  paused = false,
  {
    type = 'all',
    home = false,
    shelf = 'work',
  }: { type?: WorkTypeFilter; home?: boolean; shelf?: 'work' | 'material' } = {},
) {
  const active = Boolean(enabled) && !paused;
  const sourceKey = JSON.stringify([ownerKey, type, home, shelf]);
  const visibleCount = useCallback(
    ({ artifacts, workLineage }: Snapshot) =>
      shelf === 'material'
        ? artifacts.filter((artifact) => artifact.shelf === 'material').length
        : home
          ? projectRecentWorks(artifacts, workLineage, Infinity).length
          : projectThreadWorks(artifacts, workLineage === 'resolved').length,
    [home, shelf],
  );
  const [snapshot, setSnapshot] = useState(empty);
  const current = useRef(snapshot);
  const history = useRef<ReadHistory>({ oldestTime: Infinity });
  const request = useRef<AbortController | null>(null);
  const pendingRefresh = useRef<InPlaceRefresh>();
  const modeInFlight = useRef<ReadMode>();
  const failedRead = useRef<ReadMode>();
  const source = useRef(sourceKey);
  const admitted = useRef(false);
  const initialized = useRef(false);
  const changes = useRef(0);
  const invalidate = useCallback(() => {
    request.current?.abort();
    request.current = null;
    history.current = { oldestTime: Infinity };
    pendingRefresh.current = undefined;
    initialized.current = true;
    failedRead.current = 'restart';
    current.current = { ...empty(), loading: false, error: true };
    setSnapshot(current.current);
  }, []);
  const read = useCallback(
    async function readPages(mode: ReadMode) {
      if (!admitted.current || (request.current && (mode !== 'restart' || modeInFlight.current === 'restart'))) return;
      if (mode === 'append' && !history.current.nextCursor) return;
      request.current?.abort();
      const ac = new AbortController();
      request.current = ac;
      modeInFlight.current = mode;
      if (mode === 'restart') pendingRefresh.current = undefined;
      // Late attachments keep their original message time. Re-read through the entire displayed range.
      if (mode === 'head') {
        pendingRefresh.current ??= {
          oldestTime: history.current.oldestTime,
          revision: changes.current,
          scopeCursor: history.current.refreshCursor,
          visited: new Set(),
        };
      }
      const refresh = mode === 'head' ? pendingRefresh.current : undefined;
      let next = mode === 'restart' ? empty() : current.current;
      const revision = refresh?.revision ?? changes.current;
      let token = mode === 'append' ? history.current.nextCursor : refresh?.nextCursor;
      const before = visibleCount(next);
      const opening = mode === 'restart' && visibleCount(current.current) === 0;
      current.current = { ...current.current, loading: opening, loadingMore: true, error: false };
      setSnapshot(current.current);
      const visited = refresh?.visited ?? new Set<string>();
      let oldestTime = mode === 'restart' ? Infinity : history.current.oldestTime;
      let finished = false;
      try {
        for (let pages = 1; !ac.signal.aborted; pages += 1) {
          const body = await fetchPage(token, type, home, ac.signal, refresh?.scopeCursor);
          if (ac.signal.aborted) return;
          if (body.nextCursor && (body.nextCursor === token || visited.has(body.nextCursor)))
            throw new Error('Works cursor did not advance');
          if (body.nextCursor) visited.add(body.nextCursor);
          const workLineage =
            next.workLineage === 'resolved' && body.workLineage === 'resolved' ? 'resolved' : 'unavailable';
          const incoming =
            refresh && !refresh.scopeCursor
              ? body.artifacts.filter((item) => artifactCatalogueTime(item) >= refresh.oldestTime)
              : body.artifacts;
          const artifacts = mergeArtifactPages(next.artifacts, incoming, workLineage);
          next = {
            artifacts,
            workLineage,
            complete: mode === 'head' ? next.complete : body.complete,
            hasMore: mode === 'head' ? next.hasMore : !!body.nextCursor,
            loading: false,
            loadingMore: true,
            error: false,
            stale: changes.current !== revision,
            incompleteSources: next.incompleteSources || body.incompleteSources === true,
          };
          const count = visibleCount(next);
          let needsAnotherPage = count === 0 && pages < OPEN_PAGE_LIMIT;
          if (mode === 'append') needsAnotherPage = pages < CONTINUE_PAGE_LIMIT && count - before < (home ? 12 : 24);
          if (refresh) {
            needsAnotherPage = !!refresh.scopeCursor || incoming.length === body.artifacts.length;
          }
          needsAnotherPage = !!body.nextCursor && needsAnotherPage;
          // In-place refresh and historical continuation advance independently.
          token = body.nextCursor;
          if (refresh) {
            refresh.nextCursor = token;
            if (!needsAnotherPage) pendingRefresh.current = undefined;
          } else {
            if (body.complete) oldestTime = 0;
            for (const item of body.artifacts) oldestTime = Math.min(oldestTime, artifactCatalogueTime(item));
            // Opening a fresh snapshot replaces the old one only after a successful bounded read.
            if (mode === 'restart' && needsAnotherPage) continue;
            history.current = { oldestTime, nextCursor: token, refreshCursor: body.refreshCursor };
          }
          initialized.current = true;
          failedRead.current = undefined;
          current.current = next;
          setSnapshot(next);
          if (!needsAnotherPage) {
            finished = true;
            break;
          }
        }
      } catch (error) {
        if (!ac.signal.aborted) {
          if (error instanceof WorksSnapshotInvalid) invalidate();
          else {
            failedRead.current = mode;
            initialized.current = true;
            current.current = { ...current.current, loading: false, error: true };
            setSnapshot(current.current);
          }
        }
      } finally {
        if (request.current === ac) {
          request.current = null;
          current.current = { ...current.current, loading: false, loadingMore: false };
          setSnapshot(current.current);
          if (finished && home && changes.current !== revision) {
            void readPages(current.current.artifacts.length ? 'head' : 'restart');
          }
        }
      }
    },
    [invalidate, type, home, visibleCount],
  );
  const restart = useCallback(() => {
    void read('restart');
  }, [read]);
  const loadMore = useCallback(() => {
    void read('append');
  }, [read]);
  const refetch = useCallback(() => {
    void read(failedRead.current ?? (history.current.nextCursor ? 'append' : 'restart'));
  }, [read]);
  const scheduleRefresh = useCallback(() => {
    changes.current += 1;
    if (home && initialized.current && !request.current) {
      void read(current.current.artifacts.length ? 'head' : 'restart');
    } else if (!home) {
      current.current = { ...current.current, stale: true };
      setSnapshot(current.current);
    }
  }, [home, read]);
  useEffect(() => {
    if (source.current !== sourceKey || !enabled) {
      source.current = sourceKey;
      current.current = empty();
      history.current = { oldestTime: Infinity };
      pendingRefresh.current = undefined;
      initialized.current = false;
      failedRead.current = undefined;
      setSnapshot(current.current);
    }
    admitted.current = active;
    if (active) {
      if (
        typeof enabled === 'number' ||
        !initialized.current ||
        (!current.current.error && visibleCount(current.current) === 0)
      ) {
        restart();
      } else if (pendingRefresh.current && !current.current.error) {
        void read('head');
      } else {
        setSnapshot(current.current);
      }
    }
    return () => {
      admitted.current = false;
      request.current?.abort();
      request.current = null;
      current.current = { ...current.current, loadingMore: false, stale: initialized.current };
    };
  }, [active, enabled, sourceKey, read, restart, visibleCount]);
  const visible = enabled && source.current === sourceKey ? snapshot : EMPTY_SNAPSHOT;
  return {
    ...visible,
    loading: active && visible.loading,
    loadingMore: active && visible.loadingMore,
    refetch,
    restart,
    loadMore,
    scheduleRefresh,
    invalidate,
  };
}
