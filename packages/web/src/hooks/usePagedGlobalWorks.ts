import { type GlobalArtifactsResponse, type GlobalWorksPageResponse, projectThreadWorks } from '@cat-cafe/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { mergeArtifactPages } from '@/lib/merge-artifact-pages';
import { apiFetch } from '@/utils/api-client';

export type WorksFindState = {
  /** Normalized term this find is scanning for. */
  term: string;
  /** Pages committed since this find started (shared with ordinary paging progress). */
  pages: number;
  /** A page carrying the term was merged; the batch stopped. */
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
const pageHits = (artifacts: GlobalWorksPageResponse['artifacts'], term: string) =>
  artifacts.some((work) => (work.name || '').toLocaleLowerCase().includes(term));

type Snapshot = {
  artifacts: GlobalWorksPageResponse['artifacts'];
  workLineage: GlobalArtifactsResponse['workLineage'];
  complete: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: boolean;
  hasMore: boolean;
  stale: boolean;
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
  find: null,
});
const EMPTY_SNAPSHOT = empty();
class WorksSnapshotInvalid extends Error {}

async function fetchPage(token: string | undefined, signal: AbortSignal): Promise<GlobalWorksPageResponse> {
  const response = await apiFetch(
    `/api/artifacts?view=works&read=pages${token ? `&cursor=${encodeURIComponent(token)}` : ''}`,
    { signal },
  );
  if ([400, 409, 401, 403].includes(response.status)) throw new WorksSnapshotInvalid();
  if (!response.ok) throw new Error(`Works page failed: ${response.status}`);
  const body: GlobalWorksPageResponse = await response.json();
  if (body.view !== 'works' || !Array.isArray(body.artifacts) || typeof body.complete !== 'boolean')
    throw new Error('Invalid Works page');
  if (body.nextCursor !== undefined && (typeof body.nextCursor !== 'string' || !body.nextCursor))
    throw new Error('Invalid Works cursor');
  if (body.complete ? !!body.nextCursor : !body.nextCursor) throw new Error('Invalid Works continuation');
  return body;
}

/** One initial page; only an explicit continuation admits another bounded, serial batch. */
export function usePagedGlobalWorks(enabled: boolean | number, ownerKey?: string | null, paused = false) {
  const active = Boolean(enabled) && !paused;
  const [snapshot, setSnapshot] = useState(empty);
  const current = useRef(snapshot);
  const cursor = useRef<string>();
  const request = useRef<{ controller: AbortController; forFind: boolean } | null>(null);
  const refreshing = useRef(false);
  const failedRefresh = useRef(false);
  const owner = useRef(ownerKey);
  const admitted = useRef(false);
  const initialized = useRef(false);
  const changes = useRef(0);
  const findRef = useRef<FindControl | null>(null);
  const invalidate = useCallback(() => {
    request.current?.controller.abort();
    request.current = null;
    cursor.current = undefined;
    initialized.current = true;
    failedRefresh.current = false;
    findRef.current = null;
    current.current = { ...empty(), loading: false, error: true };
    setSnapshot(current.current);
  }, []);
  const read = useCallback(
    async (restart: boolean, forFind = false) => {
      if (!admitted.current || (request.current && (!restart || refreshing.current))) return;
      if (!restart && !cursor.current) return;
      request.current?.controller.abort();
      const ac = new AbortController();
      const ownedRequest = { controller: ac, forFind };
      request.current = ownedRequest;
      refreshing.current = restart;
      const revision = changes.current;
      let next = restart ? empty() : current.current;
      let token = restart ? undefined : cursor.current;
      const before = projectThreadWorks(next.artifacts, next.workLineage === 'resolved').length;
      current.current = { ...current.current, loading: !initialized.current, loadingMore: true, error: false };
      setSnapshot(current.current);
      const visited = new Set<string>();
      try {
        for (let pages = 0; pages < (restart ? 1 : 4); pages += 1) {
          const body = await fetchPage(token, ac.signal);
          if (ac.signal.aborted) return;
          if (body.nextCursor && (body.nextCursor === token || visited.has(body.nextCursor)))
            throw new Error('Works cursor did not advance');
          if (body.nextCursor) visited.add(body.nextCursor);
          const workLineage =
            next.workLineage === 'resolved' && body.workLineage === 'resolved' ? 'resolved' : 'unavailable';
          next = {
            artifacts: mergeArtifactPages(next.artifacts, body.artifacts, workLineage),
            workLineage,
            complete: body.complete,
            hasMore: !!body.nextCursor,
            loading: false,
            loadingMore: true,
            error: false,
            stale: changes.current !== revision,
            find: next.find,
          };
          // Commit a whole successful page and its matching continuation together, including on refresh.
          cursor.current = token = body.nextCursor;
          initialized.current = true;
          failedRefresh.current = false;
          /* A committed restart replaces the snapshot a settled scan ran against:
             its hit/exhausted/paused find is dropped, not replayed. A deferred find
             submitted mid-refresh keeps running and resumes on the new snapshot. */
          if (restart && !findRef.current?.running) findRef.current = null;
          /* Any committed page is a page the active term was checked against; batch ends on hit or end. */
          const find = findRef.current;
          if (find?.term && !find.done) {
            find.pages += 1;
            if (pageHits(body.artifacts, find.term)) find.hit = true;
            if (!token) find.done = true;
            /* A hit or the catalogue end is terminal: no batch remains in flight. */
            if (find.hit || find.done) find.running = false;
            next = { ...next, find: findProject(find) };
          }
          current.current = next;
          setSnapshot(next);
          if (
            !token ||
            (forFind && find?.hit) ||
            projectThreadWorks(next.artifacts, workLineage === 'resolved').length - before >= 24
          )
            break;
        }
      } catch (error) {
        if (!ac.signal.aborted) {
          if (error instanceof WorksSnapshotInvalid) invalidate();
          else {
            failedRefresh.current = restart;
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
          /* A find submitted mid-read resumes here, in its own bounded batch —
             unless the holder's pages already settled it (hit or catalogue end). */
          if (find?.deferred) {
            find.deferred = false;
            if (!find.hit && !find.done && !current.current.error && (cursor.current || !current.current.complete)) {
              /* Continue at the holder's cursor when present; restart only when nothing was committed. */
              void read(cursor.current ? false : true, true);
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
    [invalidate],
  );
  const restart = useCallback(() => {
    void read(true);
  }, [read]);
  const loadMore = useCallback(() => {
    void read(false);
  }, [read]);
  const refetch = useCallback(() => {
    void read(failedRefresh.current || !cursor.current);
  }, [read]);
  const findContinue = useCallback(() => {
    const find = findRef.current;
    if (!find?.term || find.running || find.hit || find.done) return;
    if (cursor.current) {
      find.running = true;
      if (request.current) {
        /* Another read holds the slot; its finally resumes the find. */
        find.deferred = true;
      } else void read(false, true);
      current.current = { ...current.current, find: findProject(find) };
      setSnapshot(current.current);
      return;
    }
    if (!current.current.complete) {
      /* No continuation to resume from; scan again from the first page. */
      find.pages = 0;
      find.running = true;
      if (request.current) find.deferred = true;
      else void read(true, true);
      current.current = { ...current.current, find: findProject(find) };
      setSnapshot(current.current);
      return;
    }
    /* The catalogue already ended: nothing left to continue into. */
    find.done = true;
    current.current = { ...current.current, find: findProject(find) };
    setSnapshot(current.current);
  }, [read]);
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
      if (find && find.term !== normalized) findRef.current = null; /* term switch discards the old scan */
      const active = findRef.current;
      if (active?.running || active?.hit || active?.done) return; /* same term keeps its result */
      if (active) {
        findContinue();
        return;
      }
      findRef.current = { ...findOff(), term: normalized, running: true };
      current.current = { ...current.current, find: findProject(findRef.current) };
      setSnapshot(current.current);
      if (pageHits(current.current.artifacts, normalized)) {
        findRef.current.hit = true;
        findRef.current.running = false;
        current.current = { ...current.current, find: findProject(findRef.current) };
        setSnapshot(current.current);
        return;
      }
      if (!admitted.current) {
        /* Global works is paused; keep the term so the UI can resume explicitly. */
        findRef.current.running = false;
        current.current = { ...current.current, find: findProject(findRef.current) };
        setSnapshot(current.current);
        return;
      }
      if (!cursor.current) {
        if (current.current.complete && initialized.current) {
          findRef.current.done = true;
          findRef.current.running = false;
          current.current = { ...current.current, find: findProject(findRef.current) };
          setSnapshot(current.current);
          return;
        }
        if (request.current) findRef.current.deferred = true;
        else void read(true, true);
        return;
      }
      if (request.current) findRef.current.deferred = true;
      else void read(false, true);
    },
    [read, findContinue],
  );
  const scheduleRefresh = useCallback(() => {
    changes.current += 1;
    current.current = { ...current.current, stale: true };
    setSnapshot(current.current);
  }, []);
  useEffect(() => {
    if (owner.current !== ownerKey || !enabled) {
      owner.current = ownerKey;
      current.current = empty();
      cursor.current = undefined;
      initialized.current = false;
      failedRefresh.current = false;
      findRef.current = null;
      setSnapshot(current.current);
    }
    admitted.current = active;
    if (active) {
      if (!initialized.current || typeof enabled === 'number') restart();
      else setSnapshot(current.current);
    }
    return () => {
      admitted.current = false;
      request.current?.controller.abort();
      request.current = null;
      /* The aborted request never reaches its finally: settle a running find
         to a paused partial so the normal continue entry can resume it. */
      const pausedFind = findRef.current;
      if (pausedFind?.term && !pausedFind.done && !pausedFind.hit && pausedFind.running) {
        pausedFind.running = false;
        pausedFind.deferred = false;
        current.current = { ...current.current, find: findProject(pausedFind) };
        setSnapshot(current.current);
      }
      current.current = { ...current.current, loadingMore: false, stale: initialized.current };
    };
  }, [active, enabled, ownerKey, restart]);
  const visible = enabled && owner.current === ownerKey ? snapshot : EMPTY_SNAPSHOT;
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
