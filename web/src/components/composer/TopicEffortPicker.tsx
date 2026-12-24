import { ChevronDown, Infinity as InfinityIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Agent, DetectedHarness, RoutingDecision } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { summarizeRoutingPreview } from "../../lib/routingPreview";
import {
  computeNextAgentEfforts,
  formatEffortBadge,
  formatEffortDefaultTag,
  formatEffortShort,
  resolveAgentEffortMeta,
  resolveEffortTier,
  type AgentEffortMeta,
} from "../../lib/topicEffort";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import "./TopicEffortPicker.css";

interface TopicEffortPickerProps {
  agents: Agent[];
  harnesses: DetectedHarness[];
  agentEfforts: Record<string, string>;
  onChangeAgentEfforts: (next: Record<string, string>) => void | Promise<void>;
  routingPreview?: RoutingDecision | null;
  onFocusInput?: () => void;
}

function resolveEffortTriggerDisplay({
  targetAgents,
  primary,
  primaryOverride,
  primaryGlobal,
  primaryEffective,
  overriddenTargetCount,
  L,
}: {
  targetAgents: Agent[];
  primary: Agent;
  primaryOverride: string;
  primaryGlobal: string;
  primaryEffective: string;
  overriddenTargetCount: number;
  L: (zh: string, en: string) => string;
}) {
  let triggerText = L("强度", "Effort");
  let showInfinityOnTrigger = false;
  if (targetAgents.length <= 1) {
    if (primaryOverride) {
      triggerText = formatEffortShort(primaryOverride);
      showInfinityOnTrigger = primaryOverride === "persistent";
    } else if (primaryGlobal) {
      triggerText = formatEffortShort(primaryGlobal);
      showInfinityOnTrigger = primaryGlobal === "persistent";
    } else {
      triggerText = formatEffortDefaultTag(primaryEffective);
    }
  } else if (overriddenTargetCount > 0) {
    triggerText = L(`已调 ${overriddenTargetCount} 位`, `${overriddenTargetCount} custom`);
  }

  const triggerTitle =
    targetAgents.length <= 1
      ? primaryOverride
        ? L(
            `${primary.displayName} 本话题思考强度：${formatEffortShort(primaryOverride)}（点击调整或恢复默认）`,
            `${primary.displayName} topic effort: ${formatEffortShort(primaryOverride)} (click to change or reset)`,
          )
        : primaryEffective
          ? L(
              `${primary.displayName} 本话题思考强度：默认（${formatEffortShort(primaryEffective)}）（点击临时调整）`,
              `${primary.displayName} topic effort: default (${formatEffortShort(primaryEffective)}) (click to override for this topic)`,
            )
          : L(
              `${primary.displayName} 本话题思考强度：跟随默认（点击临时调整）`,
              `${primary.displayName} topic effort: default (click to override for this topic)`,
            )
      : L(
          "调整本话题成员思考强度（不改全局设置）",
          "Override reasoning effort for this topic (does not change global settings)",
        );

  return { triggerText, showInfinityOnTrigger, triggerTitle };
}

function TopicEffortAgentTabs({
  popoverAgents,
  activeAgentId,
  agentEfforts,
  metaById,
  onSelectTab,
}: {
  popoverAgents: Agent[];
  activeAgentId: string;
  agentEfforts: Record<string, string>;
  metaById: Map<string, AgentEffortMeta>;
  onSelectTab: (id: string) => void;
}) {
  const { L } = useI18n();
  if (popoverAgents.length <= 1) return null;
  return (
    <div className="topic-effort-tabs" role="tablist" aria-label={L("切换成员", "Switch member")}>
      {popoverAgents.map((a) => {
        const ov = (agentEfforts[a.id] ?? "").trim();
        const base =
          ov || (a.reasoningEffort ?? "").trim() || (metaById.get(a.id)?.defaultEffort ?? "");
        const tabLabel = ov === "persistent" ? "∞" : formatEffortBadge(base);
        const isTabActive = a.id === activeAgentId;
        return (
          <button
            key={a.id}
            type="button"
            role="tab"
            aria-selected={isTabActive}
            className={`topic-effort-tab${isTabActive ? " is-active" : ""}`}
            onClick={() => onSelectTab(a.id)}
          >
            <AgentAvatar agent={a} size={AVATAR_SIZE.inline} />
            <span className="topic-effort-tab-name">{a.displayName}</span>
            {tabLabel && (
              <span
                className={`topic-effort-tab-val${ov ? " is-overridden" : ""}`}
                data-effort-tier={resolveEffortTier(base, metaById.get(a.id)?.efforts) ?? undefined}
              >
                {tabLabel}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

function TopicEffortPopover({
  popoverAgents,
  activeAgent,
  agentEfforts,
  metaById,
  onSelectTab,
  onUpdateEffort,
}: {
  popoverAgents: Agent[];
  activeAgent: Agent;
  agentEfforts: Record<string, string>;
  metaById: Map<string, AgentEffortMeta>;
  onSelectTab: (id: string) => void;
  onUpdateEffort: (agent: Agent, nextEffort: string) => void;
}) {
  const { L } = useI18n();
  const activeMeta = metaById.get(activeAgent.id) ?? { efforts: [], defaultEffort: "" };
  const activeOverride = (agentEfforts[activeAgent.id] ?? "").trim();
  const activeGlobal = (activeAgent.reasoningEffort ?? "").trim();
  const activeBase = activeGlobal || activeMeta.defaultEffort;
  const activeBaseLabel = activeGlobal
    ? formatEffortShort(activeGlobal)
    : activeBase
      ? L(`CLI默认·${formatEffortShort(activeBase)}`, `CLI · ${formatEffortShort(activeBase)}`)
      : L("CLI默认", "CLI default");
  const activeSelected = activeOverride || activeGlobal;

  return (
    <div
      className="topic-effort-pop"
      role="dialog"
      aria-label={L("本话题思考强度", "Topic reasoning effort")}
    >
      <TopicEffortAgentTabs
        popoverAgents={popoverAgents}
        activeAgentId={activeAgent.id}
        agentEfforts={agentEfforts}
        metaById={metaById}
        onSelectTab={onSelectTab}
      />

      <div className="topic-effort-head">
        <span className="topic-effort-head-who">
          <AgentAvatar agent={activeAgent} size={AVATAR_SIZE.inline} />
          <span className="topic-effort-head-name">
            {L(`${activeAgent.displayName} · 本话题强度`, `${activeAgent.displayName} · Topic effort`)}
          </span>
        </span>
        {activeOverride ? (
          <button
            type="button"
            className="topic-effort-reset is-active"
            onClick={() => onUpdateEffort(activeAgent, "")}
          >
            {L(`恢复默认 (${activeBaseLabel})`, `Reset (${activeBaseLabel})`)}
          </button>
        ) : (
          <span className="topic-effort-reset">
            {L(`已用默认 (${activeBaseLabel})`, `Default (${activeBaseLabel})`)}
          </span>
        )}
      </div>

      <div
        className="topic-effort-track"
        role="radiogroup"
        aria-label={L(`${activeAgent.displayName} 思考强度`, `${activeAgent.displayName} reasoning effort`)}
      >
        {activeMeta.efforts.map((lv) => {
          const isSelected = activeSelected === lv;
          const isPersistent = lv === "persistent";
          const tier = resolveEffortTier(lv, activeMeta.efforts);
          return (
            <button
              key={lv}
              type="button"
              role="radio"
              aria-checked={isSelected}
              className={`topic-effort-pill${isSelected ? " is-active" : ""}${isPersistent ? " is-persistent" : ""}`}
              data-effort-tier={tier ?? undefined}
              title={lv}
              onClick={() => onUpdateEffort(activeAgent, activeOverride === lv ? "" : lv)}
            >
              {isPersistent && <InfinityIcon size={12.5} strokeWidth={2.1} />}
              <span>{formatEffortShort(lv)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function useEffortPickerCandidates(
  agents: Agent[],
  harnesses: DetectedHarness[],
  agentEfforts: Record<string, string>,
  routingPreview: RoutingDecision | null,
  activeTabId: string,
) {
  const summary = useMemo(
    () => summarizeRoutingPreview(routingPreview, agents),
    [routingPreview, agents],
  );
  const metaById = useMemo(
    () => new Map(agents.map((a) => [a.id, resolveAgentEffortMeta(a, harnesses)])),
    [agents, harnesses],
  );
  const targetAgents = useMemo(() => {
    const raw = summary.targets.length > 0 ? summary.targets : agents.slice(0, 1);
    return raw.filter((a) => {
      const hasEfforts = (metaById.get(a.id)?.efforts.length ?? 0) > 0;
      const hasOverride = Boolean((agentEfforts[a.id] ?? "").trim());
      return hasEfforts || hasOverride;
    });
  }, [summary.targets, agents, metaById, agentEfforts]);
  const popoverAgents = useMemo(() => {
    const out: Agent[] = [];
    const seen = new Set<string>();
    for (const a of targetAgents) {
      if (!seen.has(a.id)) {
        seen.add(a.id);
        out.push(a);
      }
    }
    for (const a of agents) {
      if (!seen.has(a.id) && (agentEfforts[a.id] ?? "").trim()) {
        seen.add(a.id);
        out.push(a);
      }
    }
    return out;
  }, [targetAgents, agents, agentEfforts]);
  const activeAgent = useMemo(
    () => (popoverAgents.length ? (popoverAgents.find((a) => a.id === activeTabId) ?? popoverAgents[0]) : null),
    [popoverAgents, activeTabId],
  );

  return { metaById, targetAgents, popoverAgents, activeAgent };
}

export function TopicEffortPicker({
  agents,
  harnesses,
  agentEfforts,
  onChangeAgentEfforts,
  routingPreview = null,
  onFocusInput,
}: TopicEffortPickerProps) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const [activeTabId, setActiveTabId] = useState("");
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        onFocusInput?.();
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, onFocusInput]);

  const { metaById, targetAgents, popoverAgents, activeAgent } = useEffortPickerCandidates(
    agents, harnesses, agentEfforts, routingPreview, activeTabId,
  );
  if (popoverAgents.length === 0 || !activeAgent) return null;

  const primary = targetAgents[0] ?? popoverAgents[0];
  const primaryOverride = (agentEfforts[primary.id] ?? "").trim();
  const primaryGlobal = (primary.reasoningEffort ?? "").trim();
  const primaryMeta = metaById.get(primary.id) ?? { efforts: [], defaultEffort: "" };
  const primaryEffective = primaryOverride || primaryGlobal || primaryMeta.defaultEffort;
  const overriddenTargetCount = targetAgents.filter((a) => Boolean((agentEfforts[a.id] ?? "").trim())).length;
  const anyTargetOverridden = overriddenTargetCount > 0;
  const hiddenOverrideCount = popoverAgents.length - targetAgents.length;
  const primaryTier = resolveEffortTier(primaryEffective, primaryMeta.efforts);
  const { triggerText, showInfinityOnTrigger, triggerTitle } = resolveEffortTriggerDisplay({
    targetAgents, primary, primaryOverride, primaryGlobal, primaryEffective, overriddenTargetCount, L,
  });

  return (
    <div className="topic-effort-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`topic-effort-trigger${anyTargetOverridden ? " is-overridden" : ""}${open ? " is-open" : ""}`}
        data-effort-tier={targetAgents.length <= 1 ? (primaryTier ?? undefined) : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={triggerTitle}
        onClick={() => {
          if (!open) setActiveTabId(primary.id);
          setOpen((v) => !v);
        }}
      >
        {showInfinityOnTrigger && (
          <InfinityIcon size={13} strokeWidth={2.1} className="topic-effort-inf" />
        )}
        <span>{triggerText}</span>
        {(anyTargetOverridden ||
          (hiddenOverrideCount > 0 && targetAgents.length <= 1 && !primaryOverride)) && (
          <span className="topic-effort-dot" aria-hidden="true" />
        )}
        <ChevronDown size={11} strokeWidth={2} className="topic-effort-chev" />
      </button>

      {open && (
        <TopicEffortPopover
          popoverAgents={popoverAgents}
          activeAgent={activeAgent}
          agentEfforts={agentEfforts}
          metaById={metaById}
          onSelectTab={setActiveTabId}
          onUpdateEffort={(agent, nextEffort) => {
            void onChangeAgentEfforts(computeNextAgentEfforts(agentEfforts, agent, nextEffort));
          }}
        />
      )}
    </div>
  );
}
