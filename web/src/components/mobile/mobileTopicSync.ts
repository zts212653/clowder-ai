import type React from "react";
import { touchActiveAgentEvent } from "../../lib/agentSilence";
import {
  api,
  subscribeTopicEvents,
  type ActiveAgentState,
  type Approval,
  type Message,
  type Topic,
  type TopicQueueSnapshot,
  type Work,
} from "../../lib/api";
import { minPositiveSeq } from "../../lib/historyWindow";
import { isAutoReadableIncomingMessage, resolveTopicReadWatermarks } from "../../lib/inbox";
import {
  applyMobileAgentStatusChange,
  mergeMobileReconciledSnapshot,
  reconcileTopicActiveAgentsSnapshot,
  reconcileTopicApprovalsSnapshot,
  reconcileTopicQueueSnapshot,
  type MobileBufferedAgentEvent,
} from "../../lib/mobileSyncReconcile";
import { mergeTopicListByRead, mergeTopicSnapshot } from "../../lib/topicFilter";
import {
  applyTopicStreamEvent,
  reconcileTopicMessagesSnapshot,
  type TopicStreamEvent,
} from "../../lib/topicStream";
import {
  MOBILE_PAGE_LIMIT,
  TOPIC_CACHE_MAX,
  type CachedTopicView,
} from "./mobileTypes";

export interface PageMetaState {
  hasMore: boolean;
  oldestSeq: number;
  loadingOlder: boolean;
  messagesLoading: boolean;
  initialSyncPending: boolean;
}

export const EMPTY_PAGE_META: PageMetaState = {
  hasMore: false,
  oldestSeq: 0,
  loadingOlder: false,
  messagesLoading: false,
  initialSyncPending: false,
};

export interface TopicViewSetters {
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

export interface MobileTopicCacheStore {
  get: (key: string) => CachedTopicView | undefined;
  save: (key: string, view: CachedTopicView) => void;
  patch: (key: string, patch: Partial<CachedTopicView>) => void;
  saveMessages: (key: string, messages: Message[]) => void;
}

export interface MobileSyncActions {
  dispatchStreamEvent: (ev: TopicStreamEvent) => void;
  recordAgentEvent: (ev: MobileBufferedAgentEvent) => void;
  recordQueueUpdate: (q: TopicQueueSnapshot) => void;
  recordApprovalUpdate: (a: Approval) => void;
  markWorksDirty: () => void;
  syncTopicSnapshot: (preserveOlder: boolean) => void;
}

export function createMobileTopicCacheStore(
  cacheRef: React.MutableRefObject<Map<string, CachedTopicView>>,
  pageMetaRef: React.RefObject<PageMetaState>,
  cacheMetaRef: React.RefObject<Pick<CachedTopicView, "approvals" | "activeAgents" | "queue" | "works">>,
): MobileTopicCacheStore {
  const save = (key: string, view: CachedTopicView) => {
    const cache = cacheRef.current;
    cache.delete(key);
    cache.set(key, view);
    if (cache.size > TOPIC_CACHE_MAX) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey) cache.delete(oldestKey);
    }
  };
  const patch = (key: string, next: Partial<CachedTopicView>) => {
    const prev = cacheRef.current.get(key);
    if (prev) save(key, { ...prev, ...next });
  };
  const saveMessages = (key: string, messages: Message[]) => {
    if (!key) return;
    const prev = cacheRef.current.get(key);
    const meta = pageMetaRef.current;
    const oldestSeq = messages.length > 0 ? (minPositiveSeq(messages) || prev?.oldestSeq || meta.oldestSeq) : 0;
    save(key, { ...(prev ?? { ...cacheMetaRef.current, hasMore: meta.hasMore }), messages, oldestSeq });
  };
  return { get: (key) => cacheRef.current.get(key), save, patch, saveMessages };
}

export function restoreOrResetTopicView(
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
      initialSyncPending: Boolean(tid) && loadingIfEmpty,
    });
    return;
  }
  setters.setMessages([]);
  setters.setMessagesTopicId("");
  setters.setActiveAgents([]);
  setters.setActiveAgentStates({});
  setters.setTopicQueue(null);
  setters.setTopicWorks([]);
  setters.setPageMeta({
    ...EMPTY_PAGE_META,
    messagesLoading: loadingIfEmpty,
    initialSyncPending: Boolean(tid) && loadingIfEmpty,
  });
}

export function createTopicStreamHandlers(
  tid: string,
  cacheKey: string,
  isAlive: () => boolean,
  setters: TopicViewSetters,
  syncActions: MobileSyncActions,
  topicCache: MobileTopicCacheStore,
  refreshAllHostsInbox: () => Promise<void>,
): Parameters<typeof subscribeTopicEvents>[1] {
  const touchAgent = (agentId: string, timestamp: string | undefined, messageId: string) => {
    syncActions.recordAgentEvent({ type: "touch", agentId, timestamp, messageId });
    setters.setActiveAgentStates((prev) => touchActiveAgentEvent(prev, agentId, timestamp, messageId));
  };
  const markVisibleRead = (seq: number) => {
    if (seq <= 0) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    void api.markTopicRead(tid, seq).then((updated) => {
      if (isAlive() && updated?.id) {
        setters.setTopics((prev) => mergeTopicListByRead(prev, updated));
      }
    }).catch(() => {});
  };

  return {
    onReconnect: () => { if (isAlive()) syncActions.syncTopicSnapshot(true); },
    onResync: () => { if (isAlive()) syncActions.syncTopicSnapshot(true); },
    onMessageCreated: (m) => {
      setters.setMessagesTopicId(tid);
      syncActions.dispatchStreamEvent({ type: "message_created", message: m });
      if (isAutoReadableIncomingMessage(m)) {
        markVisibleRead(m.seq);
      }
    },
    onDelta: (d) => {
      syncActions.dispatchStreamEvent({ type: "delta", delta: d });
      touchAgent(d.agentId, d.timestamp, d.messageId);
    },
    onToolEvent: (ev) => {
      syncActions.dispatchStreamEvent({ type: "tool_event", data: ev });
      touchAgent(ev.agentId, ev.event.timestamp, ev.messageId);
    },
    onToolProgress: (ev) => {
      syncActions.dispatchStreamEvent({ type: "tool_progress", data: ev });
      touchAgent(ev.agentId, ev.timestamp, ev.messageId);
    },
    onMessageWorksUpdated: (d) => {
      syncActions.markWorksDirty();
      syncActions.dispatchStreamEvent({ type: "message_works_updated", data: d });
      void api.listWorks({ topicId: tid, limit: 30 }).then((r) => {
        if (!isAlive()) return;
        const works = r.works ?? [];
        setters.setTopicWorks(works);
        topicCache.patch(cacheKey, { works });
      }).catch(() => {});
    },
    onMessageUsageUpdated: (d) => syncActions.dispatchStreamEvent({ type: "message_usage_updated", data: d }),
    onMessageDone: (m) => {
      syncActions.dispatchStreamEvent({ type: "message_done", message: m });
      markVisibleRead(m.seq);
    },
    onMessageDeleted: ({ messageId }) => syncActions.dispatchStreamEvent({ type: "message_deleted", messageId }),
    onAgentStatus: (st) => {
      syncActions.recordAgentEvent({ type: "agent_status", status: st });
      setters.setActiveAgents((prev) => {
        const next = applyMobileAgentStatusChange(prev, {}, st).activeAgents;
        topicCache.patch(cacheKey, { activeAgents: next });
        return next;
      });
      setters.setActiveAgentStates((prev) => applyMobileAgentStatusChange([], prev, st).activeStates);
    },
    onQueueUpdated: (nextQueue) => {
      syncActions.recordQueueUpdate(nextQueue);
      setters.setTopicQueue((prev) => {
        const next = reconcileTopicQueueSnapshot(prev, nextQueue);
        topicCache.patch(cacheKey, { queue: next });
        return next;
      });
    },
    onTopicUpdated: (tp) =>
      setters.setTopics((prev) => prev.map((t) => (t.id === tp.id ? mergeTopicSnapshot(t, tp) : t))),
    onApprovalUpdated: (apr) => {
      syncActions.recordApprovalUpdate(apr);
      setters.setTopicApprovals((prev) => {
        const next = { ...prev, [apr.id]: apr };
        topicCache.patch(cacheKey, { approvals: next });
        return next;
      });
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
  return { token, events: [], agentEvents: [], latestQueue: null, approvals: [], worksDirty: false };
}

export function createMobileTopicSyncController(params: {
  tid: string;
  cacheKey: string;
  isAlive: () => boolean;
  messagesRef: React.RefObject<Message[]>;
  paginationEpochRef: React.MutableRefObject<number>;
  loadingOlderEpochRef: React.MutableRefObject<number | null>;
  setters: TopicViewSetters;
  topicCache: MobileTopicCacheStore;
  onSyncSuccess: () => void;
}): MobileSyncActions {
  const {
    tid, cacheKey, isAlive, messagesRef, paginationEpochRef, loadingOlderEpochRef,
    setters, topicCache, onSyncSuccess,
  } = params;
  let syncToken = 0;
  let activeSync: ActiveMobileTopicSync | null = createEmptyMobileSync(0);

  const dispatchStreamEvent = (ev: TopicStreamEvent) => {
    if (activeSync) activeSync.events.push(ev);
    setters.setMessages((prev) => {
      const next = applyTopicStreamEvent(prev, ev);
      if (next !== prev) topicCache.saveMessages(cacheKey, next);
      return next;
    });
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
          baselinePrev, tid, reconciledLatest, preserveOlder, rawMsgs, nextHasMore,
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
          topicCache.save(cacheKey, {
            messages: mergedList, approvals: aprMap, activeAgents: nextActive,
            queue: nextQueue, works: nextWorks, hasMore, oldestSeq,
          });
          return { hasMore, oldestSeq, loadingOlder: false, messagesLoading: false, initialSyncPending: false };
        });
        const lastSeq = resolveTopicReadWatermarks(reconciledLatest).maxNonStreaming;
        if (lastSeq > 0) void api.markTopicRead(tid, lastSeq).catch(() => {});
        onSyncSuccess();
      })
      .catch(() => {
        if (activeSync && activeSync.token === token) activeSync = null;
      })
      .finally(() => {
        if (isAlive() && syncToken === token) {
          setters.setPageMeta((prev) => ({ ...prev, messagesLoading: false, loadingOlder: false, initialSyncPending: false }));
        }
      });
  };

  return { dispatchStreamEvent, recordAgentEvent, recordQueueUpdate, recordApprovalUpdate, markWorksDirty, syncTopicSnapshot };
}

export function applyMobileSentMessageResult(params: {
  targetTopicId: string;
  targetCacheKey: string;
  res: { message?: Message; queued?: boolean; queue?: TopicQueueSnapshot };
  isCurrent: boolean;
  activeDispatch: ((ev: TopicStreamEvent) => void) | null;
  topicCache: MobileTopicCacheStore;
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  setMessagesTopicId: React.Dispatch<React.SetStateAction<string>>;
  setTopicQueue: React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>;
}): void {
  const {
    targetTopicId, targetCacheKey, res, isCurrent, activeDispatch,
    topicCache, setMessages, setMessagesTopicId, setTopicQueue,
  } = params;
  if (res.queue) {
    if (isCurrent) setTopicQueue(res.queue);
    if (targetCacheKey) topicCache.patch(targetCacheKey, { queue: res.queue });
  }
  if (res.queued || !res.message?.id || res.message.topicId !== targetTopicId) return;
  const ev: TopicStreamEvent = { type: "message_created", message: res.message };
  if (isCurrent) {
    setMessagesTopicId(targetTopicId);
    if (activeDispatch) {
      activeDispatch(ev);
      return;
    }
    setMessages((prev) => {
      const next = applyTopicStreamEvent(prev, ev);
      if (next !== prev) topicCache.saveMessages(targetCacheKey, next);
      return next;
    });
    return;
  }
  const prevCached = targetCacheKey ? topicCache.get(targetCacheKey) : undefined;
  if (!prevCached) return;
  const next = applyTopicStreamEvent(prevCached.messages, ev);
  if (next !== prevCached.messages) {
    topicCache.patch(targetCacheKey, { messages: next, oldestSeq: minPositiveSeq(next) || prevCached.oldestSeq });
  }
}
