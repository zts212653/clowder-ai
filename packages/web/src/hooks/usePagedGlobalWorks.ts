import {
  artifactCatalogueTime,
  type GlobalArtifactsResponse,
  type GlobalWorksPageResponse,
  isMaterialShelfArtifact,
  isWorksPanelArtifact,
  projectThreadWorks,
  type WorkTypeFilter,
} from '@cat-cafe/shared';
import { projectRecentWorks } from '@cat-cafe/shared/recent-works';
import { useCallback, useEffect, useRef, useState } from 'react';
import { mergeArtifactPages } from '@/lib/merge-artifact-pages';
import { apiFetch } from '@/utils/api-client';

export type WorksFindState = {
  /** Normalized term this find is scanning for. */
  term: string;
  /** Pages read since this find started (shared with ordinary paging progress). */
  pages: number;
  /** A page carrying the term on the shown shelf was merged; the batch stopped. */
  hit: boolean;
  /** The catalogue was read to its end for this term. */
  done: boolean;
  /** A find batch is fetching, or waiting for an in-flight read to finish. */
  running: boolean;
};
type FindControl = WorksFindState & {
  /** Submitted while another read holds the request slot; read() picks it up when it frees. */
  deferred: boolean;
};
const findOff = (): FindControl => ({ term: '', pages: 0, hit: false, done: false, running: false, deferred: false });
const findProject = (find: FindControl | null): WorksFindState | null =>
  find && find.term
    ? { term: find.term, pages: find.pages, hit: find.hit, done: find.done, running: find.running }
    : null;
/** A match counts only on the shelf the reader is looking at: materials never end a search among works. */
const pageHits = (artifacts: GlobalWorksPageResponse['artifacts'], term: string, shelf: 'work' | 'material') =>
  artifacts.some(
    (work) =>
      (shelf === 'work' ? isWorksPanelArtifact(work) : isMaterialShelfArtifact(work)) &&
      (work.name || '').toLocaleLowerCase().includes(term),
  );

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
  find: WorksFindState | null;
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
  find: null,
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
        ? artifacts.filter((item) => isMaterialShelfArtifact(item)).length
        : home
          ? projectRecentWorks(artifacts, workLineage, Infinity).length
          : projectThreadWorks(artifacts, workLineage === 'resolved').length,
    [home, shelf],
  );
  const [snapshot, setSnapshot] = useState(empty);
  const current = useRef(snapshot);
  const history = useRef<ReadHistory>({ oldestTime: Infinity });
  const request = useRef<{ controller: AbortController; forFind: boolean } | null>(null);
  const pendingRefresh = useRef<InPlaceRefresh>();
  const modeInFlight = useRef<ReadMode>();
  const failedRead = useRef<ReadMode>();
  const source = useRef(sourceKey);
  const admitted = useRef(false);
  const initialized = useRef(false);
  const changes = useRef(0);
  const findRef = useRef<FindControl | null>(null);
  const invalidate = useCallback(() => {
    request.current?.controller.abort();
    request.current = null;
    history.current = { oldestTime: Infinity };
    pendingRefresh.current = undefined;
    initialized.current = true;
    failedRead.current = 'restart';
    findRef.current = null;
    current.current = { ...empty(), loading: false, error: true };
    setSnapshot(current.current);
  }, []);
  const read = useCallback(
    async function readPages(mode: ReadMode, forFind = false) {
      if (!admitted.current || (request.current && (mode !== 'restart' || modeInFlight.current === 'restart'))) return;
      if (mode === 'append' && !history.current.nextCursor) return;
      request.current?.controller.abort();
      const ac = new AbortController();
      const ownedRequest = { controller: ac, forFind };
      request.current = ownedRequest;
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
            find: next.find,
          };
          // An in-place refresh re-reads pages already shown; only history reads advance a find.
          let find: FindControl | null = null;
          if (mode !== 'head') {
            // A fresh snapshot replaces what a settled scan ran against: its hit, miss or pause is dropped, not replayed.
            // A find submitted mid-restart keeps running and resumes on the new snapshot.
            if (mode === 'restart' && !findRef.current?.running) findRef.current = null;
            find = findRef.current;
            if (find?.term && !find.done) {
              find.pages += 1;
              if (pageHits(body.artifacts, find.term, shelf)) find.hit = true;
              if (!body.nextCursor) find.done = true;
              // A hit or the catalogue end is terminal: no batch remains in flight.
              if (find.hit || find.done) find.running = false;
              next = { ...next, find: findProject(find) };
            }
          }
          const count = visibleCount(next);
          let needsAnotherPage = count === 0 && pages < OPEN_PAGE_LIMIT;
          if (mode === 'append') needsAnotherPage = pages < CONTINUE_PAGE_LIMIT && count - before < (home ? 12 : 24);
          if (refresh) {
            needsAnotherPage = !!refresh.scopeCursor || incoming.length === body.artifacts.length;
          }
          needsAnotherPage = !!body.nextCursor && needsAnotherPage && !(forFind && find?.hit);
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
        if (request.current === ownedRequest) {
          request.current = null;
          const find = findRef.current;
          if (find?.term && !find.done && !find.hit && !find.deferred) find.running = false;
          current.current = { ...current.current, loading: false, loadingMore: false, find: findProject(find) };
          setSnapshot(current.current);
          if (finished && home && changes.current !== revision) {
            void readPages(current.current.artifacts.length ? 'head' : 'restart');
          }
          // A find submitted mid-read resumes here, in its own bounded batch,
          // unless the holder's pages already settled it (hit or catalogue end).
          if (find?.deferred) {
            find.deferred = false;
            const resumeCursor = history.current.nextCursor;
            if (!find.hit && !find.done && !current.current.error && (resumeCursor || !current.current.complete)) {
              // Continue at the holder's cursor when present; restart only when nothing was committed.
              void readPages(resumeCursor ? 'append' : 'restart', true);
            } else {
              find.done = find.done || (!find.hit && current.current.complete);
              find.running = false;
              current.current = { ...current.current, find: findProject(find) };
              setSnapshot(current.current);
            }
          }
        }
      }
    },
    [invalidate, type, home, shelf, visibleCount],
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
  // A restart in flight is about to replace the snapshot a find would be judged against.
  const restarting = useCallback(() => !!request.current && modeInFlight.current === 'restart', []);
  const findContinue = useCallback(() => {
    const find = findRef.current;
    if (!find?.term || find.running || find.hit || find.done) return;
    if (history.current.nextCursor) {
      find.running = true;
      // Another read holds the slot; its finally resumes the find.
      if (request.current) find.deferred = true;
      else void read('append', true);
      current.current = { ...current.current, find: findProject(find) };
      setSnapshot(current.current);
      return;
    }
    if (!current.current.complete) {
      // No continuation to resume from; scan again from the first page.
      find.pages = 0;
      find.running = true;
      if (request.current) find.deferred = true;
      else void read('restart', true);
      current.current = { ...current.current, find: findProject(find) };
      setSnapshot(current.current);
      return;
    }
    // The catalogue already ended: nothing left to continue into, unless a restart in flight is about to replace it.
    if (restarting()) {
      find.running = true;
      find.deferred = true;
    } else find.done = true;
    current.current = { ...current.current, find: findProject(find) };
    setSnapshot(current.current);
  }, [read, restarting]);
  const findWorks = useCallback(
    (term: string) => {
      const normalized = term.trim().toLocaleLowerCase();
      if (!normalized) {
        findRef.current = null;
        const activeRequest = request.current;
        if (activeRequest?.forFind) {
          request.current = null;
          activeRequest.controller.abort();
          current.current = { ...current.current, loading: false, loadingMore: false };
        }
        if (current.current.find || activeRequest?.forFind) {
          current.current = { ...current.current, find: null };
          setSnapshot(current.current);
        }
        return;
      }
      const find = findRef.current;
      if (find && find.term !== normalized) findRef.current = null; // a new term discards the old scan
      const active = findRef.current;
      // A settled result belongs to the snapshot it was read from. While a restart is about to replace that snapshot,
      // submitting the term again is a new query against the refreshed one, not a request to keep the old result.
      const outdated = (active?.hit || active?.done) && restarting();
      if (!outdated) {
        if (active?.running || active?.hit || active?.done) return; // the same term keeps its result
        if (active) {
          findContinue();
          return;
        }
      }
      const started: FindControl = { ...findOff(), term: normalized, running: true };
      findRef.current = started;
      current.current = { ...current.current, find: findProject(started) };
      setSnapshot(current.current);
      const settle = (patch: Partial<FindControl>) => {
        Object.assign(started, patch);
        current.current = { ...current.current, find: findProject(started) };
        setSnapshot(current.current);
      };
      // Wait for the restart, then judge the term against what it read: the old cards and the old end of the
      // catalogue are about to be replaced.
      if (restarting()) {
        started.deferred = true;
        return;
      }
      if (pageHits(current.current.artifacts, normalized, shelf)) return settle({ hit: true, running: false });
      // Global works is paused; keep the term so the reader can resume explicitly.
      if (!admitted.current) return settle({ running: false });
      if (!history.current.nextCursor) {
        if (current.current.complete && initialized.current) return settle({ done: true, running: false });
        if (request.current) started.deferred = true;
        else void read('restart', true);
        return;
      }
      if (request.current) started.deferred = true;
      else void read('append', true);
    },
    [read, findContinue, restarting, shelf],
  );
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
      findRef.current = null;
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
      request.current?.controller.abort();
      request.current = null;
      // The aborted request never reaches its finally: settle a running find to a paused partial
      // so the normal continue entry can resume it.
      const pausedFind = findRef.current;
      if (pausedFind?.term && !pausedFind.done && !pausedFind.hit && pausedFind.running) {
        pausedFind.running = false;
        pausedFind.deferred = false;
        current.current = { ...current.current, find: findProject(pausedFind) };
        setSnapshot(current.current);
      }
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
    findWorks,
    findContinue,
    scheduleRefresh,
    invalidate,
  };
}
