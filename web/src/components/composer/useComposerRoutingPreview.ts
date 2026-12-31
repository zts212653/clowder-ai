import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Agent, type Message, type RoutingDecision } from "../../lib/api";
import { isGroupHumanAgent } from "../../lib/groupMentions";
import { inspectDraftMentions } from "../../lib/mentionDraft";
import {
  computeDraftRoutingPreview,
  computeTopicRoutingPreview,
  createRoutingPreviewScheduler,
  rememberRoutingFallback,
  resolvePendingRoutingPreview,
  sameRoutingDecision,
  type RoutingPreviewRequestSnapshot,
  type RoutingPreviewScheduler,
} from "../../lib/routingPreview";
import { useUIStyle } from "../../lib/uiStyle";

interface RemoteRoutingSnapshot extends RoutingPreviewRequestSnapshot {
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
  isCatGroup,
  draftText,
  leadAgentId,
  routingRefreshKey,
}: {
  variant: "chat" | "draft";
  topicId?: string;
  isCatGroup: boolean;
  draftText: string;
  leadAgentId: string;
  routingRefreshKey: string;
}): RemoteRoutingSnapshot | null {
  const [remoteRoutingPreview, setRemoteRoutingPreview] = useState<RemoteRoutingSnapshot | null>(
    null,
  );
  const schedulerRef = useRef<RoutingPreviewScheduler | null>(null);
  if (schedulerRef.current === null) {
    schedulerRef.current = createRoutingPreviewScheduler();
  }
  const scheduler = schedulerRef.current;

  useEffect(() => {
    return scheduler.run({
      variant,
      topicId,
      isCatGroup,
      draftText,
      refreshKey: routingRefreshKey,
      fetchPreview: (tid, content, signal) => api.previewRouting(tid, content, signal),
      onDecision: (request, res) => {
        rememberRoutingFallback(request, leadAgentId, res);
        setRemoteRoutingPreview((prev) => {
          if (
            prev &&
            prev.topicId === request.topicId &&
            prev.draftText === request.draftText &&
            prev.refreshKey === request.refreshKey &&
            sameRoutingDecision(prev.decision, res)
          ) {
            return prev;
          }
          return { ...request, decision: res };
        });
      },
      onSkip: () => setRemoteRoutingPreview(null),
    });
  }, [scheduler, variant, topicId, isCatGroup, draftText, leadAgentId, routingRefreshKey]);

  return remoteRoutingPreview;
}

function resolveEffectiveTopicRouting({
  topicId,
  draftText,
  leadAgentId,
  routingRefreshKey,
  messagesCount,
  remoteRoutingPreview,
  localTopicRoutingPreview,
}: {
  topicId?: string;
  draftText: string;
  leadAgentId: string;
  routingRefreshKey: string;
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
  if (!topicId) return localTopicRoutingPreview;
  return resolvePendingRoutingPreview(
    localTopicRoutingPreview, { topicId, draftText, refreshKey: routingRefreshKey }, leadAgentId, messagesCount,
  );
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
    variant, topicId, isCatGroup, draftText, leadAgentId, routingRefreshKey,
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
        .filter((a) => mentionedAgentIds.has(a.id) && !isGroupHumanAgent(a))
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
            messagesCount: messages.length,
            remoteRoutingPreview, localTopicRoutingPreview,
          });

  return { activeAgentItems, effectiveRoutingPreview };
}
