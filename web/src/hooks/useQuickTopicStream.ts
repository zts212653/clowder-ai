import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  subscribeTopicEvents,
  type ActiveAgentState,
  type Approval,
  type Attachment,
  type DeliveryMode,
  type Message,
  type MessageQuote,
  type Topic,
  type TopicQueueSnapshot,
} from "../lib/api";
import {
  DESKTOP_MESSAGES_PAGE_LIMIT,
  mergePrependedMessages,
  minPositiveSeq,
} from "../lib/historyWindow";
import {
  buildOptimisticScopeKey,
  mergeOptimisticMessages,
  useOptimisticMessages,
} from "../lib/optimisticMessages";
import { relayClient } from "../lib/relayClient";
import { VIEW_CACHE_KEYS, getCached } from "../lib/viewCache";
import {
  COLD_SSE_READY_FALLBACK_MS,
  applyAgentStatusChange,
  applySentMessageResult,
  buildCoreTopicMessageHandlers,
  createTopicStreamController,
  postTopicMessageWithOptimistic,
  type CachedTopicData,
  type TopicActiveState,
  type TopicMessagesState,
} from "./topicStreamEcho";
import { useAuthoritativeTopicRead, type LastReadSyncState } from "./useTopicStream";

const EMPTY_MESSAGES: Message[] = [];
const EMPTY_STRING_LIST: string[] = [];
const EMPTY_ACTIVE_STATES: Record<string, ActiveAgentState> = {};

export interface UseQuickTopicStreamOptions {
  topic: Topic | null;
  topics: Topic[];
  windowFocused: boolean;
  manuallyUnreadTopicId?: string | null;
  senderName: string;
  markReadIfVisible: (topicId: string, upToSeq?: number) => Promise<boolean> | boolean | void;
  onTopicUpdated?: (updated: Topic) => void;
  onTopicDeleted?: (topicId: string) => void;
}

function useQuickTopicSubscription(params: {
  topicId: string | null;
  activeTopicIdRef: React.RefObject<string | null>;
  onTopicUpdatedRef: React.RefObject<((updated: Topic) => void) | undefined>;
  onTopicDeletedRef: React.RefObject<((topicId: string) => void) | undefined>;
  paginationEpochRef: React.MutableRefObject<number>;
  paginationLockRef: React.MutableRefObject<{ topicId: string; token: number } | null>;
  lastReadSyncRef: React.MutableRefObject<LastReadSyncState | null>;
  controllerRef: React.MutableRefObject<ReturnType<typeof createTopicStreamController> | null>;
  retryRef: React.MutableRefObject<(() => void) | null>;
  setMessagesState: React.Dispatch<React.SetStateAction<TopicMessagesState>>;
  setActiveState: React.Dispatch<React.SetStateAction<TopicActiveState>>;
  setQueue: React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>;
  setApprovals: React.Dispatch<React.SetStateAction<Approval[]>>;
}) {
  const {
    topicId, activeTopicIdRef, onTopicUpdatedRef, onTopicDeletedRef,
    paginationEpochRef, paginationLockRef, lastReadSyncRef, controllerRef, retryRef,
    setMessagesState, setActiveState, setQueue, setApprovals,
  } = params;

  useEffect(() => {
    lastReadSyncRef.current = null;
    if (!topicId) {
      controllerRef.current = null;
      retryRef.current = null;
      setQueue(null);
      setApprovals([]);
      return;
    }

    let cancelled = false;
    let sseReadyOnce = false;
    let initialFallbackTried = false;
    const topicCacheKey = `${VIEW_CACHE_KEYS.topicMessagesPrefix}${topicId}`;
    const cached = getCached<CachedTopicData>(topicCacheKey);
    paginationEpochRef.current += 1;
    paginationLockRef.current = null;

    setMessagesState({
      topicId,
      items: cached?.items ?? [],
      loaded: Boolean(cached),
      loadError: false,
      authoritative: false,
      hasMore: Boolean(cached?.hasMore),
      oldestSeq: cached?.oldestSeq ?? minPositiveSeq(cached?.items ?? []),
      loadingOlder: false,
      syncEpoch: paginationEpochRef.current,
    });
    setActiveState({
      topicId,
      agents: cached?.activeAgents ?? [],
      states: cached?.activeAgentStates ?? {},
    });
    setQueue(null);
    setApprovals([]);

    const controller = createTopicStreamController({
      topicId,
      topicCacheKey,
      initialBaseline: { items: cached?.items ?? [], hasMore: Boolean(cached?.hasMore) },
      isCancelled: () => cancelled,
      activeTopicIdRef,
      paginationEpochRef,
      paginationLockRef,
      setTopicMessages: setMessagesState,
      setTopicActive: setActiveState,
      setTopicQueue: setQueue,
      setTopicApprovals: setApprovals,
      onSnapshotError: () => {
        setMessagesState((prev) =>
          prev.topicId === topicId && !prev.loaded ? { ...prev, loadError: true } : prev,
        );
      },
    });
    controllerRef.current = controller;

    const triggerFallback = () => {
      if (cancelled || sseReadyOnce || initialFallbackTried) return;
      initialFallbackTried = true;
      void controller.syncMessagesSnapshot({ authoritative: false });
    };
    retryRef.current = () => {
      if (cancelled) return;
      setMessagesState((prev) => (prev.topicId === topicId ? { ...prev, loadError: false } : prev));
      void controller.syncMessagesSnapshot({ authoritative: sseReadyOnce });
    };

    const fallbackTimer = window.setTimeout(triggerFallback, COLD_SSE_READY_FALLBACK_MS);
    const unsubscribe = subscribeTopicEvents(topicId, {
      onReady: () => {
        if (cancelled) return;
        window.clearTimeout(fallbackTimer);
        sseReadyOnce = true;
        void controller.syncMessagesSnapshot({ authoritative: true });
      },
      onReconnect: () => {
        if (cancelled) return;
        sseReadyOnce = true;
        void controller.syncMessagesSnapshot({ authoritative: true, suspendAuthoritative: true });
      },
      onResync: () => {
        if (!cancelled) {
          void controller.syncMessagesSnapshot({ authoritative: sseReadyOnce, suspendAuthoritative: true });
        }
      },
      onError: () => {
        if (cancelled || sseReadyOnce || initialFallbackTried) return;
        window.clearTimeout(fallbackTimer);
        triggerFallback();
      },
      ...buildCoreTopicMessageHandlers({ dispatchStreamEvent: controller.dispatchStreamEvent }),
      onTopicUpdated: (updated) => onTopicUpdatedRef.current?.(updated),
      onTopicDeleted: ({ topicId: deletedId }) => onTopicDeletedRef.current?.(deletedId),
      onAgentStatus: (st) => {
        if (cancelled) return;
        controller.recordAgentStatus(st);
        setActiveState((prev) => applyAgentStatusChange(prev, topicId, topicCacheKey, st));
      },
      onQueueUpdated: (q) => {
        if (!cancelled && q.topicId === topicId) setQueue(q);
      },
    });

    return () => {
      cancelled = true;
      window.clearTimeout(fallbackTimer);
      unsubscribe();
      controller.disposeStream();
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, [
    topicId, activeTopicIdRef, onTopicUpdatedRef, onTopicDeletedRef,
    paginationEpochRef, paginationLockRef, lastReadSyncRef, controllerRef, retryRef,
    setMessagesState, setActiveState, setQueue, setApprovals,
  ]);
}

/**
 * Self-contained single-topic live stream used by the right-hand SocialThreadPane.
 * Runs independently of the primary chat topic stream and opens zero connections when null.
 */
export function useQuickTopicStream({
  topic,
  topics,
  windowFocused,
  manuallyUnreadTopicId,
  senderName,
  markReadIfVisible,
  onTopicUpdated,
  onTopicDeleted,
}: UseQuickTopicStreamOptions) {
  const topicId = topic?.id ?? null;
  const activeTopicIdRef = useRef<string | null>(topicId);
  activeTopicIdRef.current = topicId;
  const onTopicUpdatedRef = useRef(onTopicUpdated);
  onTopicUpdatedRef.current = onTopicUpdated;
  const onTopicDeletedRef = useRef(onTopicDeleted);
  onTopicDeletedRef.current = onTopicDeleted;

  const [messagesState, setMessagesState] = useState<TopicMessagesState>({
    topicId: null, items: [], loaded: false, authoritative: false, hasMore: false, oldestSeq: 0, loadingOlder: false, syncEpoch: 0,
  });
  const [activeState, setActiveState] = useState<TopicActiveState>({
    topicId: null, agents: [], states: {},
  });
  const [queue, setQueue] = useState<TopicQueueSnapshot | null>(null);
  const [approvals, setApprovals] = useState<Approval[]>([]);

  const paginationEpochRef = useRef(0);
  const paginationLockRef = useRef<{ topicId: string; token: number } | null>(null);
  const lastReadSyncRef = useRef<LastReadSyncState | null>(null);
  const controllerRef = useRef<ReturnType<typeof createTopicStreamController> | null>(null);
  const retryRef = useRef<(() => void) | null>(null);

  useQuickTopicSubscription({
    topicId, activeTopicIdRef, onTopicUpdatedRef, onTopicDeletedRef,
    paginationEpochRef, paginationLockRef, lastReadSyncRef, controllerRef, retryRef,
    setMessagesState, setActiveState, setQueue, setApprovals,
  });

  const resolvedMessages = useMemo(
    () => (topicId && messagesState.topicId === topicId ? messagesState.items : EMPTY_MESSAGES),
    [topicId, messagesState.topicId, messagesState.items],
  );
  const resolvedMessagesRef = useRef<readonly Message[]>(resolvedMessages);
  resolvedMessagesRef.current = resolvedMessages;

  useAuthoritativeTopicRead({
    activeViewedTopicId: topicId && windowFocused ? topicId : null,
    activeTopic: topic,
    topics,
    topicMessages: messagesState,
    manuallyUnreadTopicId,
    lastReadSyncRef,
    markReadIfVisible,
  });

  const scopeKey = topicId ? buildOptimisticScopeKey(relayClient.getActiveHostId(), topicId) : "";
  const pendingOutgoing = useOptimisticMessages(scopeKey);
  const displayedMessages = useMemo(
    () => (topicId ? mergeOptimisticMessages(resolvedMessages, pendingOutgoing) : EMPTY_MESSAGES),
    [topicId, resolvedMessages, pendingOutgoing],
  );

  const loadOlderMessages = useCallback(async () => {
    if (!topicId || messagesState.topicId !== topicId || !messagesState.hasMore || messagesState.loadingOlder) return;
    const beforeSeq = messagesState.oldestSeq || minPositiveSeq(messagesState.items);
    if (beforeSeq <= 1) return;
    const token = paginationEpochRef.current;
    if (paginationLockRef.current?.topicId === topicId && paginationLockRef.current.token === token) return;
    paginationLockRef.current = { topicId, token };
    setMessagesState((prev) => (prev.topicId === topicId ? { ...prev, loadingOlder: true } : prev));
    try {
      const res = await api.listMessages(topicId, { beforeSeq, limit: DESKTOP_MESSAGES_PAGE_LIMIT, steps: "summary" });
      if (activeTopicIdRef.current !== topicId || paginationEpochRef.current !== token) return;
      const accepted = controllerRef.current?.updateConfirmedBaseline(res.messages ?? [], Boolean(res.hasMore)) ?? (res.messages ?? []);
      setMessagesState((prev) => {
        if (prev.topicId !== topicId) return prev;
        const merged = accepted.length > 0 ? mergePrependedMessages(accepted, prev.items) : prev.items;
        return { ...prev, items: merged, hasMore: Boolean(res.hasMore), oldestSeq: minPositiveSeq(merged) || prev.oldestSeq, loadingOlder: false };
      });
    } catch {
      setMessagesState((prev) => (prev.topicId === topicId ? { ...prev, loadingOlder: false } : prev));
    } finally {
      if (paginationLockRef.current?.topicId === topicId && paginationLockRef.current.token === token) paginationLockRef.current = null;
    }
  }, [topicId, messagesState.topicId, messagesState.hasMore, messagesState.loadingOlder, messagesState.oldestSeq, messagesState.items]);

  const sendMessage = useCallback(
    async (
      content: string,
      attachmentIds: string[],
      delivery?: DeliveryMode,
      quote?: MessageQuote,
      attachments?: Attachment[],
    ) => {
      if (!topicId) return;
      await postTopicMessageWithOptimistic({
        topicId,
        activeTopicIdRef,
        resolvedMessagesRef,
        senderName,
        content,
        attachmentIds,
        delivery,
        quote,
        attachments,
        onSettled: (res) =>
          applySentMessageResult({
            topicId,
            res,
            activeTopicId: activeTopicIdRef.current,
            setTopicQueue: setQueue,
            setTopicMessages: setMessagesState,
          }),
      });
    },
    [topicId, senderName],
  );

  const cancelTopic = useCallback(
    async (keepQueue = false, agentId?: string) => {
      if (!topicId) return;
      const res = await api.cancelTopic(topicId, { keepQueue, agentId: agentId?.trim() || undefined });
      if (res.queue) setQueue(res.queue);
    },
    [topicId],
  );

  return {
    messages: displayedMessages,
    messagesLoaded: Boolean(topicId && messagesState.topicId === topicId && messagesState.loaded),
    messagesLoadError: Boolean(topicId && messagesState.topicId === topicId && messagesState.loadError),
    messagesAuthoritative: Boolean(topicId && messagesState.topicId === topicId && messagesState.authoritative),
    messagesSyncEpoch: topicId && messagesState.topicId === topicId ? (messagesState.syncEpoch ?? 0) : 0,
    hasMoreMessages: Boolean(topicId && messagesState.topicId === topicId && messagesState.hasMore),
    loadingOlderMessages: Boolean(topicId && messagesState.topicId === topicId && messagesState.loadingOlder),
    activeAgents: topicId && activeState.topicId === topicId ? activeState.agents : (topic?.activeAgentIds ?? EMPTY_STRING_LIST),
    activeAgentStates: topicId && activeState.topicId === topicId ? activeState.states : EMPTY_ACTIVE_STATES,
    queue,
    setQueue,
    approvals,
    retryLoadMessages: () => retryRef.current?.(),
    loadOlderMessages,
    sendMessage,
    cancelTopic,
  };
}
