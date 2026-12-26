import { useCallback, useEffect, useRef, useState } from "react";
import { api, type MessageSearchHit, type TopicSpeaker } from "../../lib/api";
import { mergePaginatedMessages } from "../../lib/searchModal";
import type { FinderSenderFilter } from "../../lib/messageFinder";

const LIST_PAGE = 30;
const msgOf = (err: unknown, fb: string) => (err instanceof Error ? err.message : fb);
const filterParams = (f: FinderSenderFilter) => ({
  senderType: f.kind === "all" ? undefined : f.kind,
  agentId: f.kind === "agent" ? f.agentId : undefined,
});

export function useFinderQueries(topicId: string, L: (zh: string, en: string) => string) {
  const listReq = useRef(0);

  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [senderFilter, setSenderFilter] = useState<FinderSenderFilter>({ kind: "all" });
  const [hits, setHits] = useState<MessageSearchHit[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [speakers, setSpeakers] = useState<TopicSpeaker[]>();
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [loadMoreError, setLoadMoreError] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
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
    setHits([]);
    setLoadingMore(false);
    setError("");
    setLoadMoreError("");
    void api
      .search({ topicId, channel: "public", ...filterParams(senderFilter), q: debouncedQuery, limit: LIST_PAGE, includeSpeakers: !speakers })
      .then((res) => {
        if (listReq.current !== reqId) return;
        setHits(res.messages ?? []);
        setHasMore(Boolean(res.hasMoreMessages));
        setSpeakers(prev => prev ?? res.speakers ?? []);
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
      const res = await api.search({ topicId, channel: "public",
        ...filterParams(senderFilter),
        q: debouncedQuery,
        offset: hits.length,
        limit: LIST_PAGE,
      });
      if (listReq.current !== reqId) return;
      setHits(prev => mergePaginatedMessages(prev, res.messages));
      setHasMore(Boolean(res.hasMoreMessages));
    } catch (err) {
      if (listReq.current === reqId) setLoadMoreError(msgOf(err, L("加载更早失败，请重试", "Failed to load older.")));
    } finally {
      if (listReq.current === reqId) setLoadingMore(false);
    }
  }, [loading, loadingMore, hasMore, hits, topicId, senderFilter, debouncedQuery, L]);

  const clearFilters = useCallback(() => { setQuery(""); setDebouncedQuery(""); setSenderFilter({ kind: "all" }); }, []);

  return {
    query, setQuery, senderFilter, setSenderFilter, hits, hasMore, speakers,
    loading, loadingMore, error, loadMoreError, selectedIdx, setSelectedIdx,
    retry: () => setRetryTick((t) => t + 1), loadMore, clearFilters,
  };
}
