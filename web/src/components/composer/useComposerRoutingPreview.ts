import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Agent, type Message, type RoutingDecision } from "../../lib/api";
import { inspectDraftMentions } from "../../lib/mentionDraft";
import {
  computeDraftRoutingPreview,
  computeTopicRoutingPreview,
  sameRoutingDecision,
} from "../../lib/routingPreview";
import { useUIStyle } from "../../lib/uiStyle";
import { getCached, setCached, VIEW_CACHE_KEYS } from "../../lib/viewCache";

interface RemoteRoutingSnapshot {
  topicId: string;
  draftText: string;
  refreshKey: string;
  decision: RoutingDecision;
}

function resolveActiveAgentItems(activeAgents: string[], agents: Agent[]): Agent[] {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const seen = new Set<string>();
  const list: Agent[] = [];
  for (const rawId of activeAgents) {
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const found = byId.get(id);
    if (found) {
      list.push(found);
    } else {
      list.push({
        id,
        displayName: id,
        name: id,
        avatar: "",
        color: "#2383e2",
        adapter: "claude",
        model: "",
        reasoningEffort: "",
        aliases: [],
        available: true,
        createdAt: "",
        updatedAt: "",
      });
    }
  }
  return list;
}

function useRemoteRoutingPreview({
  variant,
  topicId,
  draftText,
  leadAgentId,
  routingRefreshKey,
}: {
  variant: "chat" | "draft";
  topicId?: string;
  draftText: string;
  leadAgentId: string;
  routingRefreshKey: string;
}): RemoteRoutingSnapshot | null {
  const [remoteRoutingPreview, setRemoteRoutingPreview] = useState<RemoteRoutingSnapshot | null>(
    null,
  );
  const previewSeqRef = useRef(0);
  const lastPreviewTopicRef = useRef<string | undefined>(undefined);
  const lastPreviewRefreshKeyRef = useRef<string>("");

  useEffect(() => {
    if (variant !== "chat" || !topicId) {
      lastPreviewTopicRef.current = undefined;
      setRemoteRoutingPreview(null);
      return;
    }
    const topicChanged = lastPreviewTopicRef.current !== topicId;
    const keyChanged = lastPreviewRefreshKeyRef.current !== routingRefreshKey;
    lastPreviewTopicRef.current = topicId;
    lastPreviewRefreshKeyRef.current = routingRefreshKey;

    const seq = ++previewSeqRef.current;
    const draftSnapshot = draftText;
    const refreshSnapshot = routingRefreshKey;
    const delayMs = topicChanged || keyChanged || draftSnapshot.trim() === "" ? 0 : 150;
    const timer = window.setTimeout(() => {
      void api
        .previewRouting(topicId, draftSnapshot)
        .then((res) => {
          if (previewSeqRef.current !== seq) return;
          setCached(
            `${VIEW_CACHE_KEYS.topicRoutingPreviewPrefix}${topicId}`,
            { draftText: draftSnapshot, leadAgentId, decision: res },
            { bucketPrefix: VIEW_CACHE_KEYS.topicRoutingPreviewPrefix, maxBucketEntries: 24 },
          );
          setRemoteRoutingPreview((prev) => {
            if (
              prev &&
              prev.topicId === topicId &&
              prev.draftText === draftSnapshot &&
              prev.refreshKey === refreshSnapshot &&
              sameRoutingDecision(prev.decision, res)
            ) {
              return prev;
            }
            return {
              topicId,
              draftText: draftSnapshot,
              refreshKey: refreshSnapshot,
              decision: res,
            };
          });
        })
        .catch(() => {});
    }, delayMs);

    return () => {
      window.clearTimeout(timer);
    };
  }, [variant, topicId, draftText, leadAgentId, routingRefreshKey]);

  return remoteRoutingPreview;
}

function resolveEffectiveTopicRouting({
  topicId,
  draftText,
  leadAgentId,
  routingRefreshKey,
  activeAgentsCount,
  messagesCount,
  remoteRoutingPreview,
  localTopicRoutingPreview,
}: {
  topicId?: string;
  draftText: string;
  leadAgentId: string;
  routingRefreshKey: string;
  activeAgentsCount: number;
  messagesCount: number;
  remoteRoutingPreview: RemoteRoutingSnapshot | null;
  localTopicRoutingPreview: RoutingDecision | null;
}): RoutingDecision | null {
  if (
    remoteRoutingPreview &&
    remoteRoutingPreview.topicId === topicId &&
    remoteRoutingPreview.draftText === draftText &&
    remoteRoutingPreview.refreshKey === routingRefreshKey
  ) {
    return remoteRoutingPreview.decision;
  }
  const cached = topicId
    ? getCached<{ draftText: string; leadAgentId: string; decision: RoutingDecision }>(
        `${VIEW_CACHE_KEYS.topicRoutingPreviewPrefix}${topicId}`,
      )
    : undefined;
  if (
    activeAgentsCount === 0 &&
    draftText.trim() === "" &&
    messagesCount === 0 &&
    cached &&
    cached.draftText === draftText &&
    cached.leadAgentId === leadAgentId &&
    cached.decision.layer !== "layer1_steer"
  ) {
    return cached.decision;
  }
  return localTopicRoutingPreview;
}

export function useComposerRoutingPreview({
  variant,
  topicId,
  isCatGroup = false,
  draftText,
  leadAgentId,
  preferredAgentIds,
  participantAgentIds,
  messages,
  routingRefreshKey,
  agents,
  availAgents,
  activeAgents,
}: {
  variant: "chat" | "draft";
  topicId?: string;
  isCatGroup?: boolean;
  draftText: string;
  leadAgentId: string;
  preferredAgentIds: readonly string[];
  participantAgentIds: readonly string[];
  messages: readonly Message[];
  routingRefreshKey: string;
  agents: Agent[];
  availAgents: Agent[];
  activeAgents: string[];
}) {
  const { presets } = useUIStyle();
  const activeAgentItems = useMemo(
    () => resolveActiveAgentItems(activeAgents, agents),
    [activeAgents, agents],
  );
  const remoteRoutingPreview = useRemoteRoutingPreview({
    variant, topicId, draftText, leadAgentId, routingRefreshKey,
  });

  const draftRoutingPreview = useMemo(
    () =>
      variant === "draft"
        ? computeDraftRoutingPreview(draftText, availAgents, leadAgentId, presets)
        : null,
    [variant, draftText, availAgents, leadAgentId, presets],
  );
  const localTopicRoutingPreview = useMemo(() => {
    if (variant !== "chat") return null;
    if (isCatGroup) {
      const { mentionedAgentIds } = inspectDraftMentions(draftText, availAgents, presets);
      const targetAgentIds = availAgents
        .filter((a) => mentionedAgentIds.has(a.id))
        .map((a) => a.id);
      return {
        targetAgentIds,
        mode: "ideate" as const,
        critique: false,
        explicit: targetAgentIds.length > 0,
        layer: "group_mention",
      };
    }
    return computeTopicRoutingPreview({
      text: draftText, agents: availAgents, leadAgentId,
      preferredAgentIds, participantAgentIds, messages, activeAgents, presets,
    });
  }, [
    variant, isCatGroup, draftText, availAgents, leadAgentId,
    preferredAgentIds, participantAgentIds, messages, activeAgents, presets,
  ]);
  const effectiveRoutingPreview =
    variant === "draft"
      ? draftRoutingPreview
      : isCatGroup
        ? localTopicRoutingPreview
        : resolveEffectiveTopicRouting({
            topicId, draftText, leadAgentId, routingRefreshKey,
            activeAgentsCount: activeAgents.length, messagesCount: messages.length,
            remoteRoutingPreview, localTopicRoutingPreview,
          });

  return { activeAgentItems, effectiveRoutingPreview };
}
