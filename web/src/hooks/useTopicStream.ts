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
import { purgeDeletedTopicLocalCaches } from "./useTopicActions";
import {
  DESKTOP_MESSAGES_PAGE_LIMIT,
  maxPositiveSeq,
  mergePrependedMessages,
} from "../lib/historyWindow";
import { tr } from "../lib/i18n";
import { getTopicScrollSnapshot } from "../lib/scrollMemory";
import type { TopicStreamEvent } from "../lib/topicStream";
import type { StreamAgentTouch } from "../lib/topicStreamBatcher";
import {
  applySentMessageResult,
  mergeMonotonicTopicQueue,
  refreshTopicMessagesAndQueue,
  type CachedTopicData,
  type TopicMessagesState,
} from "./topicStreamEcho";
import {
  applyAgentStatusChange,
  createTopicStreamController,
  type SyncSnapshotResult,
  type TopicActiveState,
} from "./topicStreamController";
import { VIEW_CACHE_KEYS, getCached } from "../lib/viewCache";

const EMPTY_MESSAGES: Message[] = [];
const EMPTY_STRING_LIST: string[] = [];
const EMPTY_ACTIVE_AGENT_STATES: Record<string, ActiveAgentState> = {};
const MAX_ANCHOR_BACKFILL_PAGES = 10;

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
  topics: Topic[];
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
  setLoginRequest: React.Dispatch<React.SetStateAction<HarnessLoginRequest | null>>;
  markReadIfVisible: (topicId: string, upToSeq?: number) => void;
  refreshTopics: () => Promise<void>;
  scheduleWorktreeRefresh: (topicId: string | null) => void;
  onTopicUpdated: (updated: Topic) => void;
  removeKnownTopic: (topicId: string) => void;
}

interface TopicEventHandlersParams {
  topicId: string;
  topicCacheKey: string;
  isCancelled: () => boolean;
  syncAndRecover: (triggerFsReconnect: boolean) => void;
  dispatchStreamEvent: (ev: TopicStreamEvent, touch?: StreamAgentTouch) => void;
  recordAgentStatus: (st: Parameters<NonNullable<Parameters<typeof subscribeTopicEvents>[1]["onAgentStatus"]>>[0]) => void;
  recordQueueUpdate: (q: TopicQueueSnapshot) => void;
  creatingNewTopicRef: React.RefObject<boolean>;
  promptedAuthMsgIdsRef: React.RefObject<Set<string>>;
  fsTreeListenerRef: React.RefObject<((listing: TreeListing) => void) | null>;
  markReadIfVisible: (topicId: string, upToSeq?: number) => void;
  refreshTopics: () => Promise<void>;
  scheduleWorktreeRefresh: (topicId: string | null) => void;
  onTopicUpdated: (updated: Topic) => void;
  removeKnownTopic: (topicId: string) => void;
  topicsRef: React.RefObject<Topic[]>;
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
  setTopicActive: React.Dispatch<React.SetStateAction<TopicActiveState>>;
  setTopicQueue: React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>;
  setLoginRequest: React.Dispatch<React.SetStateAction<HarnessLoginRequest | null>>;
}

export function buildTopicMetaEventHandlers(params: TopicEventHandlersParams) {
  const {
    topicId, topicCacheKey, isCancelled, recordAgentStatus, recordQueueUpdate,
    creatingNewTopicRef, promptedAuthMsgIdsRef,
    fsTreeListenerRef, scheduleWorktreeRefresh, onTopicUpdated, removeKnownTopic, topicsRef,
    setActiveTopicId, setTopicActive, setTopicQueue, setLoginRequest,
  } = params;

  return {
    onTopicUpdated,
    onTopicDeleted: ({ topicId: deletedId }: { topicId: string }) => {
      purgeDeletedTopicLocalCaches(deletedId);
      removeKnownTopic(deletedId);
      setActiveTopicId((curr) =>
        curr === deletedId ? (topicsRef.current.find((t) => t.id !== deletedId)?.id ?? null) : curr,
      );
    },
    onAgentStatus: (st: Parameters<NonNullable<Parameters<typeof subscribeTopicEvents>[1]["onAgentStatus"]>>[0]) => {
      recordAgentStatus(st);
      setTopicActive((prev) => applyAgentStatusChange(prev, topicId, topicCacheKey, st));
      scheduleWorktreeRefresh(topicId);
    },
    onQueueUpdated: (q: TopicQueueSnapshot) => {
      if (!isCancelled() && q.topicId === topicId) {
        recordQueueUpdate(q);
        setTopicQueue(q);
      }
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
    topicId, isCancelled, syncAndRecover,
    dispatchStreamEvent, creatingNewTopicRef, markReadIfVisible, refreshTopics,
    scheduleWorktreeRefresh,
  } = params;

  return {
    onReady: () => {
      if (!isCancelled()) syncAndRecover(false);
    },
    onReconnect: () => {
      if (!isCancelled()) syncAndRecover(true);
    },
    onResync: () => {
      if (!isCancelled()) syncAndRecover(true);
    },
    onMessageCreated: (m) => {
      dispatchStreamEvent({ type: "message_created", message: m });
      if (!creatingNewTopicRef.current && m.senderType === "event" && m.channel !== "dm" && m.status === "complete") {
        markReadIfVisible(topicId, m.seq);
      }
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
      if (!creatingNewTopicRef.current && done.senderType === "agent" && done.channel !== "dm" && done.status === "complete") {
        markReadIfVisible(topicId, done.seq);
      }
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
    resolvedHasMoreMessages,
    resolvedLoadingOlderMessages,
    resolvedActiveAgents,
    resolvedActiveAgentStates,
  };
}

function seedTopicStreamStateFromCache({
  topicId,
  topicCacheKey,
  topics,
  externalTopic,
  setTopicMessages,
  setTopicActive,
  setTopicQueue,
}: {
  topicId: string;
  topicCacheKey: string;
  topics: Topic[];
  externalTopic: Topic | null;
  setTopicMessages: React.Dispatch<React.SetStateAction<TopicMessagesState>>;
  setTopicActive: React.Dispatch<React.SetStateAction<TopicActiveState>>;
  setTopicQueue: React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>;
}) {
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
      ? prev
      : cachedTopic
        ? {
            topicId,
            items: cachedTopic.items,
            loaded: true,
            hasMore: Boolean(cachedTopic.hasMore),
            oldestSeq: cachedTopic.oldestSeq ?? cachedTopic.items[0]?.seq ?? 0,
            loadingOlder: false,
          }
        : { topicId, items: [], loaded: false, hasMore: false, oldestSeq: 0, loadingOlder: false },
  );
  setTopicActive((prev) =>
    prev.topicId === topicId
      ? prev
      : { topicId, agents: initialActiveAgents, states: initialActiveStates },
  );
  setTopicQueue((prev) => (prev?.topicId === topicId ? prev : null));
}

export interface PaginationLock {
  topicId: string | null;
  token: number;
}

function acquirePaginationLock(ref: React.RefObject<PaginationLock>, topicId: string): number | null {
  if (ref.current.topicId === topicId) return null;
  const token = ref.current.token + 1;
  ref.current = { topicId, token };
  return token;
}

function releasePaginationLock(ref: React.RefObject<PaginationLock>, topicId: string, token: number): void {
  if (ref.current.topicId === topicId && ref.current.token === token) {
    ref.current = { topicId: null, token };
  }
}

export async function backfillToScrollAnchor(params: {
  topicId: string;
  initial: SyncSnapshotResult;
  isCancelled: () => boolean;
  activeTopicIdRef: React.RefObject<string | null>;
  loadingOlderTopicRef: React.RefObject<PaginationLock>;
  historyEpochRef: React.RefObject<number>;
  setTopicMessages: React.Dispatch<React.SetStateAction<TopicMessagesState>>;
}) {
  const {
    topicId,
    initial,
    isCancelled,
    activeTopicIdRef,
    loadingOlderTopicRef,
    historyEpochRef,
    setTopicMessages,
  } = params;
  const saved = getTopicScrollSnapshot(topicId);
  if (!saved || saved.atBottom || !saved.anchorId) return;
  if (initial.items.some((m) => m.id === saved.anchorId)) return;
  const lockToken = acquirePaginationLock(loadingOlderTopicRef, topicId);
  if (lockToken === null) return;
  let cursor = initial.oldestSeq;
  let hasMore = initial.hasMore;
  const epoch = historyEpochRef.current;
  setTopicMessages((prev) => (prev.topicId === topicId ? { ...prev, loadingOlder: true } : prev));
  try {
    for (let page = 0; page < MAX_ANCHOR_BACKFILL_PAGES && hasMore && cursor > 0; page += 1) {
      if (isCancelled() || activeTopicIdRef.current !== topicId || historyEpochRef.current !== epoch) return;
      const res = await api.listMessages(topicId, {
        limit: DESKTOP_MESSAGES_PAGE_LIMIT,
        beforeSeq: cursor,
        steps: "summary",
      });
      if (isCancelled() || activeTopicIdRef.current !== topicId || historyEpochRef.current !== epoch) return;
      hasMore = Boolean(res.hasMore);
      cursor = res.oldestSeq ?? res.messages[0]?.seq ?? 0;
      setTopicMessages((prev) => {
        if (prev.topicId !== topicId || historyEpochRef.current !== epoch) return prev;
        const merged = mergePrependedMessages(res.messages, prev.items);
        return {
          ...prev,
          items: merged,
          hasMore,
          oldestSeq: cursor || merged[0]?.seq || prev.oldestSeq,
          loadingOlder: true,
        };
      });
      if (res.messages.some((m) => m.id === saved.anchorId)) break;
    }
  } catch {
    // Keep partial backfilled pages and clear loadingOlder below.
  } finally {
    releasePaginationLock(loadingOlderTopicRef, topicId, lockToken);
    if (historyEpochRef.current === epoch) {
      setTopicMessages((prev) => (prev.topicId === topicId ? { ...prev, loadingOlder: false } : prev));
    }
  }
}

export async function fetchOlderTopicPage(params: {
  topicMessagesRef: React.RefObject<TopicMessagesState>;
  loadingOlderTopicRef: React.RefObject<PaginationLock>;
  activeTopicIdRef: React.RefObject<string | null>;
  historyEpochRef: React.RefObject<number>;
  setTopicMessages: React.Dispatch<React.SetStateAction<TopicMessagesState>>;
}) {
  const { topicMessagesRef, loadingOlderTopicRef, activeTopicIdRef, historyEpochRef, setTopicMessages } =
    params;
  const st = topicMessagesRef.current;
  const tid = st.topicId;
  if (!tid || !st.loaded || !st.hasMore || st.oldestSeq <= 0) return;
  const lockToken = acquirePaginationLock(loadingOlderTopicRef, tid);
  if (lockToken === null) return;
  const epoch = historyEpochRef.current;
  setTopicMessages((prev) => (prev.topicId === tid ? { ...prev, loadingOlder: true } : prev));
  try {
    const res = await api.listMessages(tid, {
      limit: DESKTOP_MESSAGES_PAGE_LIMIT,
      beforeSeq: st.oldestSeq,
      steps: "summary",
    });
    if (activeTopicIdRef.current !== tid || historyEpochRef.current !== epoch) return;
    const nextHasMore = Boolean(res.hasMore);
    setTopicMessages((prev) => {
      if (prev.topicId !== tid || historyEpochRef.current !== epoch) return prev;
      const merged = mergePrependedMessages(res.messages, prev.items);
      return {
        ...prev,
        items: merged,
        hasMore: nextHasMore,
        oldestSeq: res.oldestSeq ?? merged[0]?.seq ?? prev.oldestSeq,
        loadingOlder: false,
      };
    });
  } catch {
    if (historyEpochRef.current === epoch) {
      setTopicMessages((prev) => (prev.topicId === tid ? { ...prev, loadingOlder: false } : prev));
    }
  } finally {
    releasePaginationLock(loadingOlderTopicRef, tid, lockToken);
  }
}

export async function fetchAllTopicMessages(params: {
  topicMessagesRef: React.RefObject<TopicMessagesState>;
  loadingOlderTopicRef: React.RefObject<PaginationLock>;
  activeTopicIdRef: React.RefObject<string | null>;
  historyEpochRef: React.RefObject<number>;
  setTopicMessages: React.Dispatch<React.SetStateAction<TopicMessagesState>>;
}) {
  const { topicMessagesRef, loadingOlderTopicRef, activeTopicIdRef, historyEpochRef, setTopicMessages } =
    params;
  const tid = activeTopicIdRef.current;
  if (!tid) return;
  const st = topicMessagesRef.current;
  const cached = getCached<CachedTopicData>(`${VIEW_CACHE_KEYS.topicMessagesPrefix}${tid}`);
  const hasMore = st.topicId === tid ? st.hasMore : Boolean(cached?.hasMore);
  if (!hasMore) return;
  const lockToken = acquirePaginationLock(loadingOlderTopicRef, tid);
  if (lockToken === null) return;
  const epoch = historyEpochRef.current;
  setTopicMessages((prev) => (prev.topicId === tid ? { ...prev, loadingOlder: true } : prev));
  try {
    const res = await api.listMessages(tid, { steps: "summary" });
    if (activeTopicIdRef.current !== tid || historyEpochRef.current !== epoch) return;
    setTopicMessages((prev) => {
      if (historyEpochRef.current !== epoch) return prev;
      const baseItems = prev.topicId === tid ? prev.items : (cached?.items ?? []);
      const merged = mergePrependedMessages(res.messages, baseItems);
      return {
        topicId: tid,
        items: merged,
        loaded: true,
        hasMore: false,
        oldestSeq: merged[0]?.seq ?? 0,
        loadingOlder: false,
      };
    });
  } catch {
    if (historyEpochRef.current === epoch) {
      setTopicMessages((prev) => (prev.topicId === tid ? { ...prev, loadingOlder: false } : prev));
    }
  } finally {
    releasePaginationLock(loadingOlderTopicRef, tid, lockToken);
  }
}

export function useTopicStream(options: UseTopicStreamOptions) {
  const {
    activeTopic, activeTopicId, activeTopicIdRef, creatingNewTopicRef, topicsRef,
    externalTopicRef, activeViewedTopicId, topics,
    setActiveTopicId, setLoginRequest, markReadIfVisible, refreshTopics, scheduleWorktreeRefresh,
    onTopicUpdated, removeKnownTopic,
  } = options;
  const [topicMessages, setTopicMessages] = useState<TopicMessagesState>({
    topicId: null, items: [], loaded: false, hasMore: false, oldestSeq: 0, loadingOlder: false,
  });
  const topicMessagesRef = useRef(topicMessages);
  topicMessagesRef.current = topicMessages;
  const loadingOlderTopicRef = useRef<PaginationLock>({ topicId: null, token: 0 });
  const [topicActive, setTopicActive] = useState<TopicActiveState>({
    topicId: null, agents: [], states: {},
  });
  const [topicQueue, setTopicQueueRaw] = useState<TopicQueueSnapshot | null>(null);
  const [topicApprovals, setTopicApprovals] = useState<Approval[]>([]);
  const [fsReconnectTick, setFsReconnectTick] = useState(0);
  const historyEpochRef = useRef(0);

  const setTopicQueue = useCallback<React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>>(
    (next) => {
      setTopicQueueRaw((prev) => {
        const candidate = typeof next === "function" ? next(prev) : next;
        if (candidate === null) return null;
        return mergeMonotonicTopicQueue(prev, candidate, activeTopicIdRef.current);
      });
    },
    [activeTopicIdRef],
  );

  const promptedAuthMsgIdsRef = useRef<Set<string>>(new Set());
  const fsTreeListenerRef = useRef<((listing: TreeListing) => void) | null>(null);
  const syncMessagesSnapshotRef = useRef<(() => Promise<boolean>) | null>(null);
  const watchClientId = useMemo(() => (activeTopicId ? makeWatchClientId() : ""), [activeTopicId]);

  const subscribeFSTree = useCallback((listener: (listing: TreeListing) => void) => {
    fsTreeListenerRef.current = listener;
    return () => {
      if (fsTreeListenerRef.current === listener) fsTreeListenerRef.current = null;
    };
  }, []);

  const loadOlderMessages = useCallback(
    () =>
      fetchOlderTopicPage({
        topicMessagesRef,
        loadingOlderTopicRef,
        activeTopicIdRef,
        historyEpochRef,
        setTopicMessages,
      }),
    [activeTopicIdRef],
  );

  const ensureAllMessagesLoaded = useCallback(
    () =>
      fetchAllTopicMessages({
        topicMessagesRef,
        loadingOlderTopicRef,
        activeTopicIdRef,
        historyEpochRef,
        setTopicMessages,
      }),
    [activeTopicIdRef],
  );

  useEffect(() => {
    if (!activeTopicId) {
      setTopicMessages({ topicId: null, items: [], loaded: false, hasMore: false, oldestSeq: 0, loadingOlder: false });
      setTopicActive({ topicId: null, agents: [], states: {} });
      setTopicQueue(null);
      return;
    }
    const topicId = activeTopicId;
    let cancelled = false;
    const topicCacheKey = `${VIEW_CACHE_KEYS.topicMessagesPrefix}${topicId}`;
    seedTopicStreamStateFromCache({
      topicId, topicCacheKey, topics: topicsRef.current, externalTopic: externalTopicRef.current,
      setTopicMessages, setTopicActive, setTopicQueue,
    });

    const { syncMessagesSnapshot, dispatchStreamEvent, recordAgentStatus, recordQueueUpdate, disposeStream } =
      createTopicStreamController({
        topicId, topicCacheKey, isCancelled: () => cancelled, activeTopicIdRef,
        getBaselineState: () => topicMessagesRef.current,
        onSnapshotReplaced: () => { historyEpochRef.current += 1; },
        setTopicMessages, setTopicActive, setTopicQueue, setTopicApprovals,
      });

    const syncAndRecover = (triggerFsReconnect: boolean) => {
      void syncMessagesSnapshot().then((res) => {
        if (cancelled || !res.ok) return;
        void backfillToScrollAnchor({
          topicId, initial: res, isCancelled: () => cancelled,
          activeTopicIdRef, loadingOlderTopicRef, historyEpochRef, setTopicMessages,
        });
        if (!creatingNewTopicRef.current && res.maxSeq > 0) markReadIfVisible(topicId, res.maxSeq);
      });
      if (triggerFsReconnect) setFsReconnectTick((n) => n + 1);
    };

    const activeSyncFn = async () => (await syncMessagesSnapshot()).ok;
    syncMessagesSnapshotRef.current = activeSyncFn;

    const unsub = subscribeTopicEvents(
      topicId,
      buildTopicEventHandlers({
        topicId, topicCacheKey, isCancelled: () => cancelled,
        syncAndRecover, dispatchStreamEvent, recordAgentStatus, recordQueueUpdate,
        creatingNewTopicRef, promptedAuthMsgIdsRef, fsTreeListenerRef,
        markReadIfVisible, refreshTopics, scheduleWorktreeRefresh, onTopicUpdated, removeKnownTopic,
        topicsRef, setActiveTopicId, setTopicActive, setTopicQueue, setLoginRequest,
      }),
      watchClientId,
    );
    return () => {
      cancelled = true;
      historyEpochRef.current += 1;
      if (loadingOlderTopicRef.current.topicId === topicId) {
        loadingOlderTopicRef.current = { topicId: null, token: loadingOlderTopicRef.current.token + 1 };
      }
      if (syncMessagesSnapshotRef.current === activeSyncFn) syncMessagesSnapshotRef.current = null;
      disposeStream();
      unsub();
    };
  }, [
    activeTopicId, watchClientId, markReadIfVisible, refreshTopics, scheduleWorktreeRefresh,
    onTopicUpdated, removeKnownTopic, activeTopicIdRef, creatingNewTopicRef, topicsRef, externalTopicRef,
    setActiveTopicId, setLoginRequest, setTopicQueue,
  ]);

  const activeViewedTopicNeedsReadSync = useMemo(() => {
    if (!activeViewedTopicId) return false;
    return topicNeedsReadSync(topics.find((t) => t.id === activeViewedTopicId));
  }, [activeViewedTopicId, topics]);

  useEffect(() => {
    if (!activeViewedTopicId || !activeViewedTopicNeedsReadSync) return;
    if (topicMessages.topicId !== activeViewedTopicId || !topicMessages.loaded) return;
    const maxSeq = maxPositiveSeq(topicMessages.items);
    if (maxSeq > 0) markReadIfVisible(activeViewedTopicId, maxSeq);
  }, [activeViewedTopicId, activeViewedTopicNeedsReadSync, topicMessages, markReadIfVisible]);

  const applySentResult = useCallback(
    (topicId: string, res: { message?: Message; queued?: boolean; queue?: TopicQueueSnapshot }) =>
      applySentMessageResult({
        topicId,
        res,
        activeTopicId: activeTopicIdRef.current,
        setTopicQueue,
        setTopicMessages,
      }),
    [activeTopicIdRef, setTopicQueue],
  );

  const refreshTopicSnapshot = useCallback(
    (topicId: string) =>
      refreshTopicMessagesAndQueue({
        topicId,
        pageLimit: DESKTOP_MESSAGES_PAGE_LIMIT,
        activeTopicIdRef,
        syncActiveMessages: syncMessagesSnapshotRef.current,
        setTopicQueue,
      }),
    [activeTopicIdRef, setTopicQueue],
  );

  return {
    topicQueue, setTopicQueue, applySentResult, refreshTopicSnapshot, topicApprovals, fsReconnectTick, watchClientId, subscribeFSTree,
    loadOlderMessages, ensureAllMessagesLoaded,
    ...resolveTopicStreamView(activeTopic, topicMessages, topicActive),
  };
}
