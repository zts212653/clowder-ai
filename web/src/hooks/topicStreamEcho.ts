import { api, type ActiveAgentState, type Message, type TopicQueueSnapshot } from "../lib/api";
import { applyTopicStreamEvent } from "../lib/topicStream";
import { VIEW_CACHE_KEYS, getCached, setCached } from "../lib/viewCache";

export interface TopicMessagesState {
  topicId: string | null;
  items: Message[];
  loaded: boolean;
  hasMore: boolean;
  oldestSeq: number;
  loadingOlder: boolean;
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
    oldestSeq: trimmed[0]?.seq ?? 0,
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
  return { ...prev, items: nextItems, oldestSeq: nextItems[0]?.seq ?? prev.oldestSeq };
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
