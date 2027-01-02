import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  isCompanionDailyTopic,
  isFriendTopic,
  type Agent,
  type Attachment,
  type CompanionSnapshot,
  type DeliveryMode,
  type DetectedHarness,
  type Message,
  type MessageQuote,
  type Topic,
  type TopicRelation,
  type Work,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { computeTopicRelations } from "../../lib/topicTree";
import type { TopicDraft } from "../Composer";
import {
  buildAgentRuntimeMetaMap,
  buildSpawnedByMessageMap,
  collectWorkingAgents,
  findLastStreamingPublicMessage,
  isEndlessRetrying,
} from "./chatDerived";

export function useSceneOverlayInset(
  chatColRef: RefObject<HTMLElement | null>,
  sceneOpen: boolean,
  topicId: string,
): number {
  const [sceneOverlayInset, setSceneOverlayInset] = useState(0);

  // Measure narrow-layout overlay overlap from DOM geometry so the topbar stays reachable.
  useEffect(() => {
    const col = chatColRef.current;
    const parent = col?.parentElement;
    if (!col || !parent) return;
    const sceneEl = parent.querySelector<HTMLElement>(":scope > .scene-col");
    let raf = 0;
    const measure = () => {
      raf = 0;
      const colRect = col.getBoundingClientRect();
      let inset = 0;
      if (sceneEl && !sceneEl.classList.contains("is-expanded")) {
        const sceneRect = sceneEl.getBoundingClientRect();
        const overlap = Math.round(colRect.right - sceneRect.left);
        if (sceneRect.width > 0 && overlap > 0) {
          inset = Math.min(overlap, Math.max(0, Math.round(colRect.width) - 240));
        }
      }
      setSceneOverlayInset((prev) => (prev === inset ? prev : inset));
    };
    const schedule = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(measure);
    };
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    ro?.observe(col);
    ro?.observe(parent);
    if (sceneEl) ro?.observe(sceneEl);
    window.addEventListener("resize", schedule);
    measure();
    return () => {
      window.removeEventListener("resize", schedule);
      if (raf) window.cancelAnimationFrame(raf);
      ro?.disconnect();
    };
  }, [chatColRef, sceneOpen, topicId]);

  return sceneOpen ? sceneOverlayInset : 0;
}

export function useChatSendCallbacks(
  props: {
    onOpenFileTab: (fileRef: string) => void;
    onSend: (
      content: string,
      attachmentIds: string[],
      delivery?: DeliveryMode,
      quote?: MessageQuote,
      attachments?: Attachment[],
    ) => Promise<void>;
  },
  pinBottomForSend: () => void,
) {
  const callbacksRef = useRef({
    onOpenFileTab: props.onOpenFileTab,
    onSend: props.onSend,
  });
  callbacksRef.current = {
    onOpenFileTab: props.onOpenFileTab,
    onSend: props.onSend,
  };

  const handleOpenFile = useCallback((ref: string) => {
    callbacksRef.current.onOpenFileTab(ref);
  }, []);

  const handleSendWithScroll = useCallback(
    async (
      content: string,
      attachmentIds: string[],
      delivery?: DeliveryMode,
      snapshot?: TopicDraft,
    ) => {
      pinBottomForSend();
      const readyAttachments = snapshot?.attachments
        .filter((a) => a.status === "ready" && a.server)
        .map((a) => a.server!);
      await callbacksRef.current.onSend(
        content,
        attachmentIds,
        delivery,
        snapshot?.quote,
        readyAttachments && readyAttachments.length > 0 ? readyAttachments : undefined,
      );
    },
    [pinBottomForSend],
  );

  const handleSendFromVisual = useCallback(
    (text: string) => {
      void handleSendWithScroll(text, []);
    },
    [handleSendWithScroll],
  );

  return {
    handleOpenFile,
    handleSendWithScroll,
    handleSendFromVisual,
  };
}

export function useTopicEntryReadState(topic: Topic) {
  const entryReadStateRef = useRef<{ topicId: string; hadUnread: boolean; lastReadSeq: number }>({
    topicId: topic.id,
    hadUnread: (topic.unreadCount ?? 0) > 0,
    lastReadSeq: topic.lastReadSeq ?? 0,
  });
  if (entryReadStateRef.current.topicId !== topic.id) {
    entryReadStateRef.current = {
      topicId: topic.id,
      hadUnread: (topic.unreadCount ?? 0) > 0,
      lastReadSeq: topic.lastReadSeq ?? 0,
    };
  }
  return entryReadStateRef.current;
}

function stabilizeArrayBy<T>(
  prev: T[],
  next: T[],
  sameItem: (a: T, b: T) => boolean,
): T[] {
  if (prev.length === next.length && next.every((item, i) => sameItem(prev[i], item))) {
    return prev;
  }
  return next;
}

function stabilizeSpawnedMap(
  prev: Map<string, Topic[]>,
  next: Map<string, Topic[]>,
): Map<string, Topic[]> {
  if (prev.size === 0 && next.size === 0) return prev;
  let allSame = prev.size === next.size;
  for (const [msgId, list] of next) {
    const prevList = prev.get(msgId);
    if (prevList && prevList.length === list.length && prevList.every((t, i) => t === list[i])) {
      next.set(msgId, prevList);
    } else {
      allSame = false;
    }
  }
  return allSame ? prev : next;
}

export function useChatPaneDerived({
  topic,
  orderedMessages,
  agents,
  harnesses,
  activeAgents,
  works,
  allTopics,
  companionSnapshot,
  onSpawnSubtopic,
}: {
  topic: Topic;
  orderedMessages: Message[];
  agents: Agent[];
  harnesses: DetectedHarness[];
  activeAgents: string[];
  works: Work[];
  allTopics: Topic[];
  companionSnapshot: CompanionSnapshot | null;
  onSpawnSubtopic?: (opts?: { parentTopic?: Topic; title?: string; sourceMessageId?: string }) => Promise<void>;
}) {
  const { L } = useI18n();
  const isCompanionTopic = isCompanionDailyTopic(topic, companionSnapshot?.config.topicId);
  const isFriendTopicView = isFriendTopic(topic);
  const companionMainAgent = isCompanionTopic
    ? agents.find((a) => a.id === companionSnapshot?.config.mainAgentId) ??
      agents.find((a) => a.id === topic.leadAgentId) ??
      agents[0] ??
      null
    : null;
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const agentEffortsKey = useMemo(() => {
    const efforts = topic.agentEfforts;
    if (!efforts) return "";
    const entries = Object.entries(efforts).sort(([a], [b]) => a.localeCompare(b));
    return entries.length > 0 ? JSON.stringify(entries) : "";
  }, [topic.agentEfforts]);
  const agentEffortsRef = useRef(topic.agentEfforts);
  agentEffortsRef.current = topic.agentEfforts;
  const agentRuntimeMetaById = useMemo(
    () => buildAgentRuntimeMetaMap(agents, harnesses, agentEffortsKey ? agentEffortsRef.current : undefined),
    [agents, harnesses, agentEffortsKey],
  );
  const worksById = useMemo(() => new Map(works.map((w) => [w.id, w])), [works]);
  const messageById = useMemo(
    () => new Map(orderedMessages.map((m) => [m.id, m])),
    [orderedMessages],
  );
  const prevWorkingRef = useRef<Agent[]>([]);
  const workingAgents = useMemo(() => {
    const next = stabilizeArrayBy(
      prevWorkingRef.current,
      collectWorkingAgents(activeAgents, orderedMessages, agentMap),
      (a, b) => a === b,
    );
    prevWorkingRef.current = next;
    return next;
  }, [activeAgents, orderedMessages, agentMap]);
  const lastStreamingPublicMsg = useMemo(
    () => findLastStreamingPublicMessage(orderedMessages),
    [orderedMessages],
  );
  const endlessRetrying = isEndlessRetrying(topic, lastStreamingPublicMsg);
  const topicParentId = topic.sourceTopicId?.trim() || "";
  const prevRelationsRef = useRef<TopicRelation[]>([]);
  const topicRelations = useMemo(() => {
    const next = stabilizeArrayBy(
      prevRelationsRef.current,
      computeTopicRelations({ id: topic.id, sourceTopicId: topicParentId } as Topic, allTopics),
      (a, b) => a.role === b.role && a.topic === b.topic,
    );
    prevRelationsRef.current = next;
    return next;
  }, [topic.id, topicParentId, allTopics]);
  const parentRelation = topicRelations.find((r) => r.role === "parent") ?? null;
  const prevSpawnedRef = useRef<Map<string, Topic[]>>(new Map());
  const spawnedByMessage = useMemo(() => {
    const next = stabilizeSpawnedMap(
      prevSpawnedRef.current,
      buildSpawnedByMessageMap(allTopics, topic.id),
    );
    prevSpawnedRef.current = next;
    return next;
  }, [allTopics, topic.id]);
  const handleSpawnFromMessage = useCallback(
    (msg: Message) => {
      if (!onSpawnSubtopic || isCompanionTopic) return;
      const snippet = msg.content
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/[#>*`[\]()]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 16);
      void onSpawnSubtopic({ title: snippet || L("新子话题", "New subtopic"), sourceMessageId: msg.id });
    },
    [onSpawnSubtopic, isCompanionTopic, L],
  );

  return {
    isCompanionTopic, isFriendTopicView, companionMainAgent, agentMap, agentRuntimeMetaById,
    worksById, messageById, workingAgents, lastStreamingPublicMsg, endlessRetrying,
    topicRelations, parentRelation, spawnedByMessage, handleSpawnFromMessage,
  };
}
