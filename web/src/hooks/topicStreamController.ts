import { touchActiveAgentEvent } from "../lib/agentSilence.ts";
import {
  api,
  type ActiveAgentState,
  type Approval,
  type Message,
  type TopicQueueSnapshot,
} from "../lib/api.ts";
import {
  DESKTOP_MESSAGES_PAGE_LIMIT,
  maxPositiveSeq,
  reconcilePagedSnapshot,
} from "../lib/historyWindow.ts";
import {
  applyMobileAgentStatusChange,
  reconcileTopicActiveAgentsSnapshot,
  type MobileBufferedAgentEvent,
} from "../lib/mobileSyncReconcile.ts";
import {
  applyTopicStreamEvent,
  reconcileTopicMessagesSnapshot,
  stabilizeReconciledMessages,
  type TopicStreamEvent,
} from "../lib/topicStream.ts";
import {
  createTopicStreamBatcher,
  type StreamAgentTouch,
} from "../lib/topicStreamBatcher.ts";
import { VIEW_CACHE_KEYS, getCached, setCached } from "../lib/viewCache.ts";
import {
  buildCachedTopicSnapshot,
  mergeMonotonicTopicQueue,
  type CachedTopicData,
  type TopicMessagesState,
} from "./topicStreamEcho.ts";

export const TOPIC_CACHE_MAX_ENTRIES = 5;

export interface TopicActiveState {
  topicId: string | null;
  agents: string[];
  states: Record<string, ActiveAgentState>;
}

export interface SyncSnapshotResult {
  ok: boolean;
  maxSeq: number;
  replaced: boolean;
  hasMore: boolean;
  oldestSeq: number;
  items: Message[];
}

const FAILED_SYNC_RESULT: SyncSnapshotResult = {
  ok: false,
  maxSeq: 0,
  replaced: false,
  hasMore: false,
  oldestSeq: 0,
  items: [],
};

export function applyAgentStatusChange(
  prev: TopicActiveState,
  topicId: string,
  topicCacheKey: string,
  st: Extract<MobileBufferedAgentEvent, { type: "agent_status" }>["status"],
): TopicActiveState {
  const baseAgents = prev.topicId === topicId ? prev.agents : [];
  const baseStates = prev.topicId === topicId ? prev.states : {};
  const next = applyMobileAgentStatusChange(baseAgents, baseStates, st);

  const prevCached = getCached<CachedTopicData>(topicCacheKey);
  if (prevCached) {
    setCached(
      topicCacheKey,
      buildCachedTopicSnapshot(
        prevCached.items,
        Boolean(prevCached.hasMore),
        next.activeAgents,
        next.activeStates,
      ),
      { bucketPrefix: VIEW_CACHE_KEYS.topicMessagesPrefix, maxBucketEntries: TOPIC_CACHE_MAX_ENTRIES },
    );
  }
  return { topicId, agents: next.activeAgents, states: next.activeStates };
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

export function isSameActiveState(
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

interface ActiveSyncBuffer {
  token: number;
  events: TopicStreamEvent[];
  agentEvents: MobileBufferedAgentEvent[];
  latestQueue: TopicQueueSnapshot | null;
}

function commitSyncedSnapshot(params: {
  topicId: string;
  topicCacheKey: string;
  token: number;
  isStale: () => boolean;
  merged: ReturnType<typeof reconcilePagedSnapshot<Message>>;
  activeAgents: string[];
  activeStates: Record<string, ActiveAgentState>;
  incomingQueue: TopicQueueSnapshot | null;
  setTopicMessages: React.Dispatch<React.SetStateAction<TopicMessagesState>>;
  setTopicActive: React.Dispatch<React.SetStateAction<TopicActiveState>>;
  setTopicQueue: React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>;
  setTopicApprovals: React.Dispatch<React.SetStateAction<Approval[]>>;
}): SyncSnapshotResult {
  const {
    topicId,
    topicCacheKey,
    isStale,
    merged,
    activeAgents,
    activeStates,
    incomingQueue,
    setTopicMessages,
    setTopicActive,
    setTopicQueue,
    setTopicApprovals,
  } = params;

  setTopicMessages((prev) => {
    const sameTopic = prev.topicId === topicId;
    const stabilizedItems = sameTopic
      ? stabilizeReconciledMessages(prev.items, merged.items)
      : merged.items;
    setCached(
      topicCacheKey,
      buildCachedTopicSnapshot(stabilizedItems, merged.hasMore, activeAgents, activeStates),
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
    isSameActiveState(prev, topicId, activeAgents, activeStates)
      ? prev
      : { topicId, agents: activeAgents, states: activeStates },
  );
  if (incomingQueue) {
    setTopicQueue((prev) => mergeMonotonicTopicQueue(prev, incomingQueue, topicId));
  }
  if (merged.hasMore || merged.items.some((m) => Boolean(m.approvalId))) {
    void api
      .listApprovals({ topicId })
      .then((res) => {
        if (!isStale()) {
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
  return {
    ok: true,
    maxSeq: maxPositiveSeq(merged.items),
    replaced: merged.replaced,
    hasMore: merged.hasMore,
    oldestSeq: merged.oldestSeq,
    items: merged.items,
  };
}

export function createTopicStreamController(params: {
  topicId: string;
  topicCacheKey: string;
  isCancelled: () => boolean;
  activeTopicIdRef: React.RefObject<string | null>;
  getBaselineState: () => TopicMessagesState;
  onSnapshotReplaced?: () => void;
  setTopicMessages: React.Dispatch<React.SetStateAction<TopicMessagesState>>;
  setTopicActive: React.Dispatch<React.SetStateAction<TopicActiveState>>;
  setTopicQueue: React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>;
  setTopicApprovals: React.Dispatch<React.SetStateAction<Approval[]>>;
}) {
  const {
    topicId,
    topicCacheKey,
    isCancelled,
    activeTopicIdRef,
    getBaselineState,
    onSnapshotReplaced,
    setTopicMessages,
    setTopicActive,
    setTopicQueue,
    setTopicApprovals,
  } = params;
  let syncToken = 0;
  let activeSync: ActiveSyncBuffer | null = {
    token: 0,
    events: [],
    agentEvents: [],
    latestQueue: null,
  };

  const batcher = createTopicStreamBatcher({
    onFlush: (events, touches) =>
      applyBatchedTopicStreamFlush({
        topicId,
        topicCacheKey,
        isCancelled,
        setTopicMessages,
        setTopicActive,
        events,
        touches,
      }),
  });

  const syncMessagesSnapshot = async (): Promise<SyncSnapshotResult> => {
    batcher.flush();
    const token = ++syncToken;
    const prior = activeSync;
    activeSync = {
      token,
      events: prior ? [...prior.events] : [],
      agentEvents: prior ? [...prior.agentEvents] : [],
      latestQueue: prior?.latestQueue ?? null,
    };
    const baseline = getBaselineState();
    const baselineItems = baseline.topicId === topicId ? baseline.items : [];
    const baselineHasMore = baseline.topicId === topicId ? baseline.hasMore : false;
    const isStale = () =>
      isCancelled() || activeTopicIdRef.current !== topicId || token !== syncToken;

    try {
      const msgRes = await api.listMessages(topicId, {
        limit: DESKTOP_MESSAGES_PAGE_LIMIT,
        steps: "summary",
      });
      if (isStale()) return FAILED_SYNC_RESULT;
      const captured = activeSync && activeSync.token === token ? activeSync : null;
      if (captured) {
        activeSync = null;
        batcher.clearPending();
      }
      const latestItems = reconcileTopicMessagesSnapshot(msgRes.messages, captured?.events ?? []);
      const merged = reconcilePagedSnapshot(
        baselineItems,
        baselineHasMore,
        latestItems,
        Boolean(msgRes.hasMore),
        {
          rawSnapshot: msgRes.messages,
          latestOldestSeq: msgRes.oldestSeq,
          preserveOlder: baselineItems.length > 0,
        },
      );
      if (merged.replaced) onSnapshotReplaced?.();

      const reconciledActive = reconcileTopicActiveAgentsSnapshot(
        msgRes.activeAgents,
        msgRes.activeAgentStates ?? {},
        captured?.agentEvents ?? [],
      );
      return commitSyncedSnapshot({
        topicId,
        topicCacheKey,
        token,
        isStale,
        merged,
        activeAgents: reconciledActive.activeAgents,
        activeStates: reconciledActive.activeStates,
        incomingQueue: mergeMonotonicTopicQueue(
          msgRes.queue ?? null,
          captured?.latestQueue ?? null,
          topicId,
        ),
        setTopicMessages,
        setTopicActive,
        setTopicQueue,
        setTopicApprovals,
      });
    } catch {
      if (activeSync && activeSync.token === token) activeSync = null;
      return FAILED_SYNC_RESULT;
    }
  };

  const dispatchStreamEvent = (ev: TopicStreamEvent, touch?: StreamAgentTouch) => {
    if (activeSync) {
      activeSync.events.push(ev);
      if (touch) {
        activeSync.agentEvents.push({
          type: "touch",
          agentId: touch.agentId,
          timestamp: touch.timestamp,
          messageId: touch.messageId,
        });
      }
    }
    batcher.enqueue(ev, touch);
  };

  const recordAgentStatus = (
    st: Extract<MobileBufferedAgentEvent, { type: "agent_status" }>["status"],
  ) => {
    if (activeSync) activeSync.agentEvents.push({ type: "agent_status", status: st });
  };

  const recordQueueUpdate = (q: TopicQueueSnapshot) => {
    if (activeSync && q.topicId === topicId) {
      activeSync.latestQueue = mergeMonotonicTopicQueue(activeSync.latestQueue, q, topicId);
    }
  };

  return {
    syncMessagesSnapshot,
    dispatchStreamEvent,
    recordAgentStatus,
    recordQueueUpdate,
    disposeStream: () => batcher.dispose(),
  };
}
