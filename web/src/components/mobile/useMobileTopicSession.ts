import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { touchActiveAgentEvent } from "../../lib/agentSilence";
import {
  api,
  subscribeTopicEvents,
  type ActiveAgentState,
  type Approval,
  type ApprovalResolveBody,
  type DeliveryMode,
  type Message,
  type Topic,
  type TopicQueueSnapshot,
  type Work,
} from "../../lib/api";
import {
  type SeqLoadResult,
  fetchMessagesToSeq,
  mergePrependedMessages,
} from "../../lib/historyWindow";
import {
  applyMobileAgentStatusChange,
  mergeMobileReconciledSnapshot,
  reconcileTopicActiveAgentsSnapshot,
  reconcileTopicApprovalsSnapshot,
  reconcileTopicQueueSnapshot,
  type MobileBufferedAgentEvent,
} from "../../lib/mobileSyncReconcile";
import { relayClient } from "../../lib/relayClient";
import { mergeTopicSnapshot } from "../../lib/topicFilter";
import { applyTopicStreamEvent, reconcileTopicMessagesSnapshot, type TopicStreamEvent } from "../../lib/topicStream";
import {
  MOBILE_PAGE_LIMIT,
  TOPIC_CACHE_MAX,
  type CachedTopicView,
} from "./mobileTypes";

interface PageMetaState {
  hasMore: boolean;
  oldestSeq: number;
  loadingOlder: boolean;
  messagesLoading: boolean;
  initialSyncPending: boolean;
}

const EMPTY_PAGE_META: PageMetaState = {
  hasMore: false,
  oldestSeq: 0,
  loadingOlder: false,
  messagesLoading: false,
  initialSyncPending: false,
};

export interface UseMobileTopicSessionOptions {
  activeHostId: string;
  activeHostSessionReady: boolean;
  topics: Topic[];
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  refreshAllHostsInbox: () => Promise<void>;
  showToast: (msg: string) => void;
  L: (zh: string, en: string) => string;
  onCapturePrependAnchor: () => void;
  onClearPrependAnchor: () => void;
  onPinToBottomNext: () => void;
  onResetScrollForTopic: () => void;
  onCloseSheet: () => void;
}

interface TopicViewSetters {
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  setMessagesTopicId: React.Dispatch<React.SetStateAction<string>>;
  setTopicApprovals: React.Dispatch<React.SetStateAction<Record<string, Approval>>>;
  setActiveAgents: React.Dispatch<React.SetStateAction<string[]>>;
  setActiveAgentStates: React.Dispatch<React.SetStateAction<Record<string, ActiveAgentState>>>;
  setTopicQueue: React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>;
  setTopicWorks: React.Dispatch<React.SetStateAction<Work[]>>;
  setPageMeta: React.Dispatch<React.SetStateAction<PageMetaState>>;
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
}

function restoreOrResetTopicView(
  tid: string,
  cached: CachedTopicView | undefined,
  loadingIfEmpty: boolean,
  setters: TopicViewSetters,
) {
  if (cached) {
    setters.setMessages(cached.messages);
    setters.setMessagesTopicId(tid);
    setters.setTopicApprovals(cached.approvals);
    setters.setActiveAgents(cached.activeAgents);
    setters.setActiveAgentStates({});
    setters.setTopicQueue(cached.queue);
    setters.setTopicWorks(cached.works);
    setters.setPageMeta({
      hasMore: cached.hasMore,
      oldestSeq: cached.oldestSeq,
      loadingOlder: false,
      messagesLoading: false,
      initialSyncPending: Boolean(tid),
    });
    return;
  }
  setters.setMessages([]);
  setters.setMessagesTopicId("");
  setters.setActiveAgents([]);
  setters.setActiveAgentStates({});
  setters.setTopicQueue(null);
  setters.setTopicWorks([]);
  setters.setPageMeta({ ...EMPTY_PAGE_META, messagesLoading: loadingIfEmpty, initialSyncPending: Boolean(tid) });
}

interface MobileSyncActions {
  dispatchStreamEvent: (ev: TopicStreamEvent) => void;
  recordAgentEvent: (ev: MobileBufferedAgentEvent) => void;
  recordQueueUpdate: (q: TopicQueueSnapshot) => void;
  recordApprovalUpdate: (a: Approval) => void;
  markWorksDirty: () => void;
  syncTopicSnapshot: (preserveOlder: boolean) => void;
}

function createTopicStreamHandlers(
  tid: string,
  isAlive: () => boolean,
  setters: TopicViewSetters,
  syncActions: MobileSyncActions,
  refreshAllHostsInbox: () => Promise<void>,
): Parameters<typeof subscribeTopicEvents>[1] {
  return {
    onReconnect: () => {
      if (isAlive()) syncActions.syncTopicSnapshot(true);
    },
    onResync: () => {
      if (isAlive()) syncActions.syncTopicSnapshot(true);
    },
    onMessageCreated: (m) => {
      setters.setMessagesTopicId(tid);
      syncActions.dispatchStreamEvent({ type: "message_created", message: m });
    },
    onDelta: (d) => {
      syncActions.dispatchStreamEvent({ type: "delta", delta: d });
      syncActions.recordAgentEvent({
        type: "touch",
        agentId: d.agentId,
        timestamp: d.timestamp,
        messageId: d.messageId,
      });
      setters.setActiveAgentStates((prev) =>
        touchActiveAgentEvent(prev, d.agentId, d.timestamp, d.messageId),
      );
    },
    onToolEvent: (ev) => {
      syncActions.dispatchStreamEvent({ type: "tool_event", data: ev });
      syncActions.recordAgentEvent({
        type: "touch",
        agentId: ev.agentId,
        timestamp: ev.event.timestamp,
        messageId: ev.messageId,
      });
      setters.setActiveAgentStates((prev) =>
        touchActiveAgentEvent(prev, ev.agentId, ev.event.timestamp, ev.messageId),
      );
    },
    onToolProgress: (ev) => {
      syncActions.dispatchStreamEvent({ type: "tool_progress", data: ev });
      syncActions.recordAgentEvent({
        type: "touch",
        agentId: ev.agentId,
        timestamp: ev.timestamp,
        messageId: ev.messageId,
      });
      setters.setActiveAgentStates((prev) =>
        touchActiveAgentEvent(prev, ev.agentId, ev.timestamp, ev.messageId),
      );
    },
    onMessageWorksUpdated: (d) => {
      syncActions.markWorksDirty();
      syncActions.dispatchStreamEvent({ type: "message_works_updated", data: d });
      void api
        .listWorks({ topicId: tid, limit: 30 })
        .then((r) => {
          if (isAlive()) setters.setTopicWorks(r.works ?? []);
        })
        .catch(() => {});
    },
    onMessageUsageUpdated: (d) => {
      syncActions.dispatchStreamEvent({ type: "message_usage_updated", data: d });
    },
    onMessageDone: (m) => {
      syncActions.dispatchStreamEvent({ type: "message_done", message: m });
      if (m.seq > 0) void api.markTopicRead(tid, m.seq).catch(() => {});
    },
    onMessageDeleted: ({ messageId }) => {
      syncActions.dispatchStreamEvent({ type: "message_deleted", messageId });
    },
    onAgentStatus: (st) => {
      syncActions.recordAgentEvent({ type: "agent_status", status: st });
      setters.setActiveAgents((prev) =>
        applyMobileAgentStatusChange(prev, {}, st).activeAgents,
      );
      setters.setActiveAgentStates((prev) =>
        applyMobileAgentStatusChange([], prev, st).activeStates,
      );
    },
    onQueueUpdated: (nextQueue) => {
      syncActions.recordQueueUpdate(nextQueue);
      setters.setTopicQueue((prev) => reconcileTopicQueueSnapshot(prev, nextQueue));
    },
    onTopicUpdated: (tp) =>
      setters.setTopics((prev) =>
        prev.map((t) => (t.id === tp.id ? mergeTopicSnapshot(t, tp) : t)),
      ),
    onApprovalUpdated: (apr) => {
      syncActions.recordApprovalUpdate(apr);
      setters.setTopicApprovals((prev) => ({ ...prev, [apr.id]: apr }));
      void refreshAllHostsInbox();
    },
  };
}

interface ActiveMobileTopicSync {
  token: number;
  events: TopicStreamEvent[];
  agentEvents: MobileBufferedAgentEvent[];
  latestQueue: TopicQueueSnapshot | null;
  approvals: Approval[];
  worksDirty: boolean;
}

function createEmptyMobileSync(token: number): ActiveMobileTopicSync {
  return {
    token,
    events: [],
    agentEvents: [],
    latestQueue: null,
    approvals: [],
    worksDirty: false,
  };
}

function createMobileTopicSyncController(params: {
  tid: string;
  cacheKey: string;
  isAlive: () => boolean;
  messagesRef: React.RefObject<Message[]>;
  paginationEpochRef: React.MutableRefObject<number>;
  loadingOlderEpochRef: React.MutableRefObject<number | null>;
  setters: TopicViewSetters;
  saveTopicCache: (key: string, view: CachedTopicView) => void;
}): MobileSyncActions {
  const {
    tid, cacheKey, isAlive, messagesRef, paginationEpochRef, loadingOlderEpochRef,
    setters, saveTopicCache,
  } = params;
  let syncToken = 0;
  let activeSync: ActiveMobileTopicSync | null = createEmptyMobileSync(0);

  const dispatchStreamEvent = (ev: TopicStreamEvent) => {
    if (activeSync) activeSync.events.push(ev);
    setters.setMessages((prev) => applyTopicStreamEvent(prev, ev));
  };
  const recordAgentEvent = (ev: MobileBufferedAgentEvent) => {
    if (activeSync) activeSync.agentEvents.push(ev);
  };
  const recordQueueUpdate = (q: TopicQueueSnapshot) => {
    if (activeSync) activeSync.latestQueue = reconcileTopicQueueSnapshot(activeSync.latestQueue, q);
  };
  const recordApprovalUpdate = (a: Approval) => {
    if (activeSync) activeSync.approvals.push(a);
  };
  const markWorksDirty = () => {
    if (activeSync) activeSync.worksDirty = true;
  };

  const syncTopicSnapshot = (preserveOlder: boolean) => {
    const token = ++syncToken;
    // Capture pre-sync baseline BEFORE in-flight SSE events mutate messagesRef,
    // and invalidate any in-flight older-page request so it cannot prepend stale history.
    const baselinePrev = messagesRef.current;
    paginationEpochRef.current += 1;
    loadingOlderEpochRef.current = null;
    setters.setPageMeta((prev) =>
      prev.loadingOlder || (!preserveOlder && !prev.initialSyncPending)
        ? { ...prev, loadingOlder: false, ...(preserveOlder ? {} : { initialSyncPending: true }) }
        : prev,
    );
    const prior = activeSync && activeSync.token === 0 ? activeSync : null;
    const sync = createEmptyMobileSync(token);
    if (prior) {
      sync.events = prior.events;
      sync.agentEvents = prior.agentEvents;
      sync.latestQueue = prior.latestQueue;
      sync.approvals = prior.approvals;
      sync.worksDirty = prior.worksDirty;
    }
    activeSync = sync;
    void Promise.all([
      api.listMessages(tid, { compact: true, limit: MOBILE_PAGE_LIMIT }),
      api.listApprovals({ topicId: tid, limit: 50 }).catch(() => ({ approvals: [] as Approval[] })),
      api.listWorks({ topicId: tid, limit: 30 }).catch(() => ({ works: [] as Work[] })),
    ])
      .then(([res, aprRes, worksRes]) => {
        if (!isAlive() || syncToken !== token) return;
        const captured = activeSync && activeSync.token === token ? activeSync : createEmptyMobileSync(token);
        if (activeSync && activeSync.token === token) activeSync = null;

        const rawMsgs = res.messages ?? [];
        const reconciledLatest = reconcileTopicMessagesSnapshot(rawMsgs, captured.events);
        const aprMap = reconcileTopicApprovalsSnapshot(aprRes.approvals ?? [], captured.approvals);
        const { activeAgents: nextActive, activeStates: nextStates } = reconcileTopicActiveAgentsSnapshot(
          res.activeAgents ?? [],
          res.activeAgentStates ?? {},
          captured.agentEvents,
        );
        const nextQueue = reconcileTopicQueueSnapshot(res.queue ?? null, captured.latestQueue);
        const nextWorks = worksRes.works ?? [];
        const nextHasMore = Boolean(res.hasMore);
        const nextOldest = res.oldestSeq ?? rawMsgs[0]?.seq ?? reconciledLatest[0]?.seq ?? 0;

        const { merged: mergedList, keptOlder } = mergeMobileReconciledSnapshot(
          baselinePrev,
          tid,
          reconciledLatest,
          preserveOlder,
          rawMsgs,
          nextHasMore,
        );
        if (!keptOlder) {
          paginationEpochRef.current += 1;
          loadingOlderEpochRef.current = null;
        }
        setters.setMessages(mergedList);
        setters.setMessagesTopicId(tid);
        setters.setTopicApprovals(aprMap);
        setters.setActiveAgents(nextActive);
        setters.setActiveAgentStates(nextStates);
        setters.setTopicQueue(nextQueue);
        if (!captured.worksDirty) setters.setTopicWorks(nextWorks);
        setters.setPageMeta((prev) => {
          const hasMore = keptOlder ? prev.hasMore : nextHasMore;
          const oldestSeq = keptOlder ? (mergedList[0]?.seq ?? prev.oldestSeq) : nextOldest;
          saveTopicCache(cacheKey, {
            messages: mergedList,
            approvals: aprMap,
            activeAgents: nextActive,
            queue: nextQueue,
            works: nextWorks,
            hasMore,
            oldestSeq,
          });
          return {
            hasMore,
            oldestSeq,
            loadingOlder: false,
            messagesLoading: false,
            initialSyncPending: false,
          };
        });
        const lastSeq = reconciledLatest.reduce((max, m) => (m.status !== "streaming" && m.seq > max ? m.seq : max), 0);
        if (lastSeq > 0) void api.markTopicRead(tid, lastSeq).catch(() => {});
      })
      .catch(() => {
        if (activeSync && activeSync.token === token) activeSync = null;
      })
      .finally(() => {
        if (isAlive() && syncToken === token) {
          setters.setPageMeta((prev) => ({
            ...prev,
            messagesLoading: false,
            loadingOlder: false,
            initialSyncPending: false,
          }));
        }
      });
  };

  return {
    dispatchStreamEvent,
    recordAgentEvent,
    recordQueueUpdate,
    recordApprovalUpdate,
    markWorksDirty,
    syncTopicSnapshot,
  };
}

function useTopicSessionSubscription(p: {
  activeTopicId: string | undefined;
  activeHostId: string;
  activeHostSessionReady: boolean;
  messagesRef: React.RefObject<Message[]>;
  topicCacheRef: React.MutableRefObject<Map<string, CachedTopicView>>;
  sessionEpochRef: React.MutableRefObject<number>;
  paginationEpochRef: React.MutableRefObject<number>;
  activeSessionKeyRef: React.MutableRefObject<string>;
  loadingOlderEpochRef: React.MutableRefObject<number | null>;
  setters: TopicViewSetters;
  saveTopicCache: (cacheKey: string, view: CachedTopicView) => void;
  refreshAllHostsInbox: () => Promise<void>;
}) {
  const {
    activeTopicId, activeHostId, activeHostSessionReady, messagesRef, topicCacheRef, sessionEpochRef,
    paginationEpochRef, activeSessionKeyRef, loadingOlderEpochRef, setters, saveTopicCache, refreshAllHostsInbox,
  } = p;
  useEffect(() => {
    const tid = activeTopicId;
    const epoch = sessionEpochRef.current + 1;
    sessionEpochRef.current = epoch;
    paginationEpochRef.current += 1;
    loadingOlderEpochRef.current = null;
    if (!tid || !activeHostId) {
      activeSessionKeyRef.current = "";
      restoreOrResetTopicView("", undefined, false, setters);
      return;
    }
    const cacheKey = `${activeHostId}:${tid}`;
    activeSessionKeyRef.current = cacheKey;
    let cancelled = false;
    const isAlive = () =>
      !cancelled && sessionEpochRef.current === epoch && activeSessionKeyRef.current === cacheKey;

    const cached = topicCacheRef.current.get(cacheKey);
    restoreOrResetTopicView(tid, cached, activeHostSessionReady, setters);
    if (!activeHostSessionReady) return;

    setters.setPageMeta((prev) => ({ ...prev, messagesLoading: !cached }));
    const syncActions = createMobileTopicSyncController({
      tid, cacheKey, isAlive, messagesRef, paginationEpochRef, loadingOlderEpochRef,
      setters, saveTopicCache,
    });
    const unsub = subscribeTopicEvents(
      tid,
      createTopicStreamHandlers(tid, isAlive, setters, syncActions, refreshAllHostsInbox),
    );
    syncActions.syncTopicSnapshot(false);
    return () => {
      cancelled = true;
      sessionEpochRef.current += 1;
      paginationEpochRef.current += 1;
      loadingOlderEpochRef.current = null;
      unsub();
    };
  }, [
    activeTopicId, activeHostId, activeHostSessionReady, messagesRef, topicCacheRef, sessionEpochRef,
    paginationEpochRef, activeSessionKeyRef, loadingOlderEpochRef, setters, saveTopicCache,
    refreshAllHostsInbox,
  ]);
}

function useTopicSessionDerived(
  topicWorks: Work[],
  activeAgents: string[],
  messages: Message[],
  preferredAgentIds: string[] | undefined,
) {
  const worksById = useMemo(() => new Map(topicWorks.map((w) => [w.id, w])), [topicWorks]);
  const effectiveActiveAgents = useMemo(() => {
    const ids = new Set<string>(activeAgents);
    for (const m of messages) {
      if (m.status === "streaming" && m.agentId) ids.add(m.agentId);
    }
    return Array.from(ids);
  }, [activeAgents, messages]);
  const recentResponderId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m.channel !== "dm" && m.senderType === "agent" && m.agentId) return m.agentId;
    }
    return preferredAgentIds?.[0] ?? "";
  }, [messages, preferredAgentIds]);
  return { worksById, effectiveActiveAgents, recentResponderId };
}

function upsertTopicCache(
  cache: Map<string, CachedTopicView>,
  cacheKey: string,
  view: CachedTopicView,
) {
  cache.delete(cacheKey);
  cache.set(cacheKey, view);
  if (cache.size > TOPIC_CACHE_MAX) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
}

function useMobileTopicPagination(p: {
  activeTopicId: string | undefined;
  activeHostId: string;
  pageMetaRef: React.RefObject<PageMetaState>;
  messagesRef: React.RefObject<Message[]>;
  sessionEpochRef: React.MutableRefObject<number>;
  paginationEpochRef: React.MutableRefObject<number>;
  activeSessionKeyRef: React.MutableRefObject<string>;
  loadingOlderEpochRef: React.MutableRefObject<number | null>;
  cacheMetaRef: React.RefObject<Pick<CachedTopicView, "approvals" | "activeAgents" | "queue" | "works">>;
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  setPageMeta: React.Dispatch<React.SetStateAction<PageMetaState>>;
  saveTopicCache: (cacheKey: string, view: CachedTopicView) => void;
  showToast: (msg: string) => void;
  L: (zh: string, en: string) => string;
  onCapturePrependAnchor: () => void;
  onClearPrependAnchor: () => void;
}) {
  const {
    activeTopicId, activeHostId, pageMetaRef, messagesRef, sessionEpochRef, paginationEpochRef,
    activeSessionKeyRef, loadingOlderEpochRef, cacheMetaRef, setMessages, setPageMeta,
    saveTopicCache, showToast, L, onCapturePrependAnchor, onClearPrependAnchor,
  } = p;

  const commitPrepended = useCallback(
    (reqKey: string, older: Message[], nextHasMore: boolean, nextOldest: number, isStale: () => boolean) => {
      onCapturePrependAnchor();
      setMessages((prev) => {
        if (isStale()) return prev;
        const merged = mergePrependedMessages(older, prev);
        saveTopicCache(reqKey, { ...cacheMetaRef.current, messages: merged, hasMore: nextHasMore, oldestSeq: nextOldest });
        return merged;
      });
      if (!isStale()) setPageMeta((prev) => ({ ...prev, hasMore: nextHasMore, oldestSeq: nextOldest }));
    },
    [cacheMetaRef, onCapturePrependAnchor, saveTopicCache, setMessages, setPageMeta],
  );

  const runPaged = useCallback(
    async <R,>(busy: R, task: (ctx: { tid: string; reqKey: string; meta: PageMetaState; isStale: () => boolean }) => Promise<R>): Promise<R> => {
      const tid = activeTopicId;
      const reqEpoch = sessionEpochRef.current;
      const reqPageEpoch = paginationEpochRef.current;
      const reqKey = tid && activeHostId ? `${activeHostId}:${tid}` : "";
      const meta = pageMetaRef.current;
      if (!tid || !activeHostId || meta.loadingOlder || activeSessionKeyRef.current !== reqKey || loadingOlderEpochRef.current === reqPageEpoch) return busy;
      const isStale = () => sessionEpochRef.current !== reqEpoch || paginationEpochRef.current !== reqPageEpoch || activeSessionKeyRef.current !== reqKey;
      loadingOlderEpochRef.current = reqPageEpoch;
      setPageMeta((prev) => ({ ...prev, loadingOlder: true }));
      try {
        return await task({ tid, reqKey, meta, isStale });
      } finally {
        if (loadingOlderEpochRef.current === reqPageEpoch) loadingOlderEpochRef.current = null;
        if (!isStale()) setPageMeta((prev) => ({ ...prev, loadingOlder: false }));
      }
    },
    [activeHostId, activeSessionKeyRef, activeTopicId, loadingOlderEpochRef, pageMetaRef, paginationEpochRef, sessionEpochRef, setPageMeta],
  );

  const loadOlderMessages = useCallback(async (): Promise<boolean> => {
    if (!pageMetaRef.current.hasMore || pageMetaRef.current.oldestSeq <= 0) return false;
    return runPaged(false, async ({ tid, reqKey, meta, isStale }) => {
      try {
        const res = await api.listMessages(tid, { compact: true, limit: MOBILE_PAGE_LIMIT, beforeSeq: meta.oldestSeq });
        if (isStale()) return false;
        const older = res.messages ?? [];
        commitPrepended(reqKey, older, Boolean(res.hasMore), res.oldestSeq ?? older[0]?.seq ?? meta.oldestSeq, isStale);
        return true;
      } catch {
        if (isStale()) return false;
        onClearPrependAnchor();
        showToast(L("加载更早消息失败", "Failed to load earlier messages"));
        return false;
      }
    });
  }, [L, commitPrepended, onClearPrependAnchor, pageMetaRef, runPaged, showToast]);

  const loadMessagesToSeq = useCallback(async (targetSeq: number): Promise<SeqLoadResult> => {
    const reqKey = activeTopicId && activeHostId ? `${activeHostId}:${activeTopicId}` : "";
    if (!reqKey || activeSessionKeyRef.current !== reqKey) return "stale";
    if (messagesRef.current.some((m) => m.seq === targetSeq)) return "found";
    if (!pageMetaRef.current.hasMore || pageMetaRef.current.oldestSeq <= targetSeq) return "missing";
    return runPaged<SeqLoadResult>("stale", async ({ tid, reqKey: key, meta, isStale }) => {
      const res = await fetchMessagesToSeq({
        targetSeq, oldestSeq: meta.oldestSeq, hasMore: meta.hasMore,
        fetchPage: ({ afterSeq, beforeSeq, limit }) => api.listMessages(tid, { compact: true, afterSeq, beforeSeq, limit }),
        isStale,
      });
      if (isStale() || res.status === "stale") return "stale";
      if (res.messages.length > 0) commitPrepended(key, res.messages, res.hasMore, res.oldestSeq, isStale);
      return res.status;
    });
  }, [activeHostId, activeSessionKeyRef, activeTopicId, commitPrepended, messagesRef, pageMetaRef, runPaged]);

  return { loadOlderMessages, loadMessagesToSeq };
}

export function useMobileTopicSession(opts: UseMobileTopicSessionOptions) {
  const {
    activeHostId, activeHostSessionReady, topics, setTopics, refreshAllHostsInbox,
    showToast, L, onCapturePrependAnchor, onClearPrependAnchor, onPinToBottomNext,
    onResetScrollForTopic, onCloseSheet,
  } = opts;
  const [activeTopicId, setActiveTopicId] = useState("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [messagesTopicId, setMessagesTopicId] = useState("");
  const [activeAgents, setActiveAgents] = useState<string[]>([]);
  const [activeAgentStates, setActiveAgentStates] = useState<Record<string, ActiveAgentState>>({});
  const [topicQueue, setTopicQueue] = useState<TopicQueueSnapshot | null>(null);
  const [topicWorks, setTopicWorks] = useState<Work[]>([]);
  const [topicApprovals, setTopicApprovals] = useState<Record<string, Approval>>({});
  const [pageMeta, setPageMeta] = useState<PageMetaState>(EMPTY_PAGE_META);

  const messagesRef = useRef<Message[]>(messages);
  messagesRef.current = messages;
  const pageMetaRef = useRef<PageMetaState>(pageMeta);
  pageMetaRef.current = pageMeta;
  const cacheMetaRef = useRef({ approvals: topicApprovals, activeAgents, queue: topicQueue, works: topicWorks });
  cacheMetaRef.current = { approvals: topicApprovals, activeAgents, queue: topicQueue, works: topicWorks };
  const topicCacheRef = useRef<Map<string, CachedTopicView>>(new Map());
  const sessionEpochRef = useRef(0);
  const paginationEpochRef = useRef(0);
  const activeSessionKeyRef = useRef("");
  const loadingOlderEpochRef = useRef<number | null>(null);

  const setters = useMemo<TopicViewSetters>(
    () => ({
      setMessages, setMessagesTopicId, setTopicApprovals, setActiveAgents,
      setActiveAgentStates, setTopicQueue, setTopicWorks, setPageMeta, setTopics,
    }),
    [setTopics],
  );
  const activeTopic = useMemo(
    () => topics.find((t) => t.id === activeTopicId) ?? topics[0],
    [topics, activeTopicId],
  );
  const saveTopicCache = useCallback(
    (cacheKey: string, view: CachedTopicView) => upsertTopicCache(topicCacheRef.current, cacheKey, view),
    [],
  );
  const resetForEmptyHost = useCallback(() => {
    sessionEpochRef.current += 1;
    activeSessionKeyRef.current = "";
    loadingOlderEpochRef.current = null;
    setMessages([]);
    setActiveTopicId("");
    setPageMeta(EMPTY_PAGE_META);
  }, []);
  const ensureDefaultTopic = useCallback((tpList: Topic[]) => {
    setActiveTopicId((prev) => (prev && tpList.some((t) => t.id === prev) ? prev : (tpList[0]?.id ?? "")));
  }, []);

  useTopicSessionSubscription({
    activeTopicId: activeTopic?.id, activeHostId, activeHostSessionReady, messagesRef, topicCacheRef,
    sessionEpochRef, paginationEpochRef, activeSessionKeyRef, loadingOlderEpochRef, setters,
    saveTopicCache, refreshAllHostsInbox,
  });

  const { loadOlderMessages, loadMessagesToSeq } = useMobileTopicPagination({
    activeTopicId: activeTopic?.id, activeHostId, pageMetaRef, messagesRef, sessionEpochRef, paginationEpochRef,
    activeSessionKeyRef, loadingOlderEpochRef, cacheMetaRef, setMessages, setPageMeta,
    saveTopicCache, showToast, L, onCapturePrependAnchor, onClearPrependAnchor,
  });

  const selectTopic = useCallback(
    (tid: string, targetHostId?: string) => {
      const nextHostId = targetHostId || activeHostId;
      if (targetHostId && targetHostId !== activeHostId) relayClient.setActiveHost(targetHostId);
      if (tid !== activeTopicId || (targetHostId && targetHostId !== activeHostId)) {
        sessionEpochRef.current += 1;
        activeSessionKeyRef.current = nextHostId && tid ? `${nextHostId}:${tid}` : "";
        loadingOlderEpochRef.current = null;
        onResetScrollForTopic();
        const cached = nextHostId ? topicCacheRef.current.get(`${nextHostId}:${tid}`) : undefined;
        restoreOrResetTopicView(tid, cached, true, setters);
        setActiveTopicId(tid);
      }
      onCloseSheet();
    },
    [activeHostId, activeTopicId, onResetScrollForTopic, onCloseSheet, setters],
  );

  const actions = useMobileTopicActions({
    activeHostId, activeSessionKeyRef,
    activeTopic, setTopics, setTopicQueue, setTopicApprovals,
    refreshAllHostsInbox, showToast, L, onPinToBottomNext,
  });
  const derived = useTopicSessionDerived(topicWorks, activeAgents, messages, activeTopic?.preferredAgentIds);
  const markTopicCreatedOpen = useCallback((tid: string) => {
    setMessagesTopicId(tid);
    setPageMeta((prev) => ({ ...prev, messagesLoading: false, initialSyncPending: false }));
  }, []);

  return {
    activeTopic, activeTopicId, setActiveTopicId, messages, messagesTopicId, activeAgentStates,
    topicQueue, setTopicQueue, topicApprovals, setTopicApprovals, ...derived,
    hasMoreMessages: pageMeta.hasMore, loadingOlder: pageMeta.loadingOlder,
    messagesLoading: pageMeta.messagesLoading, initialSyncPending: pageMeta.initialSyncPending,
    resetForEmptyHost, ensureDefaultTopic, markTopicCreatedOpen,
    handleLoadOlderMessages: loadOlderMessages, handleLoadMessagesToSeq: loadMessagesToSeq,
    selectTopic, ...actions,
  };
}

interface UseMobileTopicActionsOptions {
  activeHostId: string;
  activeSessionKeyRef: React.MutableRefObject<string>;
  activeTopic: Topic | undefined;
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  setTopicQueue: React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>;
  setTopicApprovals: React.Dispatch<React.SetStateAction<Record<string, Approval>>>;
  refreshAllHostsInbox: () => Promise<void>;
  showToast: (msg: string) => void;
  L: (zh: string, en: string) => string;
  onPinToBottomNext: () => void;
}

function useTopicResolutionActions({
  activeHostId, activeSessionKeyRef,
  setTopicApprovals,
  refreshAllHostsInbox,
  showToast,
  L,
}: UseMobileTopicActionsOptions) {
  const handleResolveApproval = useCallback(
    async (
      approvalId: string,
      body: ApprovalResolveBody,
    ) => {
      const updated = await api.resolveApproval(approvalId, {
        ...body,
        decidedBy: L("手机端", "Mobile"),
      }, activeHostId);
      void refreshAllHostsInbox();
      if (activeSessionKeyRef.current !== `${activeHostId}:${updated.topicId}`) return;
      setTopicApprovals((prev) => ({ ...prev, [updated.id]: updated }));
      showToast(L("已回执", "Submitted"));
    },
    [activeHostId, activeSessionKeyRef, refreshAllHostsInbox, showToast, L, setTopicApprovals],
  );

  return { handleResolveApproval };
}

function useMobileTopicActions(opts: UseMobileTopicActionsOptions) {
  const {
    activeTopic, setTopics, setTopicQueue, refreshAllHostsInbox, showToast, L, onPinToBottomNext,
  } = opts;

  const handleSendMessage = useCallback(
    async (content: string, attachmentIds: string[], delivery?: DeliveryMode) => {
      if (!activeTopic) throw new Error(L("当前没有选中的话题", "No topic selected"));
      onPinToBottomNext();
      const res = await api.postMessage(activeTopic.id, content, {
        attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
        delivery,
      });
      if (res.queue) setTopicQueue(res.queue);
      return { queued: Boolean(res.queued) };
    },
    [activeTopic, L, onPinToBottomNext, setTopicQueue],
  );

  const handleCancelTopic = useCallback(
    async (keepQueue = true, agentId?: string) => {
      if (!activeTopic) return;
      try {
        const res = await api.cancelTopic(activeTopic.id, { keepQueue, agentId });
        if (res.queue) setTopicQueue(res.queue);
        showToast(agentId ? L("已停止该成员", "Member stopped") : L("已停止当前运行", "Stopped"));
      } catch (e) {
        showToast(e instanceof Error ? e.message : L("停止失败", "Failed to stop"));
      }
    },
    [activeTopic, showToast, L, setTopicQueue],
  );

  const handleDismissStatus = useCallback(async () => {
    if (!activeTopic) return;
    try {
      const updated = await api.dismissNeedsReply(activeTopic.id);
      setTopics((prev) => prev.map((t) => (t.id === updated.id ? mergeTopicSnapshot(t, updated) : t)));
      showToast(L("已标为已知晓", "Marked as acknowledged"));
      void refreshAllHostsInbox();
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("操作失败", "Action failed"));
    }
  }, [activeTopic, setTopics, showToast, refreshAllHostsInbox, L]);

  const handleChangeAgentEfforts = useCallback(
    async (nextEfforts: Record<string, string>) => {
      if (!activeTopic) return;
      try {
        const updated = await api.updateTopic(activeTopic.id, { agentEfforts: nextEfforts });
        setTopics((prev) => prev.map((t) => (t.id === updated.id ? mergeTopicSnapshot(t, updated) : t)));
      } catch (e) {
        showToast(
          e instanceof Error ? e.message : L("调整思考强度失败", "Failed to update reasoning effort"),
        );
      }
    },
    [activeTopic, setTopics, showToast, L],
  );

  const resolutionActions = useTopicResolutionActions(opts);

  return {
    handleSendMessage,
    handleCancelTopic,
    handleDismissStatus,
    handleChangeAgentEfforts,
    ...resolutionActions,
  };
}
