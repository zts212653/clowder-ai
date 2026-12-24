import { useMemo } from "react";
import {
  isAgentReady,
  type Agent,
  type DetectedHarness,
  type RoutingDecision,
} from "../../lib/api";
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
  resolveEffortTier,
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
  const ov = (agentEfforts[primaryEffortAgent.id] ?? "").trim();
  const global = (primaryEffortAgent.reasoningEffort ?? "").trim();
  const meta = effortMetaById.get(primaryEffortAgent.id) ?? { efforts: [], defaultEffort: "" };
  const effective = ov || global || meta.defaultEffort;
  const tier = resolveEffortTier(effective, meta.efforts);
  const label = ov || global
    ? formatEffortShort(ov || global)
    : effective && !isOffEffort(effective)
      ? formatEffortShort(effective)
      : L("默认", "Default");
  return { label, overridden: Boolean(ov), tier, isPersistent: effective === "persistent" };
}

function resolveRoutingShortLabel(
  mentionedAll: boolean,
  explicitMentionedAgents: Agent[],
  isWorking: boolean,
  activeAgentItems: Agent[],
  shortTag: string | undefined,
  L: (zh: string, en: string) => string,
): string {
  if (mentionedAll) return L("全员", "All");
  if (explicitMentionedAgents.length === 1) return `@${explicitMentionedAgents[0].displayName}`;
  if (explicitMentionedAgents.length > 1) {
    return L(`${explicitMentionedAgents.length} 位`, `${explicitMentionedAgents.length}`);
  }
  if (isWorking && activeAgentItems.length > 0) return L("插话", "Steer");
  return shortTag || "";
}

interface UseMobileComposerRoutingOptions {
  draftText: string;
  agents: Agent[];
  activeAgents: string[];
  isWorking: boolean;
  leadAgentId: string;
  fallbackAgentId: string;
  harnesses: DetectedHarness[];
  agentEfforts: Record<string, string>;
  effortTabId: string;
  onDraftChange: (next: TopicDraft | ((prev: TopicDraft) => TopicDraft)) => void;
}

function resolveDisplayTargetAgents(
  mentionedAll: boolean,
  explicitMentionedAgents: Agent[],
  isWorking: boolean,
  activeAgentItems: Agent[],
  routingTargets: Agent[],
  readyAgents: Agent[],
): Agent[] {
  if (mentionedAll) return readyAgents;
  if (explicitMentionedAgents.length > 0) return explicitMentionedAgents;
  if (isWorking && activeAgentItems.length > 0) return activeAgentItems;
  if (routingTargets.length > 0) return routingTargets;
  return readyAgents.slice(0, 1);
}

export function useMobileComposerRouting({
  draftText,
  agents,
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
  const activeAgentItems = useMemo(
    () => resolveActiveAgentItems(activeAgents, agents),
    [activeAgents, agents],
  );
  const draftRouting = useMemo<RoutingDecision>(
    () => computeDraftRoutingPreview(draftText, readyAgents, leadAgentId || fallbackAgentId, presets),
    [draftText, readyAgents, leadAgentId, fallbackAgentId, presets],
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
  const displayTargetAgents = useMemo(
    () =>
      resolveDisplayTargetAgents(
        mentionedAll, explicitMentionedAgents, isWorking, activeAgentItems,
        routingSummary.targets, readyAgents,
      ),
    [mentionedAll, explicitMentionedAgents, isWorking, activeAgentItems, routingSummary.targets, readyAgents],
  );

  const effortMetaById = useMemo(
    () => buildEffortMetaMap(readyAgents, harnesses),
    [readyAgents, harnesses],
  );
  const effortCapableAgents = useMemo(
    () => buildEffortCapableAgents(displayTargetAgents, readyAgents, effortMetaById, agentEfforts),
    [displayTargetAgents, readyAgents, effortMetaById, agentEfforts],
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
    routingShortLabel: resolveRoutingShortLabel(
      mentionedAll, explicitMentionedAgents, isWorking, activeAgentItems, routingSummary.shortTag, L,
    ),
    toggleMentionAgent: (agent: Agent) =>
      onDraftChange((prev) => ({ ...prev, text: toggleAgentMentionInDraft(prev.text, agent, readyAgents, presets) })),
    toggleMentionAll: () =>
      onDraftChange((prev) => ({ ...prev, text: toggleAllMentionInDraft(prev.text, readyAgents, presets) })),
    clearAllMentions: () =>
      onDraftChange((prev) => ({ ...prev, text: clearMentionsInDraft(prev.text, readyAgents, presets) })),
  };
}
