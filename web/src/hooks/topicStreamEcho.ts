import { touchActiveAgentEvent } from "../lib/agentSilence";
import {
  ApiError,
  api,
  type ActiveAgentState,
  type Approval,
  type Attachment,
  type DeliveryMode,
  type Message,
  type MessageQuote,
  type TopicQueueSnapshot,
  type subscribeTopicEvents,
} from "../lib/api";
import {
  DESKTOP_MESSAGES_PAGE_LIMIT,
  maxPositiveSeq,
  mergePrependedMessages,
  minPositiveSeq,
  reconcilePagedSnapshot,
} from "../lib/historyWindow";
import {
  buildOptimisticScopeKey,
  sendOptimisticMessage,
} from "../lib/optimisticMessages";
import { relayClient } from "../lib/relayClient";
import { toast } from "../lib/toast";
import {
  applyMobileAgentStatusChange,
  reconcileTopicActiveAgentsSnapshot,
  type MobileBufferedAgentEvent,
} from "../lib/mobileSyncReconcile";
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

export interface TopicMessagesState {
  topicId: string | null;
  items: Message[];
  loaded: boolean;
  loadError?: boolean;
  authoritative?: boolean;
  hasMore: boolean;
  oldestSeq: number;
  loadingOlder: boolean;
  syncEpoch?: number;
}

export const SNAPSHOT_FETCH_TIMEOUT_MS = 15_000;
export const COLD_SSE_READY_FALLBACK_MS = 1200;

export function buildCoreTopicMessageHandlers(params: {
  dispatchStreamEvent: (ev: TopicStreamEvent, touch?: StreamAgentTouch) => void;
  onAfterMessageCreated?: (m: Message) => void;
  onAfterMessageDone?: (done: Message) => void;
}): Partial<Parameters<typeof subscribeTopicEvents>[1]> {
  const { dispatchStreamEvent, onAfterMessageCreated, onAfterMessageDone } = params;
  return {
    onMessageCreated: (m) => {
      dispatchStreamEvent({ type: "message_created", message: m });
      onAfterMessageCreated?.(m);
    },
    onDelta: (d) =>
      dispatchStreamEvent(
        { type: "delta", delta: d },
        { agentId: d.agentId, timestamp: d.timestamp, messageId: d.messageId },
      ),
    onToolEvent: (d) =>
      dispatchStreamEvent(
        { type: "tool_event", data: d },
        { agentId: d.agentId, timestamp: d.event.timestamp, messageId: d.messageId },
      ),
    onToolProgress: (d) =>
      dispatchStreamEvent(
        { type: "tool_progress", data: d },
        { agentId: d.agentId, timestamp: d.timestamp, messageId: d.messageId },
      ),
    onMessageWorksUpdated: ({ messageId, workRefs }) =>
      dispatchStreamEvent({ type: "message_works_updated", data: { messageId, workRefs } }),
    onMessageUsageUpdated: ({ messageId, usage }) =>
      dispatchStreamEvent({ type: "message_usage_updated", data: { messageId, usage } }),
    onMessageDone: (done) => {
      dispatchStreamEvent({ type: "message_done", message: done });
      onAfterMessageDone?.(done);
    },
    onMessageDeleted: ({ messageId }) =>
      dispatchStreamEvent({ type: "message_deleted", messageId }),
  };
}

export async function postTopicMessageWithOptimistic(params: {
  topicId: string;
  activeTopicIdRef: React.RefObject<string | null>;
  resolvedMessagesRef: React.RefObject<readonly Message[]>;
  senderName: string;
  content: string;
  attachmentIds: string[];
  delivery?: DeliveryMode;
  quote?: MessageQuote;
  attachments?: Attachment[];
  onSettled: (res: { message?: Message; queued?: boolean; queue?: TopicQueueSnapshot }) => void;
}): Promise<void> {
  const {
    topicId, activeTopicIdRef, resolvedMessagesRef, senderName,
    content, attachmentIds, delivery, quote, attachments, onSettled,
  } = params;
  if (delivery === "queue") {
    onSettled(await api.postMessage(topicId, content, { attachmentIds, quote, delivery }));
    return;
  }
  const targetHostId = relayClient.getActiveHostId();
  const scopeKey = buildOptimisticScopeKey(targetHostId, topicId);
  const getConfirmed = () =>
    activeTopicIdRef.current === topicId && relayClient.getActiveHostId() === targetHostId
      ? resolvedMessagesRef.current
      : [];
  const afterMaxSeq = maxPositiveSeq(getConfirmed());
  sendOptimisticMessage({
    scopeKey,
    topicId,
    afterMaxSeq,
    getCurrentMaxSeq: () => maxPositiveSeq(getConfirmed()),
    getConfirmedMessages: getConfirmed,
    verifyUnsent: async () =>
      (await api.listMessages(topicId, { compact: true, afterSeq: afterMaxSeq, limit: 20 })).messages ?? [],
    senderName,
    content,
    attachments,
    attachmentIds,
    delivery,
    quote,
    post: () => api.postMessage(topicId, content, { attachmentIds, quote, delivery }),
    onSettled,
    onSavedError: (err) => toast.error(err.message),
    onFailure: (msg) => toast.error(msg),
  });
}

function isRetryableSnapshotError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.status === 0 || err.status === 408 || err.status === 429 || err.status >= 500;
  }
  return true;
}

export interface TopicActiveState {
  topicId: string | null;
  agents: string[];
  states: Record<string, ActiveAgentState>;
}

export interface CachedTopicData {
  items: Message[];
  activeAgents: string[];
  activeAgentStates?: Record<string, ActiveAgentState>;
  hasMore?: boolean;
  oldestSeq?: number;
}

const TOPIC_CACHE_MAX_ENTRIES = 5;
const TOPIC_CACHE_MAX_ITEMS = 60;

export function buildCachedTopicSnapshot(
  items: Message[],
  hasMore: boolean,
  activeAgents: string[],
  activeAgentStates?: Record<string, ActiveAgentState>,
): CachedTopicData {
  const trimmed =
    items.length > TOPIC_CACHE_MAX_ITEMS
      ? items.slice(items.length - TOPIC_CACHE_MAX_ITEMS)
      : items;
  return {
    items: trimmed,
    activeAgents,
    activeAgentStates,
    hasMore: hasMore || trimmed.length < items.length,
    oldestSeq: minPositiveSeq(trimmed),
  };
}

export function applyPostMessageEcho(
  prev: TopicMessagesState,
  topicId: string,
  res: { message?: Message; queued?: boolean },
): TopicMessagesState {
  if (res.queued || !res.message?.id || res.message.topicId !== topicId || prev.topicId !== topicId) return prev;
  const nextItems = applyTopicStreamEvent(prev.items, {
    type: "message_created",
    message: res.message,
  });
  if (nextItems === prev.items) return prev;
  return { ...prev, items: nextItems, oldestSeq: minPositiveSeq(nextItems) || prev.oldestSeq };
}

export function applySentMessageResult(params: {
  topicId: string;
  res: { message?: Message; queued?: boolean; queue?: TopicQueueSnapshot };
  activeTopicId: string | null;
  setTopicQueue: React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>;
  setTopicMessages: React.Dispatch<React.SetStateAction<TopicMessagesState>>;
}): void {
  const { topicId, res, activeTopicId, setTopicQueue, setTopicMessages } = params;
  if (res.queue && activeTopicId === topicId) setTopicQueue(res.queue);
  if (res.queued || !res.message?.id || res.message.topicId !== topicId) return;
  const msg = res.message;
  const topicCacheKey = `${VIEW_CACHE_KEYS.topicMessagesPrefix}${topicId}`;
  const writeCache = (items: Message[], hasMore: boolean) => {
    const prevCached = getCached<CachedTopicData>(topicCacheKey);
    setCached(
      topicCacheKey,
      buildCachedTopicSnapshot(items, hasMore, prevCached?.activeAgents ?? [], prevCached?.activeAgentStates),
      { bucketPrefix: VIEW_CACHE_KEYS.topicMessagesPrefix, maxBucketEntries: TOPIC_CACHE_MAX_ENTRIES },
    );
  };
  if (activeTopicId === topicId) {
    setTopicMessages((prev) => {
      const next = applyPostMessageEcho(prev, topicId, res);
      if (next !== prev && prev.loaded) writeCache(next.items, prev.hasMore);
      return next;
    });
    return;
  }
  const prevCached = getCached<CachedTopicData>(topicCacheKey);
  if (!prevCached) return;
  const nextItems = applyTopicStreamEvent(prevCached.items, { type: "message_created", message: msg });
  if (nextItems !== prevCached.items) writeCache(nextItems, Boolean(prevCached.hasMore));
}

export async function refreshTopicMessagesAndQueue(params: {
  topicId: string;
  pageLimit: number;
  activeTopicIdRef: React.RefObject<string | null>;
  syncActiveMessages: (() => Promise<boolean>) | null;
  setTopicQueue: React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>;
}): Promise<boolean> {
  const { topicId, pageLimit, activeTopicIdRef, syncActiveMessages, setTopicQueue } = params;
  if (!topicId) return false;
  const messagesPromise =
    activeTopicIdRef.current === topicId && syncActiveMessages
      ? syncActiveMessages()
      : api.listMessages(topicId, { limit: pageLimit, steps: "summary" }).then(() => true);
  const queuePromise = api.getTopicQueue(topicId).then((queue) => {
    if (activeTopicIdRef.current === topicId) setTopicQueue(queue);
    return true;
  });
  const [msgRes, queueRes] = await Promise.allSettled([messagesPromise, queuePromise]);
  return (
    msgRes.status === "fulfilled" &&
    msgRes.value &&
    queueRes.status === "fulfilled" &&
    queueRes.value
  );
}

export type TopicAgentStatusEvent = Parameters<
  NonNullable<Parameters<typeof subscribeTopicEvents>[1]["onAgentStatus"]>
>[0];

export function applyAgentStatusChange(
  prev: TopicActiveState,
  topicId: string,
  topicCacheKey: string,
  st: TopicAgentStatusEvent,
): TopicActiveState {
  const baseAgents = prev.topicId === topicId ? prev.agents : [];
  const baseStates = prev.topicId === topicId ? prev.states : {};
  const { activeAgents: nextAgents, activeStates: nextStates } = applyMobileAgentStatusChange(
    baseAgents,
    baseStates,
    st,
  );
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
  onStableItemsUpdated?: (items: Message[], hasMore: boolean) => void;
  setTopicMessages: React.Dispatch<React.SetStateAction<TopicMessagesState>>;
  setTopicActive: React.Dispatch<React.SetStateAction<TopicActiveState>>;
  events: TopicStreamEvent[];
  touches: StreamAgentTouch[];
}) {
  const {
    topicId, topicCacheKey, isCancelled, onStableItemsUpdated,
    setTopicMessages, setTopicActive, events, touches,
  } = params;
  if (isCancelled()) return;
  if (events.length > 0) {
    setTopicMessages((prev) => {
      if (prev.topicId !== topicId) return prev;
      let nextItems = prev.items;
      for (const ev of events) nextItems = applyTopicStreamEvent(nextItems, ev);
      if (nextItems === prev.items) return prev;
      const nextOldestSeq = minPositiveSeq(nextItems) || prev.oldestSeq;
      onStableItemsUpdated?.(nextItems, prev.hasMore);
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

interface ActiveDesktopSync {
  request?: AbortController;
  events: TopicStreamEvent[];
  agentEvents: MobileBufferedAgentEvent[];
}

function beginDesktopSync(previous: ActiveDesktopSync | null) {
  // Only the first snapshot inherits events buffered before SSE readiness.
  const initial = previous?.request ? null : previous;
  previous?.request?.abort();
  return {
    request: new AbortController(),
    events: initial?.events ?? [],
    agentEvents: initial?.agentEvents ?? [],
  };
}

function prependConfirmedHistory(
  baseline: { items: Message[]; hasMore: boolean },
  incoming: Message[],
  hasMore: boolean,
  activeEvents: TopicStreamEvent[] | undefined,
): { baseline: { items: Message[]; hasMore: boolean }; accepted: Message[] } {
  const curOldest = minPositiveSeq(baseline.items);
  const deletedIds = new Set(
    (activeEvents ?? [])
      .filter((e): e is Extract<TopicStreamEvent, { type: "message_deleted" }> => e.type === "message_deleted")
      .map((e) => e.messageId),
  );
  const accepted = incoming.filter(
    (m) => m.seq > 0 && (curOldest === 0 || m.seq < curOldest) && !deletedIds.has(m.id),
  );
  if (accepted.length > 0) {
    return { baseline: { items: mergePrependedMessages(accepted, baseline.items), hasMore }, accepted };
  }
  return { baseline: hasMore ? baseline : { items: baseline.items, hasMore: false }, accepted };
}

function syncTopicApprovals(params: {
  topicId: string;
  shouldFetch: boolean;
  isCancelled: () => boolean;
  activeTopicIdRef: React.RefObject<string | null>;
  setTopicApprovals: React.Dispatch<React.SetStateAction<Approval[]>>;
}): void {
  const { topicId, shouldFetch, isCancelled, activeTopicIdRef, setTopicApprovals } = params;
  if (!shouldFetch) {
    setTopicApprovals((prev) => (prev.length === 0 ? prev : []));
    return;
  }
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
}

export function createTopicStreamController(params: {
  topicId: string;
  topicCacheKey: string;
  initialBaseline: { items: Message[]; hasMore: boolean };
  isCancelled: () => boolean;
  activeTopicIdRef: React.RefObject<string | null>;
  paginationEpochRef: React.MutableRefObject<number>;
  paginationLockRef: React.MutableRefObject<{ topicId: string; token: number } | null>;
  setTopicMessages: React.Dispatch<React.SetStateAction<TopicMessagesState>>;
  setTopicActive: React.Dispatch<React.SetStateAction<TopicActiveState>>;
  setTopicQueue: React.Dispatch<React.SetStateAction<TopicQueueSnapshot | null>>;
  setTopicApprovals: React.Dispatch<React.SetStateAction<Approval[]>>;
  onSnapshotLoaded?: () => void;
  onSnapshotError?: (info: { retryable: boolean }) => void;
}) {
  const {
    topicId, topicCacheKey, initialBaseline, isCancelled, activeTopicIdRef,
    paginationEpochRef, paginationLockRef,
    setTopicMessages, setTopicActive, setTopicQueue, setTopicApprovals,
    onSnapshotLoaded, onSnapshotError,
  } = params;
  let activeSync: ActiveDesktopSync | null = { events: [], agentEvents: [] };
  // Confirmed continuous window for next snapshot overlap checks; never polluted by mid-sync SSE events.
  let confirmedBaseline = { items: initialBaseline.items, hasMore: initialBaseline.hasMore };

  const batcher = createTopicStreamBatcher({
    onFlush: (events, touches) =>
      applyBatchedTopicStreamFlush({
        topicId,
        topicCacheKey,
        isCancelled,
        onStableItemsUpdated: (items, hasMore) => {
          if (!activeSync) confirmedBaseline = { items, hasMore };
        },
        setTopicMessages,
        setTopicActive,
        events,
        touches,
      }),
  });

  const syncMessagesSnapshot = async (opts?: {
    authoritative?: boolean;
    suspendAuthoritative?: boolean;
  }): Promise<boolean> => {
    const markAuthoritative = opts?.authoritative !== false;
    const suspendAuthoritative = Boolean(opts?.suspendAuthoritative);
    batcher.flush();
    if (suspendAuthoritative) {
      setTopicMessages((prev) =>
        prev.topicId === topicId && prev.authoritative ? { ...prev, authoritative: false } : prev,
      );
    }
    const sync = beginDesktopSync(activeSync);
    const isCurrent = () => !sync.request.signal.aborted && !isCancelled() && activeTopicIdRef.current === topicId;
    activeSync = sync;
    try {
      const msgRes = await api.listMessages(topicId, {
        limit: DESKTOP_MESSAGES_PAGE_LIMIT,
        steps: "summary",
        timeoutMs: SNAPSHOT_FETCH_TIMEOUT_MS,
        signal: sync.request.signal,
      });
      if (!isCurrent()) return false;
      activeSync = null;
      batcher.clearPending();
      const rawMsgs = msgRes.messages ?? [];
      const latestItems = reconcileTopicMessagesSnapshot(rawMsgs, sync.events);
      const latestHasMore = Boolean(msgRes.hasMore);
      const { activeAgents: nextAgents, activeStates: nextStates } = reconcileTopicActiveAgentsSnapshot(
        msgRes.activeAgents ?? [],
        msgRes.activeAgentStates ?? {},
        sync.agentEvents,
      );
      const prevOldest = minPositiveSeq(confirmedBaseline.items);
      const merged = reconcilePagedSnapshot(confirmedBaseline.items, confirmedBaseline.hasMore, latestItems, latestHasMore, {
        rawSnapshot: rawMsgs,
        latestOldestSeq: msgRes.oldestSeq,
      });
      confirmedBaseline = { items: merged.items, hasMore: merged.hasMore };
      const windowContinuous =
        merged.keptOlder || (latestHasMore && prevOldest > 0 && merged.oldestSeq === prevOldest);
      if (!windowContinuous) {
        paginationEpochRef.current += 1;
        paginationLockRef.current = null;
      }
      const nextSyncEpoch = paginationEpochRef.current;
      setTopicMessages((prev) => {
        const sameTopic = prev.topicId === topicId;
        const stabilizedItems = sameTopic
          ? stabilizeReconciledMessages(prev.items, merged.items)
          : merged.items;
        const nextAuthoritative =
          markAuthoritative || (sameTopic && !suspendAuthoritative && Boolean(prev.authoritative));
        const nextLoadingOlder = windowContinuous && sameTopic ? prev.loadingOlder : false;
        setCached(
          topicCacheKey,
          buildCachedTopicSnapshot(stabilizedItems, merged.hasMore, nextAgents, nextStates),
          { bucketPrefix: VIEW_CACHE_KEYS.topicMessagesPrefix, maxBucketEntries: TOPIC_CACHE_MAX_ENTRIES },
        );
        if (
          sameTopic &&
          prev.loaded &&
          !prev.loadError &&
          Boolean(prev.authoritative) === nextAuthoritative &&
          prev.loadingOlder === nextLoadingOlder &&
          prev.items === stabilizedItems &&
          prev.hasMore === merged.hasMore &&
          prev.oldestSeq === merged.oldestSeq &&
          (prev.syncEpoch ?? 0) === nextSyncEpoch
        ) {
          return prev;
        }
        return {
          topicId,
          items: stabilizedItems,
          loaded: true,
          loadError: false,
          authoritative: nextAuthoritative,
          hasMore: merged.hasMore,
          oldestSeq: merged.oldestSeq,
          loadingOlder: nextLoadingOlder,
          syncEpoch: nextSyncEpoch,
        };
      });
      onSnapshotLoaded?.();
      setTopicActive((prev) =>
        isSameActiveState(prev, topicId, nextAgents, nextStates)
          ? prev
          : { topicId, agents: nextAgents, states: nextStates },
      );
      if (msgRes.queue) setTopicQueue(msgRes.queue);
      syncTopicApprovals({
        topicId,
        shouldFetch: latestHasMore || latestItems.some((m) => Boolean(m.approvalId)),
        isCancelled,
        activeTopicIdRef,
        setTopicApprovals,
      });
      return true;
    } catch (err) {
      if (!isCurrent()) return false;
      activeSync = null;
      onSnapshotError?.({ retryable: isRetryableSnapshotError(err) });
      return false;
    }
  };

  const dispatchStreamEvent = (ev: TopicStreamEvent, touch?: StreamAgentTouch) => {
    if (ev.type === "message_deleted") {
      confirmedBaseline = {
        ...confirmedBaseline,
        items: confirmedBaseline.items.filter((m) => m.id !== ev.messageId),
      };
    }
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

  const recordAgentStatus = (st: TopicAgentStatusEvent) => {
    if (activeSync) activeSync.agentEvents.push({ type: "agent_status", status: st });
  };

  const updateConfirmedBaseline = (incoming: Message[], hasMore: boolean): Message[] => {
    const next = prependConfirmedHistory(confirmedBaseline, incoming, hasMore, activeSync?.events);
    confirmedBaseline = next.baseline;
    return next.accepted;
  };

  return {
    syncMessagesSnapshot,
    dispatchStreamEvent,
    recordAgentStatus,
    updateConfirmedBaseline,
    disposeStream: () => {
      activeSync?.request?.abort();
      batcher.dispose();
    },
  };
}
