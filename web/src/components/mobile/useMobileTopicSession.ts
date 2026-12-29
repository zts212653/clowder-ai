import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  subscribeTopicEvents,
  type ActiveAgentState,
  type Approval,
  type ApprovalResolveBody,
  type Attachment,
  type DeliveryMode,
  type Message,
  type MessageQuote,
  type Topic,
  type TopicQueueSnapshot,
  type Work,
} from "../../lib/api";
import {
  type SeqLoadResult,
  fetchMessagesToSeq,
  maxPositiveSeq,
  mergePrependedMessages,
} from "../../lib/historyWindow";
import {
  buildOptimisticScopeKey,
  mergeOptimisticMessages,
  sendOptimisticMessage,
  useOptimisticMessages,
} from "../../lib/optimisticMessages";
import { relayClient } from "../../lib/relayClient";
import { mergeTopicSnapshot } from "../../lib/topicFilter";
import type { TopicStreamEvent } from "../../lib/topicStream";
import {
  EMPTY_PAGE_META,
  applyMobileSentMessageResult,
  createMobileTopicCacheStore,
  createMobileTopicSyncController,
  createTopicStreamHandlers,
  restoreOrResetTopicView,
  type MobileTopicCacheStore,
  type PageMetaState,
  type TopicViewSetters,
} from "./mobileTopicSync";
import { MOBILE_PAGE_LIMIT, type CachedTopicView } from "./mobileTypes";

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

interface MobileSessionRuntimeRef {
  activeKey: string;
  subscribedKey: string;
  syncedKey: string;
  dispatch: { cacheKey: string; fn: (ev: TopicStreamEvent) => void } | null;
}

function useTopicSessionSubscription(p: {
  activeTopicId: string | undefined;
  activeHostId: string;
  activeHostSessionReady: boolean;
  messagesRef: React.RefObject<Message[]>;
  messagesTopicIdRef: React.RefObject<string>;
  sessionEpochRef: React.MutableRefObject<number>;
  paginationEpochRef: React.MutableRefObject<number>;
  sessionStateRef: React.MutableRefObject<MobileSessionRuntimeRef>;
  loadingOlderEpochRef: React.MutableRefObject<number | null>;
  setters: TopicViewSetters;
  topicCache: MobileTopicCacheStore;
  refreshAllHostsInbox: () => Promise<void>;
}) {
  const {
    activeTopicId, activeHostId, activeHostSessionReady, messagesRef, messagesTopicIdRef,
    sessionEpochRef, paginationEpochRef, sessionStateRef, loadingOlderEpochRef, setters,
    topicCache, refreshAllHostsInbox,
  } = p;
  useEffect(() => {
    const tid = activeTopicId;
    const epoch = sessionEpochRef.current + 1;
    sessionEpochRef.current = epoch;
    paginationEpochRef.current += 1;
    loadingOlderEpochRef.current = null;
    if (!tid || !activeHostId) {
      sessionStateRef.current.activeKey = "";
      sessionStateRef.current.subscribedKey = "";
      sessionStateRef.current.syncedKey = "";
      restoreOrResetTopicView("", undefined, false, setters);
      return;
    }
    const cacheKey = `${activeHostId}:${tid}`;
    const sameSession = sessionStateRef.current.subscribedKey === cacheKey;
    sessionStateRef.current.activeKey = cacheKey;
    sessionStateRef.current.subscribedKey = cacheKey;
    let cancelled = false;
    const isAlive = () =>
      !cancelled && sessionEpochRef.current === epoch && sessionStateRef.current.activeKey === cacheKey;

    const cached = topicCache.get(cacheKey);
    if (!sameSession) {
      sessionStateRef.current.syncedKey = "";
      restoreOrResetTopicView(tid, cached, activeHostSessionReady, setters);
    }
    if (!activeHostSessionReady) {
      if (sameSession) {
        setters.setPageMeta((prev) =>
          prev.loadingOlder || prev.messagesLoading || prev.initialSyncPending
            ? { ...prev, loadingOlder: false, messagesLoading: false, initialSyncPending: false }
            : prev,
        );
      }
      return;
    }

    const hasLoadedView = sameSession && messagesTopicIdRef.current === tid;
    const preserveOlder = hasLoadedView && sessionStateRef.current.syncedKey === cacheKey;
    setters.setPageMeta((prev) => ({ ...prev, messagesLoading: !cached && !hasLoadedView }));
    const syncActions = createMobileTopicSyncController({
      tid, cacheKey, isAlive, messagesRef, paginationEpochRef, loadingOlderEpochRef,
      setters, topicCache,
      onSyncSuccess: () => { if (isAlive()) sessionStateRef.current.syncedKey = cacheKey; },
    });
    sessionStateRef.current.dispatch = { cacheKey, fn: syncActions.dispatchStreamEvent };
    const unsub = subscribeTopicEvents(
      tid,
      createTopicStreamHandlers(tid, cacheKey, isAlive, setters, syncActions, topicCache, refreshAllHostsInbox),
    );
    syncActions.syncTopicSnapshot(preserveOlder);
    return () => {
      cancelled = true;
      sessionEpochRef.current += 1;
      paginationEpochRef.current += 1;
      loadingOlderEpochRef.current = null;
      if (sessionStateRef.current.dispatch?.fn === syncActions.dispatchStreamEvent) {
        sessionStateRef.current.dispatch = null;
      }
      unsub();
    };
  }, [
    activeTopicId, activeHostId, activeHostSessionReady, messagesRef, messagesTopicIdRef,
    sessionEpochRef, paginationEpochRef, sessionStateRef, loadingOlderEpochRef, setters,
    topicCache, refreshAllHostsInbox,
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

function useMobileTopicPagination(p: {
  activeTopicId: string | undefined;
  activeHostId: string;
  pageMetaRef: React.RefObject<PageMetaState>;
  messagesRef: React.RefObject<Message[]>;
  sessionEpochRef: React.MutableRefObject<number>;
  paginationEpochRef: React.MutableRefObject<number>;
  sessionStateRef: React.MutableRefObject<MobileSessionRuntimeRef>;
  loadingOlderEpochRef: React.MutableRefObject<number | null>;
  cacheMetaRef: React.RefObject<Pick<CachedTopicView, "approvals" | "activeAgents" | "queue" | "works">>;
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  setPageMeta: React.Dispatch<React.SetStateAction<PageMetaState>>;
  topicCache: MobileTopicCacheStore;
  showToast: (msg: string) => void;
  L: (zh: string, en: string) => string;
  onCapturePrependAnchor: () => void;
  onClearPrependAnchor: () => void;
}) {
  const {
    activeTopicId, activeHostId, pageMetaRef, messagesRef, sessionEpochRef, paginationEpochRef,
    sessionStateRef, loadingOlderEpochRef, cacheMetaRef, setMessages, setPageMeta,
    topicCache, showToast, L, onCapturePrependAnchor, onClearPrependAnchor,
  } = p;

  const commitPrepended = useCallback(
    (reqKey: string, older: Message[], nextHasMore: boolean, nextOldest: number, isStale: () => boolean) => {
      onCapturePrependAnchor();
      setMessages((prev) => {
        if (isStale()) return prev;
        const merged = mergePrependedMessages(older, prev);
        topicCache.save(reqKey, { ...cacheMetaRef.current, messages: merged, hasMore: nextHasMore, oldestSeq: nextOldest });
        return merged;
      });
      if (!isStale()) setPageMeta((prev) => ({ ...prev, hasMore: nextHasMore, oldestSeq: nextOldest }));
    },
    [cacheMetaRef, onCapturePrependAnchor, topicCache, setMessages, setPageMeta],
  );

  const runPaged = useCallback(
    async <R,>(busy: R, task: (ctx: { tid: string; reqKey: string; meta: PageMetaState; isStale: () => boolean }) => Promise<R>): Promise<R> => {
      const tid = activeTopicId;
      const reqEpoch = sessionEpochRef.current;
      const reqPageEpoch = paginationEpochRef.current;
      const reqKey = tid && activeHostId ? `${activeHostId}:${tid}` : "";
      const meta = pageMetaRef.current;
      if (!tid || !activeHostId || meta.loadingOlder || sessionStateRef.current.activeKey !== reqKey || loadingOlderEpochRef.current === reqPageEpoch) return busy;
      const isStale = () => sessionEpochRef.current !== reqEpoch || paginationEpochRef.current !== reqPageEpoch || sessionStateRef.current.activeKey !== reqKey;
      loadingOlderEpochRef.current = reqPageEpoch;
      setPageMeta((prev) => ({ ...prev, loadingOlder: true }));
      try {
        return await task({ tid, reqKey, meta, isStale });
      } finally {
        if (loadingOlderEpochRef.current === reqPageEpoch) loadingOlderEpochRef.current = null;
        if (!isStale()) setPageMeta((prev) => ({ ...prev, loadingOlder: false }));
      }
    },
    [activeHostId, sessionStateRef, activeTopicId, loadingOlderEpochRef, pageMetaRef, paginationEpochRef, sessionEpochRef, setPageMeta],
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
    if (!reqKey || sessionStateRef.current.activeKey !== reqKey) return "stale";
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
  }, [activeHostId, sessionStateRef, activeTopicId, commitPrepended, messagesRef, pageMetaRef, runPaged]);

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
  const messagesTopicIdRef = useRef(messagesTopicId);
  messagesTopicIdRef.current = messagesTopicId;
  const pageMetaRef = useRef<PageMetaState>(pageMeta);
  pageMetaRef.current = pageMeta;
  const cacheMetaRef = useRef({ approvals: topicApprovals, activeAgents, queue: topicQueue, works: topicWorks });
  cacheMetaRef.current = { approvals: topicApprovals, activeAgents, queue: topicQueue, works: topicWorks };
  const topicCacheRef = useRef<Map<string, CachedTopicView>>(new Map());
  const sessionEpochRef = useRef(0);
  const paginationEpochRef = useRef(0);
  const sessionStateRef = useRef<MobileSessionRuntimeRef>({
    activeKey: "", subscribedKey: "", syncedKey: "", dispatch: null,
  });
  const loadingOlderEpochRef = useRef<number | null>(null);

  const setters = useMemo<TopicViewSetters>(
    () => ({
      setMessages, setMessagesTopicId, setTopicApprovals, setActiveAgents,
      setActiveAgentStates, setTopicQueue, setTopicWorks, setPageMeta, setTopics,
    }),
    [setTopics],
  );
  const topicCache = useMemo(
    () => createMobileTopicCacheStore(topicCacheRef, pageMetaRef, cacheMetaRef),
    [],
  );
  const activeTopic = useMemo(
    () => topics.find((t) => t.id === activeTopicId) ?? topics[0],
    [topics, activeTopicId],
  );
  const resetForEmptyHost = useCallback(() => {
    sessionEpochRef.current += 1;
    sessionStateRef.current.activeKey = "";
    sessionStateRef.current.subscribedKey = "";
    sessionStateRef.current.syncedKey = "";
    loadingOlderEpochRef.current = null;
    setMessages([]);
    setMessagesTopicId("");
    setActiveTopicId("");
    setPageMeta(EMPTY_PAGE_META);
  }, []);
  const ensureDefaultTopic = useCallback((tpList: Topic[]) => {
    setActiveTopicId((prev) => (prev && tpList.some((t) => t.id === prev) ? prev : (tpList[0]?.id ?? "")));
  }, []);

  useTopicSessionSubscription({
    activeTopicId: activeTopic?.id, activeHostId, activeHostSessionReady, messagesRef, messagesTopicIdRef,
    sessionEpochRef, paginationEpochRef, sessionStateRef, loadingOlderEpochRef, setters,
    topicCache, refreshAllHostsInbox,
  });

  const { loadOlderMessages, loadMessagesToSeq } = useMobileTopicPagination({
    activeTopicId: activeTopic?.id, activeHostId, pageMetaRef, messagesRef, sessionEpochRef, paginationEpochRef,
    sessionStateRef, loadingOlderEpochRef, cacheMetaRef, setMessages, setPageMeta,
    topicCache, showToast, L, onCapturePrependAnchor, onClearPrependAnchor,
  });

  const selectTopic = useCallback(
    (tid: string, targetHostId?: string) => {
      const nextHostId = targetHostId || activeHostId;
      if (targetHostId && targetHostId !== activeHostId) relayClient.setActiveHost(targetHostId);
      const isDifferentView =
        tid !== (activeTopic?.id ?? activeTopicId) ||
        Boolean(targetHostId && targetHostId !== activeHostId);
      if (isDifferentView) {
        sessionEpochRef.current += 1;
        sessionStateRef.current.activeKey = nextHostId && tid ? `${nextHostId}:${tid}` : "";
        sessionStateRef.current.subscribedKey = "";
        sessionStateRef.current.syncedKey = "";
        loadingOlderEpochRef.current = null;
        onResetScrollForTopic();
        const cached = nextHostId ? topicCache.get(`${nextHostId}:${tid}`) : undefined;
        restoreOrResetTopicView(tid, cached, activeHostSessionReady, setters);
      }
      if (tid !== activeTopicId) setActiveTopicId(tid);
      onCloseSheet();
    },
    [activeHostId, activeHostSessionReady, activeTopic?.id, activeTopicId, onResetScrollForTopic, onCloseSheet, setters, topicCache],
  );

  const actions = useMobileTopicActions({
    activeHostId, sessionStateRef, messagesRef, topicCache,
    activeTopic, setMessages, setMessagesTopicId, setTopics, setTopicQueue, setTopicApprovals,
    refreshAllHostsInbox, showToast, L, onPinToBottomNext,
  });
  const optimisticScopeKey =
    activeHostId && activeTopic?.id ? buildOptimisticScopeKey(activeHostId, activeTopic.id) : "";
  const pendingOutgoing = useOptimisticMessages(optimisticScopeKey);
  const displayedMessages = useMemo(
    () =>
      activeTopic?.id && messagesTopicId === activeTopic.id
        ? mergeOptimisticMessages(messages, pendingOutgoing)
        : messages,
    [activeTopic?.id, messagesTopicId, messages, pendingOutgoing],
  );
  const derived = useTopicSessionDerived(topicWorks, activeAgents, messages, activeTopic?.preferredAgentIds);
  const markTopicCreatedOpen = useCallback((tid: string) => {
    setMessagesTopicId(tid);
    setPageMeta((prev) => ({ ...prev, messagesLoading: false, initialSyncPending: false }));
  }, []);

  return {
    activeTopic, activeTopicId, setActiveTopicId, messages: displayedMessages, messagesTopicId, activeAgentStates,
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
  sessionStateRef: React.MutableRefObject<MobileSessionRuntimeRef>;
  messagesRef: React.RefObject<Message[]>;
  topicCache: MobileTopicCacheStore;
  activeTopic: Topic | undefined;
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  setMessagesTopicId: React.Dispatch<React.SetStateAction<string>>;
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  setTopicQueue: React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>;
  setTopicApprovals: React.Dispatch<React.SetStateAction<Record<string, Approval>>>;
  refreshAllHostsInbox: () => Promise<void>;
  showToast: (msg: string) => void;
  L: (zh: string, en: string) => string;
  onPinToBottomNext: () => void;
}

function useMobileTopicActions(opts: UseMobileTopicActionsOptions) {
  const {
    activeHostId, sessionStateRef, messagesRef, topicCache, activeTopic,
    setMessages, setMessagesTopicId, setTopics, setTopicQueue, setTopicApprovals,
    refreshAllHostsInbox, showToast, L, onPinToBottomNext,
  } = opts;

  const handleResolveApproval = useCallback(
    async (approvalId: string, body: ApprovalResolveBody) => {
      const updated = await api.resolveApproval(
        approvalId,
        { ...body, decidedBy: L("手机端", "Mobile") },
        activeHostId,
      );
      void refreshAllHostsInbox();
      const targetKey = `${activeHostId}:${updated.topicId}`;
      if (sessionStateRef.current.activeKey !== targetKey) return;
      setTopicApprovals((prev) => {
        const next = { ...prev, [updated.id]: updated };
        topicCache.patch(targetKey, { approvals: next });
        return next;
      });
      showToast(L("已回执", "Submitted"));
    },
    [activeHostId, sessionStateRef, topicCache, refreshAllHostsInbox, showToast, L, setTopicApprovals],
  );

  const handleSendMessage = useCallback(
    async (
      content: string,
      attachmentIds: string[],
      delivery?: DeliveryMode,
      quote?: MessageQuote,
      optimisticAttachments?: Attachment[],
    ) => {
      if (!activeTopic) throw new Error(L("当前没有选中的话题", "No topic selected"));
      const targetTopicId = activeTopic.id;
      const targetCacheKey = activeHostId ? `${activeHostId}:${targetTopicId}` : "";
      const settle = (res: { message?: Message; queued?: boolean; queue?: TopicQueueSnapshot }) => {
        const isCurrent = Boolean(targetCacheKey && sessionStateRef.current.activeKey === targetCacheKey);
        const activeDispatch =
          sessionStateRef.current.dispatch?.cacheKey === targetCacheKey
            ? sessionStateRef.current.dispatch.fn
            : null;
        applyMobileSentMessageResult({
          targetTopicId, targetCacheKey, res, isCurrent, activeDispatch, topicCache,
          setMessages, setMessagesTopicId, setTopicQueue,
        });
      };
      const post = () =>
        api.postMessage(targetTopicId, content, {
          attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
          quote,
          delivery,
        });
      onPinToBottomNext();
      if (delivery === "queue") {
        const res = await post();
        settle(res);
        return { queued: Boolean(res.queued) };
      }
      setMessagesTopicId(targetTopicId);
      const getTargetConfirmed = () =>
        targetCacheKey && sessionStateRef.current.activeKey === targetCacheKey
          ? messagesRef.current
          : (targetCacheKey ? (topicCache.get(targetCacheKey)?.messages ?? []) : []);
      const afterMaxSeq = maxPositiveSeq(getTargetConfirmed());
      sendOptimisticMessage({
        scopeKey: targetCacheKey || buildOptimisticScopeKey("", targetTopicId),
        topicId: targetTopicId,
        afterMaxSeq,
        getCurrentMaxSeq: () => maxPositiveSeq(getTargetConfirmed()),
        getConfirmedMessages: getTargetConfirmed,
        verifyUnsent: async () =>
          (await api.listMessages(targetTopicId, { compact: true, afterSeq: afterMaxSeq, limit: 20 })).messages ?? [],
        content,
        attachments: optimisticAttachments,
        attachmentIds,
        delivery,
        quote,
        post,
        onSettled: (res) => {
          settle(res);
          if (res.queued) showToast(L("已排入队列", "Added to queue"));
        },
        onSavedError: (err) => showToast(err.message),
        onFailure: (msg) => showToast(msg),
      });
      return { queued: false };
    },
    [
      activeTopic, activeHostId, sessionStateRef, messagesRef, topicCache,
      setMessages, setMessagesTopicId, setTopicQueue, showToast, L, onPinToBottomNext,
    ],
  );

  const handleCancelTopic = useCallback(
    async (keepQueue = true, agentId?: string) => {
      if (!activeTopic) return;
      const targetCacheKey = activeHostId ? `${activeHostId}:${activeTopic.id}` : "";
      try {
        const res = await api.cancelTopic(activeTopic.id, { keepQueue, agentId });
        if (res.queue) {
          if (sessionStateRef.current.activeKey === targetCacheKey) setTopicQueue(res.queue);
          if (targetCacheKey) topicCache.patch(targetCacheKey, { queue: res.queue });
        }
        showToast(agentId ? L("已停止该成员", "Member stopped") : L("已停止当前运行", "Stopped"));
      } catch (e) {
        showToast(e instanceof Error ? e.message : L("停止失败", "Failed to stop"));
      }
    },
    [activeHostId, sessionStateRef, activeTopic, topicCache, showToast, L, setTopicQueue],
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

  return {
    handleSendMessage,
    handleCancelTopic,
    handleDismissStatus,
    handleChangeAgentEfforts,
    handleResolveApproval,
  };
}
