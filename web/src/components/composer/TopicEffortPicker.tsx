import { ChevronDown, Infinity as InfinityIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Agent, DetectedHarness, RoutingDecision } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { summarizeRoutingPreview } from "../../lib/routingPreview";
import {
  computeNextAgentEfforts,
  formatEffortDefaultTag,
  formatEffortShort,
  resolveAgentEffortMeta,
  resolveAgentTopicEffort,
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
  completionOpen: boolean;
  onFocusInput?: () => void;
}

function resolveEffortTriggerDisplay({
  targetAgents,
  primaryOverride,
  primaryGlobal,
  primaryEffective,
  overriddenTargetCount,
  L,
}: {
  targetAgents: Agent[];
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

  return { triggerText, showInfinityOnTrigger };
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
        const eff = resolveAgentTopicEffort(a, agentEfforts, metaById.get(a.id));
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
            {eff.tabLabel && (
              <span
                className={`topic-effort-tab-val${eff.override ? " is-overridden" : ""}`}
                data-effort-tier={eff.tier ?? undefined}
                title={eff.title || undefined}
              >
                {eff.tabLabel}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Keeps the menu inside the window and any pane that clips it: shifts sideways first, then narrows and wraps. */
function useFitMenu() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const fit = () => {
      const pop = ref.current;
      if (!pop) return;
      let left = 0;
      let right = window.innerWidth;
      for (let el = pop.parentElement; el; el = el.parentElement) {
        if (getComputedStyle(el).overflowX === "visible") continue;
        const clip = el.getBoundingClientRect();
        left = Math.max(left, clip.left);
        right = Math.min(right, clip.right);
      }
      left += 6;
      right -= 6;
      pop.style.left = "0px";
      pop.style.setProperty("--effort-room", `${right - left}px`);
      const box = pop.getBoundingClientRect();
      pop.style.left = `${Math.max(left - box.left, Math.min(0, right - box.right))}px`;
    };
    fit();
    // After a window resize the composer settles once more, so follow every ancestor instead of the window.
    const observer = new ResizeObserver(fit);
    for (let el = ref.current?.parentElement; el; el = el.parentElement) observer.observe(el);
    return () => observer.disconnect();
  });
  return ref;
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
  const active = resolveAgentTopicEffort(activeAgent, agentEfforts, activeMeta);
  const activeBaseLabel = active.global
    ? formatEffortShort(active.global)
    : active.baseDefault
      ? L(`CLI默认·${formatEffortShort(active.baseDefault)}`, `CLI · ${formatEffortShort(active.baseDefault)}`)
      : L("CLI默认", "CLI default");
  const activeOverride = active.override;
  const activeSelected = active.effective;
  const popRef = useFitMenu();

  return (
    <div
      ref={popRef}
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
      const meta = metaById.get(a.id);
      return (meta?.efforts.length ?? 0) > 0 || Boolean(resolveAgentTopicEffort(a, agentEfforts, meta).override);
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
      if (!seen.has(a.id) && resolveAgentTopicEffort(a, agentEfforts, metaById.get(a.id)).override) {
        seen.add(a.id);
        out.push(a);
      }
    }
    return out;
  }, [targetAgents, agents, metaById, agentEfforts]);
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
  completionOpen,
  onFocusInput,
}: TopicEffortPickerProps) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const [activeTabId, setActiveTabId] = useState("");
  const wrapRef = useRef<HTMLDivElement>(null);

  // Both open in the same spot above the composer.
  useLayoutEffect(() => {
    if (completionOpen) setOpen(false);
  }, [completionOpen]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const target = e.target as HTMLElement;
      if (target.isContentEditable) e.stopPropagation(); // the composer also uses Escape, to drop its quote
      setOpen(false);
      // Not from a dialog on top (global search): its keystrokes would go to the composer behind it.
      if (target === document.body || wrapRef.current?.contains(target)) onFocusInput?.();
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open, onFocusInput]);

  const { metaById, targetAgents, popoverAgents, activeAgent } = useEffortPickerCandidates(
    agents, harnesses, agentEfforts, routingPreview, activeTabId,
  );
  if (popoverAgents.length === 0 || !activeAgent) return null;

  const primary = targetAgents[0] ?? popoverAgents[0];
  const primaryState = resolveAgentTopicEffort(primary, agentEfforts, metaById.get(primary.id));
  const primaryOverride = primaryState.override;
  const primaryGlobal = primaryState.global;
  const primaryEffective = primaryState.effective;
  const overriddenTargetCount = targetAgents.filter((a) =>
    Boolean(resolveAgentTopicEffort(a, agentEfforts, metaById.get(a.id)).override),
  ).length;
  const anyTargetOverridden = overriddenTargetCount > 0;
  const hiddenOverrideCount = popoverAgents.length - targetAgents.length;
  const primaryTier = primaryState.tier;
  const { triggerText, showInfinityOnTrigger } = resolveEffortTriggerDisplay({
    targetAgents, primaryOverride, primaryGlobal, primaryEffective, overriddenTargetCount, L,
  });

  return (
    <div className="topic-effort-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`topic-effort-trigger${anyTargetOverridden ? " is-overridden" : ""}${open ? " is-open" : ""}`}
        data-effort-tier={targetAgents.length <= 1 ? (primaryTier ?? undefined) : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={L("思考强度", "Reasoning effort")}
        onClick={() => {
          if (open) onFocusInput?.();
          else setActiveTabId(primary.id);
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
            void onChangeAgentEfforts(
              computeNextAgentEfforts(
                agentEfforts,
                agent,
                nextEffort,
                metaById.get(agent.id)?.defaultEffort,
              ),
            );
            // The desktop webview keeps the composer caret blinking after a click took its focus.
            onFocusInput?.();
          }}
        />
      )}
    </div>
  );
}
