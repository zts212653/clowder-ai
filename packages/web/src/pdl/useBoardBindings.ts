'use client';
import {
  type BacklogItem,
  DEVELOPMENT_SOP_DEFINITION,
  type FeatureDocDetail,
  type ThreadPhase,
  type WorkflowSop,
} from '@cat-cafe/shared';
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { extractFeatureId } from '@/lib/feature-id';
import { apiFetch } from '@/utils/api-client';
import type { ChatData } from './chat-models';
import { request, write } from './owner-api';

interface BoardUi {
  boardV: string;
  hbItem: string | null;
  hbView: string;
  depScope: string;
  node: string | null;
  zoom: number;
  pan: number[];
}
/** Claims ask for the coding phase unless the suggestion already names one; nothing in the console picks another. */
const DEFAULT_CLAIM_PHASE: ThreadPhase = 'coding';
interface FeatureRead {
  id: string;
  load: string;
  value?: FeatureDocDetail | null;
  error?: string;
}
function BoardFeatureBinding({
  id,
  generation,
  changed,
}: {
  id: string;
  generation: number;
  changed: (read: FeatureRead) => void;
}) {
  useEffect(() => {
    const abort = new AbortController();
    changed({ id, load: 'loading', error: '' });
    void apiFetch(`/api/backlog/feature-doc-detail?${new URLSearchParams({ featureId: id })}`, { signal: abort.signal })
      .then(async (response) => {
        if (response.status === 404) return null;
        const value = await response.json();
        if (!response.ok) throw new Error(value.error);
        return value as FeatureDocDetail;
      })
      .then(
        (value) => {
          if (!abort.signal.aborted) {
            changed({ id, load: '', value });
          }
        },
        (error: Error) => {
          if (!abort.signal.aborted) {
            changed({ id, load: 'error', error: error.message });
          }
        },
      );
    return () => abort.abort();
  }, [id, generation, changed]);
  return null;
}
export function useBoardBindings(
  data: ChatData,
  ui: BoardUi,
  needed: boolean | number = false,
  neededDocs: readonly string[] = [],
) {
  const [items, setItems] = useState<BacklogItem[]>([]);
  const featureIds = useMemo(
    () => items.map((item) => ({ id: item.id, featureId: extractFeatureId(item.tags) })),
    [items],
  );
  const [read, setRead] = useState({ load: 'loading' });
  const [docs, setDocs] = useState<Record<string, FeatureRead>>({});
  const docChanged = useCallback(
    (value: FeatureRead) => setDocs((current) => ({ ...current, [value.id]: { ...current[value.id], ...value } })),
    [],
  );
  const [generation, refresh] = useState(0);
  const dialogRead = useRef(0);
  const dialog = useRef<{ kind: string; args: Record<string, string>; scopes?: Record<string, string> } | null>(null);
  const [, changed] = useState(0);
  const [selection, select] = useState<string | null>(null);
  const [sop, setSop] = useState<{ id: string; load: string; value: WorkflowSop | null }>({
    id: '',
    load: 'loading',
    value: null,
  });
  const snapshot = useRef({
    items,
    featureIds,
    sopDefinition: DEVELOPMENT_SOP_DEFINITION,
    read,
    docs,
    threads: data.threads,
    sop,
    dialog: dialog.current,
  });
  snapshot.current = useMemo(
    () => ({
      items,
      featureIds,
      sopDefinition: DEVELOPMENT_SOP_DEFINITION,
      read,
      docs,
      threads: data.threads,
      sop,
      dialog: dialog.current,
    }),
    [items, featureIds, read, docs, data.threads, sop, dialog.current],
  );
  useEffect(() => {
    if (!needed) return;
    const abort = new AbortController();
    void (async () => {
      try {
        const { items } = await request<{ items: BacklogItem[] }>('/api/backlog/items', { signal: abort.signal });
        if (!abort.signal.aborted) {
          setItems(items);
          setRead({ load: '' });
        }
      } catch {
        if (!abort.signal.aborted) setRead((s) => ({ ...s, load: 'error' }));
      }
    })();
    return () => abort.abort();
  }, [needed, generation]);
  useEffect(() => {
    if (!needed || !selection) return;
    const abort = new AbortController();
    setSop((current) => (current.id === selection ? current : { id: selection, load: 'loading', value: null }));
    void apiFetch(`/api/backlog/${encodeURIComponent(selection)}/workflow-sop`, { signal: abort.signal })
      .then(async (response) => {
        if (!response.ok && response.status !== 404) throw new Error('SOP 读取失败');
        const value: WorkflowSop | null = response.status === 404 ? null : await response.json();
        if (!abort.signal.aborted) setSop({ id: selection, load: '', value });
      })
      .catch(() => {
        if (!abort.signal.aborted) setSop({ id: selection, load: 'error', value: null });
      });
    return () => abort.abort();
  }, [needed, selection, generation]);
  const action = async (name: string, args: Record<string, string>) => {
    if (name === 'boardSelect') {
      select(ui.hbItem);
      return true;
    }
    if (name === 'boardDialog') {
      if (args.kind !== 'hbSelfClaim') return false;
      const ticket = ++dialogRead.current;
      const { scopes } = await request<{ scopes: Record<string, string> }>('/api/backlog/self-claim-policy');
      if (ticket !== dialogRead.current) return false;
      dialog.current = { kind: args.kind, args: { ...args }, scopes };
      snapshot.current = { ...snapshot.current, dialog: dialog.current };
      changed((n) => n + 1);
      return true;
    }

    if (name === 'hbSelfClaim' || name === 'hbReclaim') {
      const body = name === 'hbSelfClaim' ? JSON.parse(args.body) : {};
      await write(
        `/api/backlog/items/${encodeURIComponent(args.id)}/${name === 'hbSelfClaim' ? 'self-claim' : 'lease/reclaim'}`,
        body,
      );
      refresh((n) => n + 1);
      return true;
    }
    if (name === 'boardCreate') {
      await write('/api/backlog/items', {
        title: args.title,
        summary: args.summary,
        priority: args.priority.toLowerCase(),
        tags: args.tags.split(/[,，\s]+/).filter(Boolean),
      });
    } else if (['hbSuggest', 'hbApprove', 'hbReject', 'hbLease'].includes(name)) {
      const item = items.find((x) => x.id === args.k);
      if (!item) throw new Error('看板项已变化，请重新读取');
      const path = `/api/backlog/items/${encodeURIComponent(item.id)}`;
      if (name === 'hbSuggest')
        await write(path + '/suggest-claim', {
          catId: args.catId,
          why: args.why,
          plan: args.plan,
          requestedPhase: DEFAULT_CLAIM_PHASE,
        });
      if (name === 'hbApprove')
        await write(path + '/decide-claim', {
          decision: 'approve',
          threadPhase: item.suggestion?.requestedPhase ?? DEFAULT_CLAIM_PHASE,
        });
      if (name === 'hbReject') await write(path + '/decide-claim', { decision: 'reject', note: args.note });
      if (name === 'hbLease') {
        const op = { get: 'acquire', beat: 'heartbeat', release: 'release' }[args.v];
        if (!op) throw new Error('未知的认领操作');
        const catId = item.lease?.state === 'active' ? item.lease.ownerCatId : item.suggestion?.catId;
        if (op !== 'release' && !catId) throw new Error('认领成员尚未确定');
        await write(path + '/lease/' + op, catId ? { catId } : {});
      }
    } else if (name === 'wsImportBacklog') await write('/api/backlog/import-active-features', {});
    else if (name !== 'refresh' || args.k !== 'board') return false;
    refresh((n) => n + 1);
    return true;
  };
  return {
    action,
    ownerView: neededDocs.map((id) =>
      createElement(BoardFeatureBinding, { key: id, id, generation: Number(needed), changed: docChanged }),
    ),
    replaySources: items,
    get data() {
      return snapshot.current;
    },
  };
}
