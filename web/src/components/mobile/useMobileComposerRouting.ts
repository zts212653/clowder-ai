import { useMemo } from "react";
import {
  isAgentReady,
  type Agent,
  type DetectedHarness,
  type RoutingDecision,
} from "../../lib/api";
import { isGroupHumanAgent, isGroupRemoteCatAgent } from "../../lib/groupMentions";
import { useI18n } from "../../lib/i18n";
import {
  clearMentionsInDraft,
  inspectDraftMentions,
  toggleAgentMentionInDraft,
  toggleAllMentionInDraft,
} from "../../lib/mentionDraft";
import type { TopicDraft } from "../../lib/draftStore";
import { computeDraftRoutingPreview, summarizeRoutingPreview } from "../../lib/routingPreview";
import {
  isOffEffort,
  formatEffortShort,
  resolveAgentTopicEffort,
  type EffortTier,
} from "../../lib/topicEffort";
import { useUIStyle } from "../../lib/uiStyle";
import {
  buildEffortCapableAgents,
  buildEffortMetaMap,
} from "./useMobileComposerAttachments";

export interface PrimaryEffortDisplay {
  label: string;
  overridden: boolean;
  tier: EffortTier | null;
  isPersistent: boolean;
}

function resolveActiveAgentItems(activeAgents: string[], agents: Agent[]): Agent[] {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const seen = new Set<string>();
  const out: Agent[] = [];
  for (const rawId of activeAgents) {
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const found = byId.get(id);
    if (found) out.push(found);
  }
  return out;
}

function resolvePrimaryEffortDisplay(
  primaryEffortAgent: Agent | null,
  agentEfforts: Record<string, string>,
  effortMetaById: Map<string, { efforts: string[]; defaultEffort: string }>,
  L: (zh: string, en: string) => string,
): PrimaryEffortDisplay | null {
  if (!primaryEffortAgent) return null;
  const state = resolveAgentTopicEffort(
    primaryEffortAgent,
    agentEfforts,
    effortMetaById.get(primaryEffortAgent.id),
  );
  const { override: ov, global, effective, tier } = state;
  const label = ov || global
    ? formatEffortShort(ov || global)
    : effective && !isOffEffort(effective)
      ? formatEffortShort(effective)
      : L("默认", "Default");
  return { label, overridden: Boolean(ov), tier, isPersistent: effective === "persistent" };
}

/** One priority ladder for both the routing chip label and its avatar stack. */
function resolveRoutingDisplay(
  mentionedAll: boolean,
  explicitAgents: Agent[],
  steerAgents: Agent[],
  summary: { targets: Agent[]; shortTag?: string },
  readyAgents: Agent[],
  isCatGroup: boolean,
  L: (zh: string, en: string) => string,
): { targets: Agent[]; label: string } {
  if (mentionedAll) {
    return isCatGroup
      ? { targets: readyAgents.filter((a) => isGroupHumanAgent(a)), label: L("所有人", "Everyone") }
      : { targets: readyAgents, label: L("全员", "All") };
  }
  const n = explicitAgents.length;
  if (n > 0) return { targets: explicitAgents, label: n === 1 ? `@${explicitAgents[0].displayName}` : L(`${n} 位`, `${n}`) };
  if (steerAgents.length > 0) return { targets: steerAgents, label: L("插话", "Steer") };
  if (isCatGroup) return { targets: [], label: L("点名", "Mention") };
  return { targets: summary.targets.length > 0 ? summary.targets : readyAgents.slice(0, 1), label: summary.shortTag || "" };
}

interface UseMobileComposerRoutingOptions {
  draftText: string;
  agents: Agent[];
  isCatGroup?: boolean;
  isDirectFriendChat?: boolean;
  activeAgents: string[];
  isWorking: boolean;
  leadAgentId: string;
  fallbackAgentId: string;
  harnesses: DetectedHarness[];
  agentEfforts: Record<string, string>;
  effortTabId: string;
  onDraftChange: (next: TopicDraft | ((prev: TopicDraft) => TopicDraft)) => void;
}

export function useMobileComposerRouting({
  draftText,
  agents,
  isCatGroup = false,
  isDirectFriendChat = false,
  activeAgents,
  isWorking,
  leadAgentId,
  fallbackAgentId,
  harnesses,
  agentEfforts,
  effortTabId,
  onDraftChange,
}: UseMobileComposerRoutingOptions) {
  const { L } = useI18n();
  const { presets } = useUIStyle();

  const readyAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);
  const localEffortCandidates = useMemo(
    () =>
      isCatGroup
        ? readyAgents.filter((a) => !isGroupHumanAgent(a) && !isGroupRemoteCatAgent(a))
        : readyAgents,
    [readyAgents, isCatGroup],
  );
  const activeAgentItems = useMemo(
    () => resolveActiveAgentItems(activeAgents, agents),
    [activeAgents, agents],
  );
  const draftRouting = useMemo<RoutingDecision>(
    () =>
      isCatGroup
        ? { targetAgentIds: [], mode: "ideate", critique: false, explicit: false, layer: "group_mention" }
        : computeDraftRoutingPreview(draftText, readyAgents, leadAgentId || fallbackAgentId, presets),
    [isCatGroup, draftText, readyAgents, leadAgentId, fallbackAgentId, presets],
  );
  const routingSummary = useMemo(
    () => summarizeRoutingPreview(draftRouting, readyAgents),
    [draftRouting, readyAgents],
  );
  const { mentionedAll, mentionedAgentIds } = useMemo(
    () => inspectDraftMentions(draftText, readyAgents, presets),
    [draftText, readyAgents, presets],
  );
  const explicitMentionedAgents = useMemo(
    () => readyAgents.filter((a) => mentionedAgentIds.has(a.id)),
    [readyAgents, mentionedAgentIds],
  );
  const hasExplicitMention = mentionedAll || explicitMentionedAgents.length > 0;
  const routingDisplay = useMemo(
    () =>
      resolveRoutingDisplay(
        mentionedAll, explicitMentionedAgents, isWorking ? activeAgentItems : [],
        routingSummary, readyAgents, isCatGroup, L,
      ),
    [mentionedAll, explicitMentionedAgents, isWorking, activeAgentItems, routingSummary, readyAgents, isCatGroup, L],
  );
  const displayTargetAgents = routingDisplay.targets;

  const effortMetaById = useMemo(
    () => buildEffortMetaMap(localEffortCandidates, harnesses),
    [localEffortCandidates, harnesses],
  );
  const effortCapableAgents = useMemo(
    () =>
      buildEffortCapableAgents(
        displayTargetAgents.filter((a) => !isGroupHumanAgent(a) && !isGroupRemoteCatAgent(a)),
        localEffortCandidates,
        effortMetaById,
        agentEfforts,
      ),
    [displayTargetAgents, localEffortCandidates, effortMetaById, agentEfforts],
  );
  const primaryEffortAgent = effortCapableAgents[0] ?? null;
  const primaryEffortDisplay = useMemo(
    () => resolvePrimaryEffortDisplay(primaryEffortAgent, agentEfforts, effortMetaById, L),
    [primaryEffortAgent, agentEfforts, effortMetaById, L],
  );
  const activeEffortAgent = useMemo(
    () =>
      effortCapableAgents.length === 0
        ? null
        : (effortCapableAgents.find((a) => a.id === effortTabId) ?? effortCapableAgents[0]),
    [effortCapableAgents, effortTabId],
  );

  return {
    readyAgents, activeAgentItems, routingSummary, mentionedAll, mentionedAgentIds,
    hasExplicitMention, effortMetaById, effortCapableAgents, primaryEffortAgent,
    primaryEffortDisplay, activeEffortAgent,
    stackAgents: displayTargetAgents.slice(0, 3),
    stackOverflow: Math.max(0, displayTargetAgents.length - 3),
    routingShortLabel: routingDisplay.label,
    toggleMentionAgent: (agent: Agent) =>
      onDraftChange((prev) => ({ ...prev, text: toggleAgentMentionInDraft(prev.text, agent, readyAgents, presets) })),
    toggleMentionAll: () =>
      onDraftChange((prev) => ({
        ...prev,
        text: toggleAllMentionInDraft(
          prev.text,
          readyAgents,
          presets,
          isCatGroup && !isDirectFriendChat ? L("所有人", "everyone") : "all",
        ),
      })),
    clearAllMentions: () =>
      onDraftChange((prev) => ({ ...prev, text: clearMentionsInDraft(prev.text, readyAgents, presets) })),
  };
}
