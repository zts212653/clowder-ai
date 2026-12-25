import { useCallback, useEffect, useRef, useState } from "react";
import { api, type TopicMessageContextItem, type TopicMessageSearchHit, type TopicSpeaker } from "../../lib/api";
import type { FinderSenderFilter } from "../../lib/messageFinder";

const LIST_PAGE = 30;
const CTX_WINDOW = 12;
const CTX_PAGE = 20;
const msgOf = (err: unknown, fb: string) => (err instanceof Error ? err.message : fb);
const filterParams = (f: FinderSenderFilter) => ({
  senderType: f.kind === "all" ? undefined : f.kind,
  agentId: f.kind === "agent" ? f.agentId : undefined,
});

export interface FinderContextState {
  targetMessageId: string;
  targetSeq: number;
  items: TopicMessageContextItem[];
  hasOlder: boolean;
  hasNewer: boolean;
  loading: boolean;
  edgeBusy: "" | "older" | "newer";
  error: string;
  edgeError: string;
  edgeErrorDir: "" | "older" | "newer";
}

export function useFinderQueries(topicId: string, L: (zh: string, en: string) => string) {
  const listReq = useRef(0);
  const ctxReq = useRef(0);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const savedScroll = useRef(0);

  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [senderFilter, setSenderFilter] = useState<FinderSenderFilter>({ kind: "all" });
  const [hits, setHits] = useState<TopicMessageSearchHit[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [speakers, setSpeakers] = useState<TopicSpeaker[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [loadMoreError, setLoadMoreError] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [contextState, setContextState] = useState<FinderContextState | null>(null);
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) { setDebouncedQuery(""); return; }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 220);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const reqId = ++listReq.current;
    setLoading(true);
    setLoadingMore(false);
    setError("");
    setLoadMoreError("");
    void api
      .searchTopicMessages(topicId, { ...filterParams(senderFilter), q: debouncedQuery || undefined, limit: LIST_PAGE })
      .then((res) => {
        if (listReq.current !== reqId) return;
        setHits(res.hits ?? []);
        setHasMore(Boolean(res.hasMore));
        if (res.speakers) setSpeakers(res.speakers);
        setSelectedIdx(0);
      })
      .catch((err) => {
        if (listReq.current === reqId) setError(msgOf(err, L("加载失败，请重试", "Failed to load. Please retry.")));
      })
      .finally(() => { if (listReq.current === reqId) setLoading(false); });
  }, [topicId, senderFilter, debouncedQuery, retryTick, L]);

  const loadMore = useCallback(async () => {
    if (loading || loadingMore || !hasMore || hits.length === 0) return;
    const reqId = ++listReq.current;
    setLoadingMore(true);
    setLoadMoreError("");
    try {
      const res = await api.searchTopicMessages(topicId, {
        ...filterParams(senderFilter),
        q: debouncedQuery || undefined,
        beforeSeq: hits[hits.length - 1].seq,
        limit: LIST_PAGE,
      });
      if (listReq.current !== reqId) return;
      const incoming = res.hits ?? [];
      setHits((prev) => {
        const seen = new Set(prev.map((h) => h.messageId));
        return [...prev, ...incoming.filter((h) => !seen.has(h.messageId))];
      });
      setHasMore(Boolean(res.hasMore));
    } catch (err) {
      if (listReq.current === reqId) setLoadMoreError(msgOf(err, L("加载更早失败，请重试", "Failed to load older.")));
    } finally {
      if (listReq.current === reqId) setLoadingMore(false);
    }
  }, [loading, loadingMore, hasMore, hits, topicId, senderFilter, debouncedQuery, L]);

  const openContext = useCallback(async (hit: TopicMessageSearchHit) => {
    if (listScrollRef.current) savedScroll.current = listScrollRef.current.scrollTop;
    const reqId = ++ctxReq.current;
    setContextState({ targetMessageId: hit.messageId, targetSeq: hit.seq, items: [], hasOlder: false, hasNewer: false, loading: true, edgeBusy: "", error: "", edgeError: "", edgeErrorDir: "" });
    try {
      const res = await api.getTopicMessageContext(topicId, { aroundSeq: hit.seq, window: CTX_WINDOW });
      if (ctxReq.current !== reqId) return;
      setContextState({ targetMessageId: hit.messageId, targetSeq: hit.seq, items: res.messages ?? [], hasOlder: Boolean(res.hasOlder), hasNewer: Boolean(res.hasNewer), loading: false, edgeBusy: "", error: "", edgeError: "", edgeErrorDir: "" });
    } catch (err) {
      if (ctxReq.current === reqId) setContextState((p) => (p ? { ...p, loading: false, error: msgOf(err, L("上下文加载失败，请重试", "Failed to load context.")) } : null));
    }
  }, [topicId, L]);

  const loadContextEdge = useCallback(async (dir: "older" | "newer") => {
    if (!contextState || contextState.loading || contextState.edgeBusy || contextState.items.length === 0) return;
    if (dir === "older" ? !contextState.hasOlder : !contextState.hasNewer) return;
    const reqId = ++ctxReq.current;
    const edgeSeq = dir === "older" ? contextState.items[0].seq : contextState.items[contextState.items.length - 1].seq;
    setContextState((p) => (p ? { ...p, edgeBusy: dir, edgeError: "", edgeErrorDir: "" } : null));
    try {
      const res = await api.getTopicMessageContext(topicId, {
        beforeSeq: dir === "older" ? edgeSeq : undefined,
        afterSeq: dir === "newer" ? edgeSeq : undefined,
        window: CTX_PAGE,
      });
      if (ctxReq.current !== reqId) return;
      const incoming = res.messages ?? [];
      setContextState((p) => {
        if (!p) return null;
        const seen = new Set(p.items.map((m) => m.messageId));
        const fresh = incoming.filter((m) => !seen.has(m.messageId));
        return {
          ...p,
          items: dir === "older" ? [...fresh, ...p.items] : [...p.items, ...fresh],
          hasOlder: dir === "older" ? Boolean(res.hasOlder) : p.hasOlder,
          hasNewer: dir === "newer" ? Boolean(res.hasNewer) : p.hasNewer,
          edgeBusy: "",
        };
      });
    } catch (err) {
      if (ctxReq.current === reqId) setContextState((p) => (p ? { ...p, edgeBusy: "", edgeError: msgOf(err, L("加载失败，请重试", "Failed to load.")), edgeErrorDir: dir } : null));
    }
  }, [contextState, topicId, L]);

  const backToList = useCallback(() => {
    ctxReq.current += 1;
    setContextState(null);
    window.setTimeout(() => { if (listScrollRef.current) listScrollRef.current.scrollTop = savedScroll.current; }, 0);
  }, []);

  const clearFilters = useCallback(() => { setQuery(""); setDebouncedQuery(""); setSenderFilter({ kind: "all" }); }, []);

  return {
    listScrollRef, query, setQuery, senderFilter, setSenderFilter, hits, hasMore, speakers,
    loading, loadingMore, error, loadMoreError, selectedIdx, setSelectedIdx, contextState,
    retry: () => setRetryTick((t) => t + 1), loadMore, openContext, loadContextEdge, backToList, clearFilters,
  };
}
