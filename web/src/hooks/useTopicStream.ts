import { dshAuthHint } from "../lib/dshAuth";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HarnessLoginRequest } from "../ui/HarnessLoginModal";
import { touchActiveAgentEvent } from "../lib/agentSilence";
import {
  api,
  isFriendTopic,
  isGroupTopic,
  subscribeTopicEvents,
  type ActiveAgentState,
  type Approval,
  type Message,
  type Topic,
  type TopicQueueSnapshot,
  type TreeListing,
} from "../lib/api";
import { purgeDeletedTopicLocalCaches } from "./useTopicActions";
import {
  DESKTOP_MESSAGES_PAGE_LIMIT,
  mergePrependedMessages,
  reconcilePagedSnapshot,
} from "../lib/historyWindow";
import { tr } from "../lib/i18n";
import { isTopicSnapshotStale, mergeTopicSnapshot, upsertActiveTopic } from "../lib/topicFilter";
import {
  applyTopicStreamEvent,
  reconcileTopicMessagesSnapshot,
  stabilizeReconciledMessages,
  type TopicStreamEvent,
} from "../lib/topicStream";
import {
  createTopicStreamBatcher,
  type StreamAgentTouch,
} from "../lib/topicStreamBatcher";
import { VIEW_CACHE_KEYS, getCached, setCached } from "../lib/viewCache";

const EMPTY_MESSAGES: Message[] = [];
const EMPTY_STRING_LIST: string[] = [];
const EMPTY_ACTIVE_AGENT_STATES: Record<string, ActiveAgentState> = {};
const TOPIC_CACHE_MAX_ENTRIES = 5;
const TOPIC_CACHE_MAX_ITEMS = 60;

function trimCachedTopicItems(items: Message[]): Message[] {
  return items.length > TOPIC_CACHE_MAX_ITEMS
    ? items.slice(items.length - TOPIC_CACHE_MAX_ITEMS)
    : items;
}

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
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  setExternalTopic: React.Dispatch<React.SetStateAction<Topic | null>>;
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
  setLoginRequest: React.Dispatch<React.SetStateAction<HarnessLoginRequest | null>>;
  markReadIfVisible: (topicId: string, upToSeq?: number) => void;
  refreshTopics: () => Promise<void>;
  scheduleWorktreeRefresh: (topicId: string | null) => void;
}

interface CachedTopicData {
  items: Message[];
  activeAgents: string[];
  activeAgentStates?: Record<string, ActiveAgentState>;
  hasMore?: boolean;
  oldestSeq?: number;
}

interface TopicActiveState {
  topicId: string | null;
  agents: string[];
  states: Record<string, ActiveAgentState>;
}

interface TopicMessagesState {
  topicId: string | null;
  items: Message[];
  loaded: boolean;
  hasMore: boolean;
  oldestSeq: number;
  loadingOlder: boolean;
}

function buildCachedTopicSnapshot(
  items: Message[],
  hasMore: boolean,
  activeAgents: string[],
  activeAgentStates?: Record<string, ActiveAgentState>,
): CachedTopicData {
  const trimmed = trimCachedTopicItems(items);
  const trimmedHasMore = hasMore || trimmed.length < items.length;
  return {
    items: trimmed,
    activeAgents,
    activeAgentStates,
    hasMore: trimmedHasMore,
    oldestSeq: trimmed[0]?.seq ?? 0,
  };
}

function applyAgentStatusChange(
  prev: TopicActiveState,
  topicId: string,
  topicCacheKey: string,
  st: Parameters<NonNullable<Parameters<typeof subscribeTopicEvents>[1]["onAgentStatus"]>>[0],
): TopicActiveState {
  const baseAgents = prev.topicId === topicId ? prev.agents : [];
  const baseStates = prev.topicId === topicId ? prev.states : {};
  const set = new Set(baseAgents);
  if (st.status === "working") set.add(st.agentId);
  else set.delete(st.agentId);
  const nextAgents = Array.from(set);

  let nextStates = baseStates;
  if (st.status !== "working") {
    if (st.agentId in baseStates) {
      nextStates = { ...baseStates };
      delete nextStates[st.agentId];
    }
  } else {
    const cur = baseStates[st.agentId];
    nextStates = {
      ...baseStates,
      [st.agentId]: {
        agentId: st.agentId,
        messageId: st.messageId ?? cur?.messageId,
        activity: cur?.activity,
        startedAt: st.startedAt ?? cur?.startedAt,
        lastEventAt: st.lastEventAt ?? cur?.lastEventAt,
      },
    };
  }

  const prevCached = getCached<CachedTopicData>(topicCacheKey);
  if (prevCached) {
    setCached(
      topicCacheKey,
      buildCachedTopicSnapshot(
        prevCached.items,
        Boolean(prevCached.hasMore),
        nextAgents,
        nextStates,
      ),
      { bucketPrefix: VIEW_CACHE_KEYS.topicMessagesPrefix, maxBucketEntries: TOPIC_CACHE_MAX_ENTRIES },
    );
  }
  return { topicId, agents: nextAgents, states: nextStates };
}

function applyBatchedTopicStreamFlush(params: {
  topicId: string;
  topicCacheKey: string;
  isCancelled: () => boolean;
  setTopicMessages: React.Dispatch<React.SetStateAction<TopicMessagesState>>;
  setTopicActive: React.Dispatch<React.SetStateAction<TopicActiveState>>;
  events: TopicStreamEvent[];
  touches: StreamAgentTouch[];
}) {
  const { topicId, topicCacheKey, isCancelled, setTopicMessages, setTopicActive, events, touches } =
    params;
  if (isCancelled()) return;
  if (events.length > 0) {
    setTopicMessages((prev) => {
      if (prev.topicId !== topicId) return prev;
      let nextItems = prev.items;
      for (const ev of events) {
        nextItems = applyTopicStreamEvent(nextItems, ev);
      }
      if (nextItems === prev.items) return prev;
      const nextOldestSeq = nextItems[0]?.seq ?? prev.oldestSeq;
      if (prev.loaded) {
        const prevCached = getCached<CachedTopicData>(topicCacheKey);
        setCached(
          topicCacheKey,
          buildCachedTopicSnapshot(
            nextItems,
            prev.hasMore,
            prevCached?.activeAgents ?? [],
            prevCached?.activeAgentStates,
          ),
          { bucketPrefix: VIEW_CACHE_KEYS.topicMessagesPrefix, maxBucketEntries: TOPIC_CACHE_MAX_ENTRIES },
        );
      }
      return { ...prev, items: nextItems, oldestSeq: nextOldestSeq };
    });
  }
  if (touches.length > 0) {
    setTopicActive((prev) => {
      if (prev.topicId !== topicId) return prev;
      let nextStates = prev.states;
      for (const t of touches) {
        nextStates = touchActiveAgentEvent(nextStates, t.agentId, t.timestamp, t.messageId);
      }
      return nextStates === prev.states ? prev : { ...prev, states: nextStates };
    });
  }
}

function isSameActiveState(
  prev: TopicActiveState,
  topicId: string,
  agents: string[],
  states: Record<string, ActiveAgentState>,
): boolean {
  if (prev.topicId !== topicId || prev.agents.length !== agents.length) return false;
  for (let i = 0; i < agents.length; i += 1) {
    if (prev.agents[i] !== agents[i]) return false;
  }
  const prevKeys = Object.keys(prev.states);
  const nextKeys = Object.keys(states);
  if (prevKeys.length !== nextKeys.length) return false;
  for (const k of nextKeys) {
    const a = prev.states[k];
    const b = states[k];
    if (
      !a ||
      a.messageId !== b.messageId ||
      a.activity !== b.activity ||
      a.startedAt !== b.startedAt ||
      a.lastEventAt !== b.lastEventAt
    ) {
      return false;
    }
  }
  return true;
}

function createTopicStreamController(params: {
  topicId: string;
  topicCacheKey: string;
  isCancelled: () => boolean;
  activeTopicIdRef: React.RefObject<string | null>;
  setTopicMessages: React.Dispatch<React.SetStateAction<TopicMessagesState>>;
  setTopicActive: React.Dispatch<React.SetStateAction<TopicActiveState>>;
  setTopicQueue: React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>;
  setTopicApprovals: React.Dispatch<React.SetStateAction<Approval[]>>;
}) {
  const {
    topicId, topicCacheKey, isCancelled, activeTopicIdRef,
    setTopicMessages, setTopicActive, setTopicQueue, setTopicApprovals,
  } = params;
  let syncToken = 0;
  let activeSync: { token: number; events: TopicStreamEvent[] } | null = { token: 0, events: [] };

  const batcher = createTopicStreamBatcher({
    onFlush: (events, touches) =>
      applyBatchedTopicStreamFlush({
        topicId, topicCacheKey, isCancelled, setTopicMessages, setTopicActive, events, touches,
      }),
  });

  const syncMessagesSnapshot = async (): Promise<boolean> => {
    batcher.flush();
    const token = ++syncToken;
    const priorEvents = activeSync && activeSync.token === 0 ? activeSync.events : [];
    activeSync = { token, events: priorEvents };
    try {
      const msgRes = await api.listMessages(topicId, {
        limit: DESKTOP_MESSAGES_PAGE_LIMIT,
        steps: "summary",
      });
      if (isCancelled() || activeTopicIdRef.current !== topicId || token !== syncToken) {
        return false;
      }
      const buffered = activeSync && activeSync.token === token ? activeSync.events : [];
      if (activeSync && activeSync.token === token) {
        activeSync = null;
        batcher.clearPending();
      }
      const latestItems = reconcileTopicMessagesSnapshot(msgRes.messages, buffered);
      const latestHasMore = Boolean(msgRes.hasMore);
      const nextStates = msgRes.activeAgentStates ?? {};
      setTopicMessages((prev) => {
        const sameTopic = prev.topicId === topicId;
        const merged =
          sameTopic && prev.items.length > 0
            ? reconcilePagedSnapshot(prev.items, prev.hasMore, latestItems, latestHasMore)
            : {
                items: latestItems,
                hasMore: latestHasMore,
                oldestSeq: msgRes.oldestSeq ?? latestItems[0]?.seq ?? 0,
              };
        const stabilizedItems = sameTopic
          ? stabilizeReconciledMessages(prev.items, merged.items)
          : merged.items;
        setCached(
          topicCacheKey,
          buildCachedTopicSnapshot(stabilizedItems, merged.hasMore, msgRes.activeAgents, nextStates),
          { bucketPrefix: VIEW_CACHE_KEYS.topicMessagesPrefix, maxBucketEntries: TOPIC_CACHE_MAX_ENTRIES },
        );
        if (
          sameTopic &&
          prev.loaded &&
          !prev.loadingOlder &&
          prev.items === stabilizedItems &&
          prev.hasMore === merged.hasMore &&
          prev.oldestSeq === merged.oldestSeq
        ) {
          return prev;
        }
        return {
          topicId,
          items: stabilizedItems,
          loaded: true,
          hasMore: merged.hasMore,
          oldestSeq: merged.oldestSeq,
          loadingOlder: false,
        };
      });
      setTopicActive((prev) =>
        isSameActiveState(prev, topicId, msgRes.activeAgents, nextStates)
          ? prev
          : { topicId, agents: msgRes.activeAgents, states: nextStates },
      );
      if (msgRes.queue) {
        const nextQueue = msgRes.queue;
        setTopicQueue((prev) =>
          prev &&
          prev.topicId === nextQueue.topicId &&
          prev.revision === nextQueue.revision &&
          prev.paused === nextQueue.paused &&
          (prev.pauseReason ?? "") === (nextQueue.pauseReason ?? "") &&
          prev.items.length === nextQueue.items.length
            ? prev
            : nextQueue,
        );
      }
      if (latestHasMore || latestItems.some((m) => Boolean(m.approvalId))) {
        void api
          .listApprovals({ topicId })
          .then((res) => {
            if (!isCancelled() && activeTopicIdRef.current === topicId) {
              const nextApprovals = res.approvals ?? [];
              setTopicApprovals((prev) =>
                prev.length === 0 && nextApprovals.length === 0 ? prev : nextApprovals,
              );
            }
          })
          .catch(() => {});
      } else {
        setTopicApprovals((prev) => (prev.length === 0 ? prev : []));
      }
      return true;
    } catch {
      if (activeSync && activeSync.token === token) activeSync = null;
      return false;
    }
  };

  const dispatchStreamEvent = (ev: TopicStreamEvent, touch?: StreamAgentTouch) => {
    if (activeSync) activeSync.events.push(ev);
    batcher.enqueue(ev, touch);
  };

  return { syncMessagesSnapshot, dispatchStreamEvent, disposeStream: () => batcher.dispose() };
}

interface TopicEventHandlersParams {
  topicId: string;
  topicCacheKey: string;
  isCancelled: () => boolean;
  syncMessagesSnapshot: () => Promise<boolean>;
  dispatchStreamEvent: (ev: TopicStreamEvent, touch?: StreamAgentTouch) => void;
  creatingNewTopicRef: React.RefObject<boolean>;
  promptedAuthMsgIdsRef: React.RefObject<Set<string>>;
  fsTreeListenerRef: React.RefObject<((listing: TreeListing) => void) | null>;
  markReadIfVisible: (topicId: string, upToSeq?: number) => void;
  refreshTopics: () => Promise<void>;
  scheduleWorktreeRefresh: (topicId: string | null) => void;
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  setExternalTopic: React.Dispatch<React.SetStateAction<Topic | null>>;
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
  setTopicActive: React.Dispatch<React.SetStateAction<TopicActiveState>>;
  setTopicQueue: React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>;
  setFsReconnectTick: React.Dispatch<React.SetStateAction<number>>;
  setLoginRequest: React.Dispatch<React.SetStateAction<HarnessLoginRequest | null>>;
}

function buildTopicMetaEventHandlers(params: TopicEventHandlersParams) {
  const {
    topicId, topicCacheKey, isCancelled, creatingNewTopicRef, promptedAuthMsgIdsRef,
    fsTreeListenerRef, scheduleWorktreeRefresh, setTopics, setExternalTopic,
    setActiveTopicId, setTopicActive, setTopicQueue, setLoginRequest,
  } = params;

  return {
    onTopicUpdated: (updated: Topic) => {
      if (updated.archived) {
        setTopics((prev) => prev.filter((t) => t.id !== updated.id || isTopicSnapshotStale(t, updated)));
        setExternalTopic((prev) => (prev?.id === updated.id ? mergeTopicSnapshot(prev, updated) : prev));
      } else {
        setTopics((prev) => upsertActiveTopic(prev, updated));
        setExternalTopic((prev) => (prev?.id === updated.id && !isTopicSnapshotStale(prev, updated) ? null : prev));
      }
    },
    onTopicDeleted: ({ topicId: deletedId }: { topicId: string }) => {
      purgeDeletedTopicLocalCaches(deletedId);
      setTopics((prev) => {
        const next = prev.filter((t) => t.id !== deletedId);
        setActiveTopicId((curr) => (curr === deletedId ? next[0]?.id ?? null : curr));
        return next;
      });
      setExternalTopic((prev) => (prev?.id === deletedId ? null : prev));
    },
    onAgentStatus: (st: Parameters<NonNullable<Parameters<typeof subscribeTopicEvents>[1]["onAgentStatus"]>>[0]) => {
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
    topicId, isCancelled, syncMessagesSnapshot,
    dispatchStreamEvent, creatingNewTopicRef, markReadIfVisible, refreshTopics,
    scheduleWorktreeRefresh, setFsReconnectTick,
  } = params;

  return {
    onReconnect: () => {
      if (!isCancelled()) {
        void syncMessagesSnapshot();
        setFsReconnectTick((n) => n + 1);
      }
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

export function useTopicStream(options: UseTopicStreamOptions) {
  const {
    activeTopic, activeTopicId, activeTopicIdRef, creatingNewTopicRef, topicsRef,
    externalTopicRef, activeViewedTopicId, topics, setTopics, setExternalTopic,
    setActiveTopicId, setLoginRequest, markReadIfVisible, refreshTopics, scheduleWorktreeRefresh,
  } = options;
  const [topicMessages, setTopicMessages] = useState<TopicMessagesState>({
    topicId: null, items: [], loaded: false, hasMore: false, oldestSeq: 0, loadingOlder: false,
  });
  const topicMessagesRef = useRef(topicMessages);
  topicMessagesRef.current = topicMessages;
  const loadingOlderTopicRef = useRef<string | null>(null);
  const [topicActive, setTopicActive] = useState<TopicActiveState>({
    topicId: null, agents: [], states: {},
  });
  const [topicQueue, setTopicQueue] = useState<TopicQueueSnapshot | null>(null);
  const [topicApprovals, setTopicApprovals] = useState<Approval[]>([]);
  const [fsReconnectTick, setFsReconnectTick] = useState(0);

  const promptedAuthMsgIdsRef = useRef<Set<string>>(new Set());
  const fsTreeListenerRef = useRef<((listing: TreeListing) => void) | null>(null);
  const watchClientId = useMemo(() => (activeTopicId ? makeWatchClientId() : ""), [activeTopicId]);

  const subscribeFSTree = useCallback((listener: (listing: TreeListing) => void) => {
    fsTreeListenerRef.current = listener;
    return () => {
      if (fsTreeListenerRef.current === listener) fsTreeListenerRef.current = null;
    };
  }, []);

  const loadOlderMessages = useCallback(async () => {
    const st = topicMessagesRef.current;
    const tid = st.topicId;
    if (!tid || !st.loaded || !st.hasMore || st.oldestSeq <= 0 || loadingOlderTopicRef.current === tid) {
      return;
    }
    loadingOlderTopicRef.current = tid;
    setTopicMessages((prev) => (prev.topicId === tid ? { ...prev, loadingOlder: true } : prev));
    try {
      const res = await api.listMessages(tid, {
        limit: DESKTOP_MESSAGES_PAGE_LIMIT,
        beforeSeq: st.oldestSeq,
        steps: "summary",
      });
      if (activeTopicIdRef.current !== tid) return;
      const nextHasMore = Boolean(res.hasMore);
      setTopicMessages((prev) => {
        if (prev.topicId !== tid) return prev;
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
      setTopicMessages((prev) => (prev.topicId === tid ? { ...prev, loadingOlder: false } : prev));
    } finally {
      if (loadingOlderTopicRef.current === tid) loadingOlderTopicRef.current = null;
    }
  }, [activeTopicIdRef]);

  const ensureAllMessagesLoaded = useCallback(async () => {
    const tid = activeTopicIdRef.current;
    if (!tid || loadingOlderTopicRef.current === tid) return;
    const st = topicMessagesRef.current;
    const cached = getCached<CachedTopicData>(`${VIEW_CACHE_KEYS.topicMessagesPrefix}${tid}`);
    const hasMore = st.topicId === tid ? st.hasMore : Boolean(cached?.hasMore);
    if (!hasMore) return;
    loadingOlderTopicRef.current = tid;
    setTopicMessages((prev) => (prev.topicId === tid ? { ...prev, loadingOlder: true } : prev));
    try {
      const res = await api.listMessages(tid, { steps: "summary" });
      if (activeTopicIdRef.current !== tid) return;
      setTopicMessages((prev) => {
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
      setTopicMessages((prev) => (prev.topicId === tid ? { ...prev, loadingOlder: false } : prev));
    } finally {
      if (loadingOlderTopicRef.current === tid) loadingOlderTopicRef.current = null;
    }
  }, [activeTopicIdRef]);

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

    const { syncMessagesSnapshot, dispatchStreamEvent, disposeStream } = createTopicStreamController({
      topicId, topicCacheKey, isCancelled: () => cancelled, activeTopicIdRef,
      setTopicMessages, setTopicActive, setTopicQueue, setTopicApprovals,
    });
    const fetchAndMarkRead = () => {
      void syncMessagesSnapshot().then((ok) => {
        if (!cancelled && ok && !creatingNewTopicRef.current) markReadIfVisible(topicId);
      });
    };

    const unsub = subscribeTopicEvents(
      topicId,
      buildTopicEventHandlers({
        topicId, topicCacheKey, isCancelled: () => cancelled,
        syncMessagesSnapshot, dispatchStreamEvent,
        creatingNewTopicRef, promptedAuthMsgIdsRef, fsTreeListenerRef,
        markReadIfVisible, refreshTopics, scheduleWorktreeRefresh,
        setTopics, setExternalTopic, setActiveTopicId, setTopicActive,
        setTopicQueue, setFsReconnectTick, setLoginRequest,
      }),
      watchClientId,
    );
    // Start snapshot fetch in parallel with SSE subscription instead of waiting for SSE ready.
    fetchAndMarkRead();
    return () => {
      cancelled = true;
      disposeStream();
      unsub();
    };
  }, [
    activeTopicId, watchClientId, markReadIfVisible, refreshTopics, scheduleWorktreeRefresh,
    activeTopicIdRef, creatingNewTopicRef, topicsRef, externalTopicRef,
    setTopics, setExternalTopic, setActiveTopicId, setLoginRequest,
  ]);

  const activeViewedTopicNeedsReadSync = useMemo(() => {
    if (!activeViewedTopicId) return false;
    const tp = topics.find((t) => t.id === activeViewedTopicId);
    if (!tp) return false;
    if ((tp.unreadCount ?? 0) > 0) return true;
    return (
      (isGroupTopic(tp) || isFriendTopic(tp)) &&
      (tp.status === "needs_reply" || tp.status === "error" || Boolean((tp.needsReplyNote ?? "").trim()))
    );
  }, [activeViewedTopicId, topics]);

  useEffect(() => {
    if (!activeViewedTopicId || !activeViewedTopicNeedsReadSync) return;
    markReadIfVisible(activeViewedTopicId);
  }, [activeViewedTopicId, activeViewedTopicNeedsReadSync, markReadIfVisible]);

  return {
    topicQueue, setTopicQueue, topicApprovals, fsReconnectTick, watchClientId, subscribeFSTree,
    loadOlderMessages, ensureAllMessagesLoaded,
    ...resolveTopicStreamView(activeTopic, topicMessages, topicActive),
  };
}
