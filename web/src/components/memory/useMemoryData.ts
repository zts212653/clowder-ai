import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { api, type MemoryCreateRequest, type MemoryDreamRun, type MemoryItem, type MemoryScope, type MemoryStatus } from "../../lib/api";
import { errorText } from "../../lib/memoryViewUtils";

export interface UseMemoryDataArgs {
  debouncedQuery: string;
  scopeFilter: MemoryScope | "";
  view: "items" | "dreams";
}

function useMemoryMutations({
  debouncedQuery,
  scopeFilter,
  view,
  loadStatus,
  loadItems,
  loadDreams,
  setItems,
  invalidateDreams,
}: {
  debouncedQuery: string;
  scopeFilter: MemoryScope | "";
  view: "items" | "dreams";
  loadStatus: () => Promise<void>;
  loadItems: (q: string, scope: MemoryScope | "") => Promise<void>;
  loadDreams: () => Promise<void>;
  setItems: Dispatch<SetStateAction<MemoryItem[]>>;
  invalidateDreams: () => void;
}) {
  const [runningDream, setRunningDream] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const reload = useCallback(async () => {
    await Promise.all([loadDreams(), loadItems(debouncedQuery, scopeFilter)]);
  }, [debouncedQuery, scopeFilter, loadDreams, loadItems]);

  const refreshAll = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await Promise.all([
        loadStatus(),
        loadItems(debouncedQuery, scopeFilter),
        view === "dreams" ? loadDreams() : Promise.resolve(),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [refreshing, loadStatus, loadItems, loadDreams, debouncedQuery, scopeFilter, view]);

  const createItem = useCallback(async (body: MemoryCreateRequest) => {
    await api.createMemoryItem(body);
    await loadItems(debouncedQuery, scopeFilter);
  }, [loadItems, debouncedQuery, scopeFilter]);

  const updateItem = useCallback(async (item: MemoryItem, body: MemoryCreateRequest) => {
    await api.updateMemoryItem(item.id, { text: body.text, kind: body.kind });
    let found = false;
    setItems((prev) => {
      found = prev.some((entry) => entry.id === item.id);
      return prev.map((entry) => (
        entry.id === item.id ? { ...entry, text: body.text, kind: body.kind } : entry
      ));
    });
    if (!found) void loadItems(debouncedQuery, scopeFilter);
  }, [loadItems, debouncedQuery, scopeFilter, setItems]);

  const deleteItem = useCallback(async (item: MemoryItem) => {
    await api.deleteMemoryItem(item.id);
    setItems((prev) => prev.filter((entry) => entry.id !== item.id));
    invalidateDreams();
  }, [setItems, invalidateDreams]);

  const runDream = useCallback(async () => {
    setRunningDream(true);
    try {
      const res = await api.runMemoryDream();
      await reload();
      return Array.isArray(res.runs) ? res.runs : [];
    } catch (err) {
      // Refresh committed scopes/runs without masking the dream error.
      void reload().catch(() => {});
      throw err;
    } finally {
      setRunningDream(false);
    }
  }, [reload]);

  const rollbackDream = useCallback(async (run: MemoryDreamRun) => {
    const res = await api.rollbackMemoryDream(run.id);
    await reload();
    return res;
  }, [reload]);

  return { runningDream, refreshing, refreshAll, createItem, updateItem, deleteItem, runDream, rollbackDream };
}

export function useMemoryData({ debouncedQuery, scopeFilter, view }: UseMemoryDataArgs) {
  const [status, setStatus] = useState<MemoryStatus | null>(null);
  const [statusErr, setStatusErr] = useState<string | null>(null);
  const [items, setItems] = useState<MemoryItem[]>([]);
  // Whether `items` came from a filtered load; a filtered empty result doesn't mean there are no memories.
  const [itemsFiltered, setItemsFiltered] = useState(false);
  const [itemsLoading, setItemsLoading] = useState(true);
  const [itemsErr, setItemsErr] = useState<string | null>(null);
  const [dreams, setDreams] = useState<MemoryDreamRun[]>([]);
  const [dreamsVersion, setDreamsVersion] = useState(0);
  const [dreamsLoading, setDreamsLoading] = useState(false);
  const [dreamsErr, setDreamsErr] = useState<string | null>(null);

  const statusSeq = useRef(0);
  const itemsSeq = useRef(0);
  const dreamsSeq = useRef(0);

  const loadStatus = useCallback(async () => {
    const seq = ++statusSeq.current;
    try {
      const next = await api.getMemoryStatus();
      if (seq !== statusSeq.current) return;
      setStatus(next);
      setStatusErr(null);
    } catch (e) {
      if (seq === statusSeq.current) setStatusErr(errorText(e));
    }
  }, []);

  const loadItems = useCallback(async (q: string, scope: MemoryScope | "") => {
    const seq = ++itemsSeq.current;
    setItemsLoading(true);
    try {
      const res = await api.listMemoryItems(q, scope);
      if (seq !== itemsSeq.current) return;
      setItems(Array.isArray(res.items) ? res.items : []);
      setItemsFiltered(Boolean(q || scope));
      setItemsErr(null);
    } catch (e) {
      if (seq === itemsSeq.current) setItemsErr(errorText(e));
    } finally {
      if (seq === itemsSeq.current) setItemsLoading(false);
    }
  }, []);

  const invalidateDreams = useCallback(() => {
    dreamsSeq.current += 1;
    setDreams([]);
    setDreamsErr(null);
    setDreamsVersion((v) => v + 1);
  }, []);

  const loadDreams = useCallback(async () => {
    const seq = ++dreamsSeq.current;
    setDreamsLoading(true);
    try {
      const res = await api.listMemoryDreams();
      if (seq !== dreamsSeq.current) return;
      setDreams(Array.isArray(res.runs) ? res.runs : []);
      setDreamsErr(null);
      setDreamsVersion((v) => v + 1);
    } catch (e) {
      if (seq === dreamsSeq.current) setDreamsErr(errorText(e));
    } finally {
      if (seq === dreamsSeq.current) setDreamsLoading(false);
    }
  }, []);

  useEffect(() => { void loadStatus(); }, [loadStatus]);
  useEffect(() => { void loadItems(debouncedQuery, scopeFilter); }, [debouncedQuery, scopeFilter, loadItems]);
  useEffect(() => { if (view === "dreams") void loadDreams(); }, [view, loadDreams]);

  const mutations = useMemoryMutations({
    debouncedQuery, scopeFilter, view, loadStatus, loadItems, loadDreams, setItems, invalidateDreams,
  });

  return {
    status, setStatus, statusErr, setStatusErr,
    items, itemsLoading, itemsErr,
    noMemories: items.length === 0 && !itemsFiltered,
    dreams, dreamsVersion, dreamsLoading, dreamsErr,
    loadStatus, loadItems, loadDreams,
    ...mutations,
  };
}
