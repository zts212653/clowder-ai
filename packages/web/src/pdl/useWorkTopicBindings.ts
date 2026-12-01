'use client';
import type { WorkTopicDetailResponse, WorkTopicsResponse } from '@cat-cafe/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { request } from './owner-api';
import { runWorkTopicAction } from './work-topic-actions';
import {
  buildWorkTopicDetailModel,
  buildWorkTopicListModel,
  readWorkTopicRoute,
  type WorkTopicActionResult,
  type WorkTopicDetailModel,
  type WorkTopicRow,
  workTopicDetailRequest,
  workTopicListRequest,
} from './work-topic-models';

export interface WorkTopicListState {
  readonly load: 'idle' | 'loading' | 'ready' | 'error';
  readonly topics: WorkTopicRow[];
  readonly error: string;
}

export interface WorkTopicDetailState {
  readonly topicId: string | null;
  readonly load: 'idle' | 'loading' | 'ready' | 'error';
  readonly detail: WorkTopicDetailModel | null;
  readonly error: string;
}

export interface WorkTopicBindingsOptions {
  /** Deep-link topic (canonical `#topic/<id>` or `/topics/<id>`). */
  readonly activeTopicId?: string | null;
}

/**
 * PDL public binding layer for WorkTopic (spec §9.2).
 *
 * The default UI and every appearance theme consume this ONE contract: it reads
 * the owner-scoped topics plus the active topic's detail, and exposes the unified
 * `wt*` actions. It never caches business truth; reads are re-fetched after each
 * mutation and on the app's existing invalidation events.
 */
export function useWorkTopicBindings(needed: boolean | number = false, options: WorkTopicBindingsOptions = {}) {
  const [list, setList] = useState<WorkTopicListState>({ load: 'idle', topics: [], error: '' });
  const [detail, setDetail] = useState<WorkTopicDetailState>({
    topicId: null,
    load: 'idle',
    detail: null,
    error: '',
  });
  const sequence = useRef(0);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [routeTopicId, setRouteTopicId] = useState<string | null>(options.activeTopicId ?? null);
  const activeTopicId = options.activeTopicId ?? routeTopicId;

  const loadList = useCallback(async () => {
    const ticket = ++sequence.current;
    setList((current) => ({ ...current, load: current.topics.length ? current.load : 'loading' }));
    try {
      const response = await request<WorkTopicsResponse>(workTopicListRequest(), undefined, {
        afterCurrentGet: true,
      });
      if (ticket !== sequence.current) return;
      setList({ load: 'ready', topics: buildWorkTopicListModel(response.topics), error: '' });
    } catch (error) {
      if (ticket !== sequence.current) return;
      setList({ load: 'error', topics: [], error: error instanceof Error ? error.message : String(error) });
    }
  }, []);

  const loadDetail = useCallback(async (topicId: string | null) => {
    if (!topicId) {
      setDetail({ topicId: null, load: 'ready', detail: null, error: '' });
      return;
    }
    const ticket = sequence.current;
    setDetail((current) =>
      current.topicId === topicId ? current : { topicId, load: 'loading', detail: null, error: '' },
    );
    try {
      const response = await request<WorkTopicDetailResponse>(workTopicDetailRequest(topicId), undefined, {
        afterCurrentGet: true,
      });
      if (ticket !== sequence.current) return;
      setDetail({ topicId, load: 'ready', detail: buildWorkTopicDetailModel(response), error: '' });
    } catch (error) {
      if (ticket !== sequence.current) return;
      setDetail({
        topicId,
        load: 'error',
        detail: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, []);

  const refresh = useCallback(async () => {
    await Promise.all([loadList(), loadDetail(activeTopicId)]);
  }, [loadList, loadDetail, activeTopicId]);

  useEffect(() => {
    const onRoute = () => {
      if (optionsRef.current.activeTopicId !== undefined) return;
      setRouteTopicId(readWorkTopicRoute(window.location.hash, window.location.pathname));
    };
    // Resolve the deep link after hydration: SSR has no `window`.
    onRoute();
    window.addEventListener('hashchange', onRoute);
    window.addEventListener('popstate', onRoute);
    return () => {
      window.removeEventListener('hashchange', onRoute);
      window.removeEventListener('popstate', onRoute);
    };
  }, []);

  useEffect(() => {
    if (!needed) return;
    void refresh().catch(() => {});
    const events = ['focus', 'online', 'cat-cafe:socket-reconnected'];
    const reload = () => {
      void loadList().catch(() => {});
    };
    for (const event of events) window.addEventListener(event, reload);
    return () => {
      ++sequence.current;
      for (const event of events) window.removeEventListener(event, reload);
    };
  }, [needed, refresh, loadList]);

  useEffect(() => {
    if (!needed || activeTopicId === null) return;
    void loadDetail(activeTopicId).catch(() => {});
  }, [needed, activeTopicId, loadDetail]);

  const action = (name: string, args: Record<string, unknown> = {}): Promise<WorkTopicActionResult> =>
    runWorkTopicAction(name, args, { activeTopicId, loadList, loadDetail, refresh });

  return {
    data: { list, detail, activeTopicId },
    owners: list.topics,
    action,
  };
}

/**
 * Resolve the linked topic (`#topic/<id>` or `/topics/<id>`) after hydration.
 * SSR and the first render return null, so no component touches `window` early.
 */
export function useLinkedWorkTopicId(): string | null {
  const [topicId, setTopicId] = useState<string | null>(null);
  useEffect(() => {
    const read = () => setTopicId(readWorkTopicRoute(window.location.hash, window.location.pathname));
    read();
    window.addEventListener('hashchange', read);
    window.addEventListener('popstate', read);
    return () => {
      window.removeEventListener('hashchange', read);
      window.removeEventListener('popstate', read);
    };
  }, []);
  return topicId;
}
