import { dshAuthHint } from "../lib/dshAuth";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HarnessLoginRequest } from "../ui/HarnessLoginModal";
import {
  api,
  subscribeTopicEvents,
  type ActiveAgentState,
  type Approval,
  type Message,
  type Topic,
  type TopicQueueSnapshot,
  type TreeListing,
} from "../lib/api";
import { topicNeedsReadSync } from "../lib/inbox";
import { selectionAfterDelete } from "../lib/topicFilter";
import { purgeDeletedTopicLocalCaches } from "./useTopicActions";
import {
  DESKTOP_MESSAGES_PAGE_LIMIT,
  type SeqLoadResult,
  fetchMessagesToSeq,
  mergePrependedMessages,
  minPositiveSeq,
} from "../lib/historyWindow";
import { tr } from "../lib/i18n";
import { mergeMonotonicTopicQueue } from "../lib/mobileSyncReconcile";
import type { TopicStreamEvent } from "../lib/topicStream";
import type { StreamAgentTouch } from "../lib/topicStreamBatcher";
import {
  applyAgentStatusChange,
  applySentMessageResult,
  createTopicStreamController,
  refreshTopicMessagesAndQueue,
  type CachedTopicData,
  type TopicActiveState,
  type TopicAgentStatusEvent,
  type TopicMessagesState,
} from "./topicStreamEcho";
import { VIEW_CACHE_KEYS, getCached } from "../lib/viewCache";

const EMPTY_MESSAGES: Message[] = [];
const EMPTY_STRING_LIST: string[] = [];
const EMPTY_ACTIVE_AGENT_STATES: Record<string, ActiveAgentState> = {};
const MAX_ANCHOR_BACKFILL_PAGES = 5;
export const COLD_SSE_READY_FALLBACK_MS = 1200;
export const COLD_SNAPSHOT_RETRY_DELAYS_MS = [800, 1600] as const;

function makeWatchClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `fs-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface UseTopicStreamOptions {
  activeTopic: Topic | null;
  activeTopicId: string | null;
  activeTopicIdRef: React.RefObject<string | null>;
  creatingNewTopicRef: React.RefObject<boolean>;
  topicsRef: React.RefObject<Topic[]>;
  externalTopicRef: React.RefObject<Topic | null>;
  activeViewedTopicId: string | null;
  manuallyUnreadTopicId?: string | null;
  topics: Topic[];
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
  setLoginRequest: React.Dispatch<React.SetStateAction<HarnessLoginRequest | null>>;
  markReadIfVisible: (topicId: string, upToSeq?: number) => Promise<boolean> | boolean | void;
  refreshTopics: () => Promise<void>;
  scheduleWorktreeRefresh: (topicId: string | null) => void;
  onTopicUpdated: (updated: Topic) => void;
  removeKnownTopic: (topicId: string) => void;
  isInSocialSpace?: () => boolean;
}

interface TopicEventHandlersParams {
  topicId: string;
  topicCacheKey: string;
  isCancelled: () => boolean;
  onStreamReady?: () => void;
  onStreamReconnect?: () => void;
  onStreamResync?: () => void;
  onStreamError?: (info: { closed: boolean }) => void;
  dispatchStreamEvent: (ev: TopicStreamEvent, touch?: StreamAgentTouch) => void;
  recordAgentStatus?: (st: TopicAgentStatusEvent) => void;
  creatingNewTopicRef: React.RefObject<boolean>;
  promptedAuthMsgIdsRef: React.RefObject<Set<string>>;
  fsTreeListenerRef: React.RefObject<((listing: TreeListing) => void) | null>;
  refreshTopics: () => Promise<void>;
  scheduleWorktreeRefresh: (topicId: string | null) => void;
  onTopicUpdated: (updated: Topic) => void;
  removeKnownTopic: (topicId: string) => void;
  isInSocialSpace?: () => boolean;
  topicsRef: React.RefObject<Topic[]>;
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
  setTopicActive: React.Dispatch<React.SetStateAction<TopicActiveState>>;
  setTopicQueue: React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>;
  setLoginRequest: React.Dispatch<React.SetStateAction<HarnessLoginRequest | null>>;
}

export function buildTopicMetaEventHandlers(params: TopicEventHandlersParams) {
  const {
    topicId, topicCacheKey, isCancelled, creatingNewTopicRef, promptedAuthMsgIdsRef,
    fsTreeListenerRef, scheduleWorktreeRefresh, onTopicUpdated, removeKnownTopic, isInSocialSpace, topicsRef,
    setActiveTopicId, setTopicActive, setTopicQueue, setLoginRequest,
    recordAgentStatus,
  } = params;

  return {
    onTopicUpdated,
    onTopicDeleted: ({ topicId: deletedId }: { topicId: string }) => {
      const topics = topicsRef.current;
      purgeDeletedTopicLocalCaches(deletedId);
      removeKnownTopic(deletedId);
      setActiveTopicId((curr) =>
        curr === deletedId ? selectionAfterDelete(topics, deletedId, isInSocialSpace?.()) : curr,
      );
    },
    onAgentStatus: (st: TopicAgentStatusEvent) => {
      if (isCancelled()) return;
      recordAgentStatus?.(st);
      setTopicActive((prev) => applyAgentStatusChange(prev, topicId, topicCacheKey, st));
      scheduleWorktreeRefresh(topicId);
    },
    onQueueUpdated: (q: TopicQueueSnapshot) => {
      if (!isCancelled() && q.topicId === topicId) setTopicQueue(q);
    },
    onAuthRequired: (ev: Parameters<NonNullable<Parameters<typeof subscribeTopicEvents>[1]["onAuthRequired"]>>[0]) => {
      if (isCancelled() || creatingNewTopicRef.current || !ev.adapter || ev.topicId !== topicId) return;
      if (ev.adapter === "deepseek" && ev.error?.includes("model switch failed")) return;
      if (ev.messageId && promptedAuthMsgIdsRef.current.has(ev.messageId)) return;
      if (ev.messageId) promptedAuthMsgIdsRef.current.add(ev.messageId);
      setLoginRequest((prev) =>
        prev ?? {
          adapter: ev.adapter,
          topicId: ev.topicId,
          agentId: ev.agentId,
          agentName: ev.agentName,
          reason: ev.adapter === "deepseek" ? dshAuthHint(ev.error ?? "", tr) : tr(
            `${ev.agentName || ev.adapter} 未登录或登录已过期`,
            `${ev.agentName || ev.adapter} is not signed in or the session expired`,
          ),
        },
      );
    },
    onFSTreeUpdated: (listing: TreeListing) => fsTreeListenerRef.current?.(listing),
  };
}

function buildTopicEventHandlers(
  params: TopicEventHandlersParams,
): Parameters<typeof subscribeTopicEvents>[1] {
  const {
    topicId, onStreamReady, onStreamReconnect, onStreamResync, onStreamError,
    dispatchStreamEvent, refreshTopics, scheduleWorktreeRefresh,
  } = params;

  return {
    onReady: onStreamReady,
    onReconnect: onStreamReconnect,
    onResync: onStreamResync,
    onError: onStreamError,
    onMessageCreated: (m) => {
      dispatchStreamEvent({ type: "message_created", message: m });
      void refreshTopics();
    },
    onDelta: (d) => {
      dispatchStreamEvent(
        { type: "delta", delta: d },
        { agentId: d.agentId, timestamp: d.timestamp, messageId: d.messageId },
      );
    },
    onToolEvent: (d) => {
      dispatchStreamEvent(
        { type: "tool_event", data: d },
        { agentId: d.agentId, timestamp: d.event.timestamp, messageId: d.messageId },
      );
      if (d.event.type === "tool_use") scheduleWorktreeRefresh(topicId);
    },
    onToolProgress: (d) => {
      dispatchStreamEvent(
        { type: "tool_progress", data: d },
        { agentId: d.agentId, timestamp: d.timestamp, messageId: d.messageId },
      );
    },
    onMessageWorksUpdated: ({ messageId, workRefs }) =>
      dispatchStreamEvent({ type: "message_works_updated", data: { messageId, workRefs } }),
    onMessageUsageUpdated: ({ messageId, usage }) =>
      dispatchStreamEvent({ type: "message_usage_updated", data: { messageId, usage } }),
    onMessageDone: (done) => {
      dispatchStreamEvent({ type: "message_done", message: done });
      scheduleWorktreeRefresh(topicId);
    },
    onMessageDeleted: ({ messageId }) => dispatchStreamEvent({ type: "message_deleted", messageId }),
    ...buildTopicMetaEventHandlers(params),
  };
}

function resolveTopicStreamView(
  activeTopic: Topic | null,
  topicMessages: TopicMessagesState,
  topicActive: TopicActiveState,
) {
  const activeTopicCache = activeTopic
    ? getCached<CachedTopicData>(`${VIEW_CACHE_KEYS.topicMessagesPrefix}${activeTopic.id}`)
    : undefined;

  const resolvedTopicMessages = !activeTopic
    ? EMPTY_MESSAGES
    : topicMessages.topicId === activeTopic.id
      ? topicMessages.items
      : (activeTopicCache?.items ?? EMPTY_MESSAGES);

  const resolvedTopicMessagesLoaded = !activeTopic
    ? false
    : topicMessages.topicId === activeTopic.id
      ? topicMessages.loaded
      : Boolean(activeTopicCache);

  const resolvedTopicMessagesLoadError = !activeTopic
    ? false
    : topicMessages.topicId === activeTopic.id
      ? Boolean(topicMessages.loadError)
      : false;

  const resolvedTopicMessagesAuthoritative = !activeTopic
    ? false
    : topicMessages.topicId === activeTopic.id
      ? Boolean(topicMessages.authoritative)
      : false;

  const resolvedTopicMessagesSyncEpoch = !activeTopic
    ? 0
    : topicMessages.topicId === activeTopic.id
      ? (topicMessages.syncEpoch ?? 0)
      : 0;

  const resolvedActiveAgents = !activeTopic
    ? EMPTY_STRING_LIST
    : topicActive.topicId === activeTopic.id
      ? topicActive.agents
      : activeTopic.activeAgentIds !== undefined
        ? activeTopic.activeAgentIds
        : activeTopic.status === "working"
          ? (activeTopicCache?.activeAgents ?? EMPTY_STRING_LIST)
          : EMPTY_STRING_LIST;

  const resolvedActiveAgentStates = !activeTopic
    ? EMPTY_ACTIVE_AGENT_STATES
    : topicActive.topicId === activeTopic.id
      ? topicActive.states
      : resolvedActiveAgents.length > 0
        ? (activeTopicCache?.activeAgentStates ?? EMPTY_ACTIVE_AGENT_STATES)
        : EMPTY_ACTIVE_AGENT_STATES;

  const resolvedHasMoreMessages = !activeTopic
    ? false
    : topicMessages.topicId === activeTopic.id
      ? topicMessages.hasMore
      : Boolean(activeTopicCache?.hasMore);

  const resolvedLoadingOlderMessages = !activeTopic
    ? false
    : topicMessages.topicId === activeTopic.id
      ? topicMessages.loadingOlder
      : false;

  return {
    resolvedTopicMessages,
    resolvedTopicMessagesLoaded,
    resolvedTopicMessagesLoadError,
    resolvedTopicMessagesAuthoritative,
    resolvedTopicMessagesSyncEpoch,
    resolvedHasMoreMessages,
    resolvedLoadingOlderMessages,
    resolvedActiveAgents,
    resolvedActiveAgentStates,
  };
}

function seedTopicStreamStateFromCache({
  topicId,
  topicCacheKey,
  syncEpoch,
  topics,
  externalTopic,
  setTopicMessages,
  setTopicActive,
  setTopicQueue,
}: {
  topicId: string;
  topicCacheKey: string;
  syncEpoch: number;
  topics: Topic[];
  externalTopic: Topic | null;
  setTopicMessages: React.Dispatch<React.SetStateAction<TopicMessagesState>>;
  setTopicActive: React.Dispatch<React.SetStateAction<TopicActiveState>>;
  setTopicQueue: React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>;
}): { items: Message[]; hasMore: boolean; loaded: boolean } {
  const cachedTopic = getCached<CachedTopicData>(topicCacheKey);
  const topicMeta =
    topics.find((t) => t.id === topicId) ??
    (externalTopic?.id === topicId ? externalTopic : null);
  const initialActiveAgents =
    topicMeta?.activeAgentIds !== undefined
      ? topicMeta.activeAgentIds
      : topicMeta?.status === "working"
        ? (cachedTopic?.activeAgents ?? [])
        : [];
  const initialActiveStates =
    initialActiveAgents.length > 0 ? (cachedTopic?.activeAgentStates ?? {}) : {};
  setTopicMessages((prev) =>
    prev.topicId === topicId
      ? prev.loadError
        ? { ...prev, loadError: false }
        : prev
      : cachedTopic
        ? {
            topicId,
            items: cachedTopic.items,
            loaded: true,
            loadError: false,
            authoritative: false,
            hasMore: Boolean(cachedTopic.hasMore),
            oldestSeq: cachedTopic.oldestSeq ?? minPositiveSeq(cachedTopic.items),
            loadingOlder: false,
            syncEpoch,
          }
        : {
            topicId,
            items: [],
            loaded: false,
            loadError: false,
            authoritative: false,
            hasMore: false,
            oldestSeq: 0,
            loadingOlder: false,
            syncEpoch,
          },
  );
  setTopicActive((prev) =>
    prev.topicId === topicId
      ? prev
      : { topicId, agents: initialActiveAgents, states: initialActiveStates },
  );
  setTopicQueue((prev) => (prev?.topicId === topicId ? prev : null));
  return cachedTopic
    ? { items: cachedTopic.items, hasMore: Boolean(cachedTopic.hasMore), loaded: true }
    : { items: [], hasMore: false, loaded: false };
}

function useTopicPagination(params: {
  activeTopicIdRef: React.RefObject<string | null>;
  topicMessagesRef: React.RefObject<TopicMessagesState>;
  paginationEpochRef: React.MutableRefObject<number>;
  paginationLockRef: React.MutableRefObject<{ topicId: string; token: number } | null>;
  updateBaselineRef: React.RefObject<((incoming: Message[], hasMore: boolean) => Message[]) | null>;
  setTopicMessages: React.Dispatch<React.SetStateAction<TopicMessagesState>>;
}) {
  const {
    activeTopicIdRef, topicMessagesRef, paginationEpochRef, paginationLockRef,
    updateBaselineRef, setTopicMessages,
  } = params;
  const paginationTokenRef = useRef(0);

  const runWithPaginationLock = useCallback(
    async <R,>(tid: string, busyFallback: R, task: (isStale: () => boolean) => Promise<R>): Promise<R> => {
      if (paginationLockRef.current?.topicId === tid) return busyFallback;
      const epoch = paginationEpochRef.current;
      const token = ++paginationTokenRef.current;
      paginationLockRef.current = { topicId: tid, token };
      const isStale = () =>
        activeTopicIdRef.current !== tid ||
        paginationEpochRef.current !== epoch ||
        paginationLockRef.current?.token !== token;
      setTopicMessages((prev) => (prev.topicId === tid ? { ...prev, loadingOlder: true } : prev));
      try {
        return await task(isStale);
      } finally {
        if (paginationLockRef.current?.token === token) paginationLockRef.current = null;
        if (activeTopicIdRef.current === tid && paginationEpochRef.current === epoch) {
          setTopicMessages((prev) => (prev.topicId === tid && prev.loadingOlder ? { ...prev, loadingOlder: false } : prev));
        }
      }
    },
    [activeTopicIdRef, paginationEpochRef, paginationLockRef, setTopicMessages],
  );

  const applyPrependedPage = useCallback(
    (tid: string, incoming: Message[], nextHasMore: boolean, resOldestSeq: number | undefined, loadingOlder: boolean) => {
      const accepted = updateBaselineRef.current ? updateBaselineRef.current(incoming, nextHasMore) : incoming;
      setTopicMessages((prev) => {
        if (prev.topicId !== tid) return prev;
        const prevOldest = minPositiveSeq(prev.items);
        const bounded = prevOldest > 0 ? accepted.filter((m) => m.seq > 0 && m.seq < prevOldest) : accepted;
        const merged = mergePrependedMessages(bounded, prev.items);
        return {
          ...prev,
          items: merged,
          hasMore: nextHasMore,
          oldestSeq: resOldestSeq ?? (minPositiveSeq(merged) || prev.oldestSeq),
          loadingOlder,
        };
      });
    },
    [setTopicMessages, updateBaselineRef],
  );

  const loadOlderMessages = useCallback(async () => {
    const st = topicMessagesRef.current;
    const tid = st.topicId;
    if (!tid || !st.loaded || !st.hasMore || st.oldestSeq <= 0) return;
    await runWithPaginationLock(tid, undefined, async (isStale) => {
      try {
        const res = await api.listMessages(tid, {
          limit: DESKTOP_MESSAGES_PAGE_LIMIT,
          beforeSeq: st.oldestSeq,
          steps: "summary",
        });
        if (!isStale()) applyPrependedPage(tid, res.messages, Boolean(res.hasMore), res.oldestSeq, false);
      } catch {
        // finally clears loadingOlder when still current
      }
    });
  }, [applyPrependedPage, runWithPaginationLock, topicMessagesRef]);

  const loadMessagesToSeq = useCallback(async (targetSeq: number) => {
    const { topicId: tid, items, oldestSeq, hasMore } = topicMessagesRef.current;
    if (!tid || tid !== activeTopicIdRef.current) return "stale";
    if (items.some((m) => m.seq === targetSeq)) return "found";
    if (!hasMore || oldestSeq <= targetSeq) return "missing";
    return runWithPaginationLock<SeqLoadResult>(tid, "stale", async (isStale) => {
      const res = await fetchMessagesToSeq({
        targetSeq,
        oldestSeq,
        hasMore,
        fetchPage: ({ afterSeq, beforeSeq, limit }) =>
          api.listMessages(tid, { afterSeq, beforeSeq, limit, steps: "summary" }),
        isStale,
      });
      if (isStale() || res.status === "stale") return "stale";
      if (res.messages.length) applyPrependedPage(tid, res.messages, res.hasMore, res.oldestSeq, false);
      return res.status;
    });
  }, [activeTopicIdRef, applyPrependedPage, runWithPaginationLock, topicMessagesRef]);
  const backfillToAnchor = useCallback(
    async (targetId: string): Promise<"found" | "exhausted" | "stale"> => {
      const tid = activeTopicIdRef.current;
      if (!tid || !targetId) return "stale";
      const cur = topicMessagesRef.current;
      if (cur.topicId !== tid || !cur.loaded) return "stale";
      if (cur.items.some((m) => m.id === targetId)) return "found";
      if (!cur.hasMore || cur.oldestSeq <= 0) return "exhausted";
      return runWithPaginationLock<"found" | "exhausted" | "stale">(tid, "stale", async (isStale) => {
        let beforeSeq = cur.oldestSeq;
        let hasMore = cur.hasMore;
        for (let page = 0; page < MAX_ANCHOR_BACKFILL_PAGES && hasMore && beforeSeq > 0; page += 1) {
          try {
            const res = await api.listMessages(tid, {
              limit: DESKTOP_MESSAGES_PAGE_LIMIT,
              beforeSeq,
              steps: "summary",
            });
            if (isStale()) return "stale";
            const nextHasMore = Boolean(res.hasMore);
            const nextOldest = res.oldestSeq ?? (minPositiveSeq(res.messages) || beforeSeq);
            const found = res.messages.some((m) => m.id === targetId);
            const stop = found || !nextHasMore || res.messages.length === 0 || nextOldest >= beforeSeq;
            hasMore = nextHasMore;
            beforeSeq = nextOldest;
            applyPrependedPage(tid, res.messages, nextHasMore, res.oldestSeq, !stop);
            if (found) return "found";
            if (stop) return "exhausted";
          } catch {
            return isStale() ? "stale" : "exhausted";
          }
        }
        return "exhausted";
      });
    },
    [activeTopicIdRef, applyPrependedPage, runWithPaginationLock, topicMessagesRef],
  );

  return { loadOlderMessages, loadMessagesToSeq, backfillToAnchor };
}

type LastReadSyncState = {
  topicId: string;
  seq: number;
  updatedAt: string;
  attempts: number;
};

function useAuthoritativeTopicRead(params: {
  activeViewedTopicId: string | null;
  activeTopic: Topic | null;
  topics: Topic[];
  topicMessages: TopicMessagesState;
  creatingNewTopicRef: React.RefObject<boolean>;
  manuallyUnreadTopicId?: string | null;
  lastReadSyncRef: React.MutableRefObject<LastReadSyncState | null>;
  markReadIfVisible: (topicId: string, upToSeq?: number) => Promise<boolean> | boolean | void;
}) {
  const {
    activeViewedTopicId, activeTopic, topics, topicMessages,
    creatingNewTopicRef, manuallyUnreadTopicId, lastReadSyncRef, markReadIfVisible,
  } = params;
  const inFlightReadRef = useRef<{ topicId: string; seq: number } | null>(null);

  const authoritativeReadState = useMemo(() => {
    if (!activeViewedTopicId) return null;
    if (topicMessages.topicId !== activeViewedTopicId || !topicMessages.authoritative) return null;
    let maxNonStreaming = 0;
    let maxIncoming = 0;
    for (const m of topicMessages.items) {
      if (m.status === "streaming" || m.seq <= 0) continue;
      if (m.seq > maxNonStreaming) maxNonStreaming = m.seq;
      if (m.channel !== "dm" && m.senderType !== "user" && m.seq > maxIncoming) maxIncoming = m.seq;
    }
    return { maxNonStreaming, maxIncoming };
  }, [activeViewedTopicId, topicMessages.topicId, topicMessages.authoritative, topicMessages.items]);

  useEffect(() => {
    if (!activeViewedTopicId || creatingNewTopicRef.current) return;
    const clearLastSync = () => {
      if (lastReadSyncRef.current?.topicId === activeViewedTopicId) lastReadSyncRef.current = null;
    };
    if (manuallyUnreadTopicId === activeViewedTopicId) {
      clearLastSync();
      return;
    }
    if (!authoritativeReadState) return;
    const targetSeq = authoritativeReadState.maxNonStreaming;
    // Never issue a watermark-less POST /read {} from automatic view sync.
    if (targetSeq <= 0) return;
    const viewedTopic =
      topics.find((t) => t.id === activeViewedTopicId) ??
      (activeTopic?.id === activeViewedTopicId ? activeTopic : undefined);
    if (!viewedTopic) return;
    const needsSync = topicNeedsReadSync(viewedTopic);
    const hasNewIncoming = authoritativeReadState.maxIncoming > (viewedTopic.lastReadSeq ?? 0);
    if (!needsSync && !hasNewIncoming) {
      clearLastSync();
      return;
    }
    const viewedUpdatedAt = viewedTopic.updatedAt || "";
    const prev = lastReadSyncRef.current;
    const sameSeqSynced = Boolean(prev && prev.topicId === activeViewedTopicId && prev.seq >= targetSeq);
    if (sameSeqSynced && (prev!.updatedAt === viewedUpdatedAt || prev!.attempts >= 2)) return;
    const inFlight = inFlightReadRef.current;
    if (inFlight && inFlight.topicId === activeViewedTopicId && inFlight.seq >= targetSeq) return;
    const req = { topicId: activeViewedTopicId, seq: targetSeq };
    inFlightReadRef.current = req;
    void Promise.resolve(markReadIfVisible(activeViewedTopicId, targetSeq)).then((ok) => {
      if (inFlightReadRef.current === req) inFlightReadRef.current = null;
      if (ok === false) return;
      const cur = lastReadSyncRef.current;
      if (!cur || cur.topicId !== activeViewedTopicId || cur.seq < targetSeq) {
        lastReadSyncRef.current = { topicId: activeViewedTopicId, seq: targetSeq, updatedAt: viewedUpdatedAt, attempts: 1 };
      } else if (cur.seq === targetSeq && cur.updatedAt !== viewedUpdatedAt) {
        lastReadSyncRef.current = { topicId: activeViewedTopicId, seq: targetSeq, updatedAt: viewedUpdatedAt, attempts: cur.attempts + 1 };
      }
    });
  }, [
    activeViewedTopicId, activeTopic, authoritativeReadState, creatingNewTopicRef,
    manuallyUnreadTopicId, lastReadSyncRef, markReadIfVisible, topics, topicMessages.syncEpoch,
  ]);
}

function createColdLoadRecovery(params: {
  topicId: string;
  initiallyLoaded: boolean;
  isCancelled: () => boolean;
  setTopicMessages: React.Dispatch<React.SetStateAction<TopicMessagesState>>;
}) {
  const { topicId, initiallyLoaded, isCancelled, setTopicMessages } = params;
  let loaded = initiallyLoaded;
  let retryAttempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clear = () => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };
  const schedule = (delayMs: number, fn: () => void) => {
    clear();
    timer = setTimeout(() => {
      timer = null;
      if (!isCancelled() && !loaded) fn();
    }, delayMs);
  };
  return {
    clear,
    resetRetries: () => {
      clear();
      retryAttempt = 0;
    },
    markLoaded: () => {
      loaded = true;
      clear();
    },
    armFallback: (fn: () => void) => {
      if (!loaded) schedule(COLD_SSE_READY_FALLBACK_MS, fn);
    },
    onError: (retryable: boolean, retryFn: () => void) => {
      if (isCancelled() || loaded) return;
      if (retryable && retryAttempt < COLD_SNAPSHOT_RETRY_DELAYS_MS.length) {
        schedule(COLD_SNAPSHOT_RETRY_DELAYS_MS[retryAttempt++], retryFn);
        return;
      }
      setTopicMessages((prev) =>
        prev.topicId === topicId && !prev.loaded && !prev.loadError ? { ...prev, loadError: true } : prev,
      );
    },
  };
}

export function useTopicStream(options: UseTopicStreamOptions) {
  const {
    activeTopic, activeTopicId, activeTopicIdRef, creatingNewTopicRef, topicsRef,
    externalTopicRef, activeViewedTopicId, manuallyUnreadTopicId, topics,
    setActiveTopicId, setLoginRequest, markReadIfVisible, refreshTopics, scheduleWorktreeRefresh,
    onTopicUpdated, removeKnownTopic, isInSocialSpace,
  } = options;
  const [topicMessages, setTopicMessages] = useState<TopicMessagesState>({
    topicId: null, items: [], loaded: false, authoritative: false, hasMore: false, oldestSeq: 0, loadingOlder: false, syncEpoch: 0,
  });
  const topicMessagesRef = useRef(topicMessages);
  topicMessagesRef.current = topicMessages;
  const paginationEpochRef = useRef(0);
  const paginationLockRef = useRef<{ topicId: string; token: number } | null>(null);
  const lastReadSyncRef = useRef<LastReadSyncState | null>(null);
  const [topicActive, setTopicActive] = useState<TopicActiveState>({
    topicId: null, agents: [], states: {},
  });
  const [topicQueue, setTopicQueueRaw] = useState<TopicQueueSnapshot | null>(null);
  const setTopicQueue = useCallback<React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>>(
    (next) => {
      setTopicQueueRaw((prev) => {
        const resolved = typeof next === "function" ? next(prev) : next;
        return mergeMonotonicTopicQueue(prev, resolved);
      });
    },
    [],
  );
  const [topicApprovals, setTopicApprovals] = useState<Approval[]>([]);
  const [fsReconnectTick, setFsReconnectTick] = useState(0);
  const [streamRetryTick, setStreamRetryTick] = useState(0);

  const promptedAuthMsgIdsRef = useRef<Set<string>>(new Set());
  const fsTreeListenerRef = useRef<((listing: TreeListing) => void) | null>(null);
  const syncMessagesSnapshotRef = useRef<(() => Promise<boolean>) | null>(null);
  const updateBaselineRef = useRef<((incoming: Message[], hasMore: boolean) => Message[]) | null>(null);
  const watchClientId = useMemo(
    () => (activeTopicId && streamRetryTick >= 0 ? makeWatchClientId() : ""),
    [activeTopicId, streamRetryTick],
  );
  const retryLoadMessages = useCallback(() => {
    setStreamRetryTick((n) => n + 1);
  }, []);

  const subscribeFSTree = useCallback((listener: (listing: TreeListing) => void) => {
    fsTreeListenerRef.current = listener;
    return () => {
      if (fsTreeListenerRef.current === listener) fsTreeListenerRef.current = null;
    };
  }, []);

  const { loadOlderMessages, loadMessagesToSeq, backfillToAnchor } = useTopicPagination({
    activeTopicIdRef, topicMessagesRef, paginationEpochRef, paginationLockRef, updateBaselineRef, setTopicMessages,
  });

  useEffect(() => {
    paginationEpochRef.current += 1;
    paginationLockRef.current = null;
    lastReadSyncRef.current = null;
    const initialSyncEpoch = paginationEpochRef.current;
    if (!activeTopicId) {
      setTopicMessages({
        topicId: null, items: [], loaded: false, loadError: false, authoritative: false, hasMore: false, oldestSeq: 0, loadingOlder: false, syncEpoch: initialSyncEpoch,
      });
      setTopicActive({ topicId: null, agents: [], states: {} });
      setTopicQueue(null);
      return;
    }
    const topicId = activeTopicId;
    let cancelled = false;
    let sseReadyOnce = false;
    let initialFallbackTried = false;
    const topicCacheKey = `${VIEW_CACHE_KEYS.topicMessagesPrefix}${topicId}`;
    const initialBaseline = seedTopicStreamStateFromCache({
      topicId, topicCacheKey, syncEpoch: initialSyncEpoch,
      topics: topicsRef.current, externalTopic: externalTopicRef.current,
      setTopicMessages, setTopicActive, setTopicQueue,
    });
    const cold = createColdLoadRecovery({
      topicId,
      initiallyLoaded: initialBaseline.loaded,
      isCancelled: () => cancelled,
      setTopicMessages,
    });

    const controller = createTopicStreamController({
      topicId, topicCacheKey, initialBaseline, isCancelled: () => cancelled,
      activeTopicIdRef, paginationEpochRef, paginationLockRef,
      setTopicMessages, setTopicActive, setTopicQueue, setTopicApprovals,
      onSnapshotLoaded: cold.markLoaded,
      onSnapshotError: ({ retryable }) =>
        cold.onError(retryable, () => void controller.syncMessagesSnapshot({ authoritative: sseReadyOnce })),
    });
    updateBaselineRef.current = controller.updateConfirmedBaseline;
    syncMessagesSnapshotRef.current = () =>
      controller.syncMessagesSnapshot({ authoritative: sseReadyOnce });

    cold.armFallback(() => {
      if (sseReadyOnce || initialFallbackTried) return;
      initialFallbackTried = true;
      void controller.syncMessagesSnapshot({ authoritative: false });
    });

    const unsub = subscribeTopicEvents(
      topicId,
      buildTopicEventHandlers({
        topicId, topicCacheKey, isCancelled: () => cancelled,
        onStreamReady: () => {
          if (cancelled) return;
          cold.resetRetries();
          sseReadyOnce = true;
          void controller.syncMessagesSnapshot({ authoritative: true });
        },
        onStreamReconnect: () => {
          if (cancelled) return;
          cold.resetRetries();
          sseReadyOnce = true;
          void controller.syncMessagesSnapshot({ authoritative: true, suspendAuthoritative: true });
          setFsReconnectTick((n) => n + 1);
        },
        onStreamResync: () => {
          if (!cancelled) {
            void controller.syncMessagesSnapshot({ authoritative: sseReadyOnce, suspendAuthoritative: true });
          }
        },
        onStreamError: () => {
          if (cancelled || sseReadyOnce || initialFallbackTried) return;
          cold.clear();
          initialFallbackTried = true;
          void controller.syncMessagesSnapshot({ authoritative: false });
        },
        dispatchStreamEvent: controller.dispatchStreamEvent,
        recordAgentStatus: controller.recordAgentStatus,
        creatingNewTopicRef, promptedAuthMsgIdsRef, fsTreeListenerRef,
        refreshTopics, scheduleWorktreeRefresh, onTopicUpdated, removeKnownTopic, isInSocialSpace,
        topicsRef, setActiveTopicId, setTopicActive, setTopicQueue, setLoginRequest,
      }),
      watchClientId,
    );
    return () => {
      cancelled = true;
      cold.clear();
      paginationEpochRef.current += 1;
      paginationLockRef.current = null;
      syncMessagesSnapshotRef.current = null;
      updateBaselineRef.current = null;
      controller.disposeStream();
      unsub();
    };
  }, [
    activeTopicId, watchClientId, streamRetryTick, refreshTopics, scheduleWorktreeRefresh,
    onTopicUpdated, removeKnownTopic, isInSocialSpace, activeTopicIdRef, creatingNewTopicRef, topicsRef, externalTopicRef,
    setActiveTopicId, setLoginRequest, setTopicQueue,
  ]);

  useAuthoritativeTopicRead({
    activeViewedTopicId, activeTopic, topics, topicMessages,
    creatingNewTopicRef, manuallyUnreadTopicId, lastReadSyncRef, markReadIfVisible,
  });

  const applySentResult = useCallback(
    (topicId: string, res: { message?: Message; queued?: boolean; queue?: TopicQueueSnapshot }) =>
      applySentMessageResult({
        topicId, res, activeTopicId: activeTopicIdRef.current, setTopicQueue, setTopicMessages,
      }),
    [activeTopicIdRef, setTopicQueue],
  );

  const refreshTopicSnapshot = useCallback(
    (topicId: string) =>
      refreshTopicMessagesAndQueue({
        topicId, pageLimit: DESKTOP_MESSAGES_PAGE_LIMIT, activeTopicIdRef,
        syncActiveMessages: syncMessagesSnapshotRef.current, setTopicQueue,
      }),
    [activeTopicIdRef, setTopicQueue],
  );

  return {
    topicQueue, setTopicQueue, applySentResult, refreshTopicSnapshot, retryLoadMessages,
    topicApprovals, fsReconnectTick, watchClientId, subscribeFSTree,
    loadOlderMessages, loadMessagesToSeq, backfillToAnchor,
    ...resolveTopicStreamView(activeTopic, topicMessages, topicActive),
  };
}
