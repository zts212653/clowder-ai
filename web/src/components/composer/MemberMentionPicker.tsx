import { AtSign, Users } from "lucide-react";
import { Suspense, lazy, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Agent, DetectedHarness, RoutingDecision } from "../../lib/api";
import { isGroupHumanAgent } from "../../lib/groupMentions";
import { useI18n } from "../../lib/i18n";
import {
  clearMentionsInDraft,
  inspectDraftMentions,
  toggleAgentMentionInDraft,
  toggleAllMentionInDraft,
} from "../../lib/mentionDraft";
import { resolveRecipientTooltip, summarizeRoutingPreview } from "../../lib/routingPreview";
import { useUIStyle } from "../../lib/uiStyle";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import "./MemberMentionPicker.css";

const MentionPickerMenu = lazy(() =>
  import("./MemberMentionMenu").then((m) => ({ default: m.MentionPickerMenu })),
);

interface MemberMentionPickerProps {
  agents: Agent[];
  isCatGroup?: boolean;
  isDirectFriendChat?: boolean;
  harnesses?: DetectedHarness[];
  agentEfforts?: Record<string, string>;
  draft: string;
  onDraftChange: (next: string) => void;
  onFocusInput?: () => void;
  placement?: "up" | "down";
  routingPreview?: RoutingDecision | null;
}

function AvatarStack({
  agents,
  overflowCount = 0,
  selected = false,
  ariaHidden,
}: {
  agents: Agent[];
  overflowCount?: number;
  selected?: boolean;
  ariaHidden?: boolean;
}) {
  return (
    <span
      className={`mention-avatar-stack${selected ? " is-selected-stack" : ""}`}
      aria-hidden={ariaHidden}
    >
      {agents.map((a) => (
        <span key={a.id} className="mention-stack-item">
          {isGroupHumanAgent(a) ? (
            <HumanAvatar name={a.displayName || a.name} avatar={a.avatar} size={AVATAR_SIZE.compact} />
          ) : (
            <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
          )}
        </span>
      ))}
      {overflowCount > 0 && <span className="mention-stack-more">+{overflowCount}</span>}
    </span>
  );
}

function MentionTriggerContent({
  agents,
  summary,
  isExplicit,
  isAllExplicit,
  explicitTargets,
  stackAgents,
  overflowCount,
  nameRef,
}: {
  agents: Agent[];
  summary: ReturnType<typeof summarizeRoutingPreview>;
  isExplicit: boolean;
  isAllExplicit: boolean;
  explicitTargets: Agent[];
  stackAgents: Agent[];
  overflowCount: number;
  nameRef: RefObject<HTMLSpanElement | null>;
}) {
  const { L } = useI18n();
  const targetNameLabel = (targets: Agent[], isAll: boolean) => {
    if (isAll) return L("全员", "All");
    if (targets.length === 1) return targets[0].displayName;
    return L(`${targets.length} 位`, `${targets.length}`);
  };

  if (isExplicit) {
    return (
      <>
        {isAllExplicit ? (
          <Users size={13} className="mention-picker-ico is-accent" />
        ) : (
          <AtSign size={13} className="mention-picker-ico is-accent" />
        )}
        <AvatarStack agents={stackAgents} overflowCount={overflowCount} selected />
        <span ref={nameRef} className="mention-picker-name">{targetNameLabel(explicitTargets, isAllExplicit)}</span>
        {summary.kind === "explicit" && summary.shortTag && (
          <span className="mention-picker-meta">· {summary.shortTag}</span>
        )}
      </>
    );
  }
  if (summary.kind === "steer") {
    return (
      <>
        <span className="mention-steer-dot" aria-hidden="true" />
        <span className="mention-picker-prefix is-steer">{L("插话", "Steer")}</span>
        <AvatarStack agents={stackAgents} overflowCount={overflowCount} />
        <span ref={nameRef} className="mention-picker-name">{targetNameLabel(summary.targets, false)}</span>
      </>
    );
  }
  if (summary.kind === "fallback") {
    return (
      <>
        <span className="mention-picker-prefix">{L("发给", "To")}</span>
        <AvatarStack agents={stackAgents} overflowCount={overflowCount} />
        <span ref={nameRef} className="mention-picker-name">{targetNameLabel(summary.targets, false)}</span>
        {summary.shortTag && <span className="mention-picker-meta">· {summary.shortTag}</span>}
      </>
    );
  }
  return (
    <>
      <AtSign size={13.5} className="mention-picker-ico" />
      <span>{L("呼叫成员", "Mention")}</span>
      <AvatarStack agents={agents.slice(0, 3)} ariaHidden />
    </>
  );
}

/** Whether the trigger's width cap cuts off the visible name. */
function useClippedName(ref: RefObject<HTMLSpanElement | null>, label: string): boolean {
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    setClipped(Boolean(el && el.scrollWidth > el.clientWidth));
  }, [ref, label]);
  return clipped;
}

function useMentionMenuDismiss(
  open: boolean,
  wrapRef: RefObject<HTMLDivElement | null>,
  setOpen: (open: boolean) => void,
) {
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, wrapRef, setOpen]);
}

function computeMentionPickerDisplay(
  agents: Agent[],
  selectedAgents: Agent[],
  mentionedAll: boolean,
  summary: ReturnType<typeof summarizeRoutingPreview>,
  isCatGroup: boolean,
) {
  const hasExplicitDraft = mentionedAll || selectedAgents.length > 0;
  const isExplicit = summary.kind === "explicit" || hasExplicitDraft;
  const explicitTargets = isCatGroup && hasExplicitDraft
    ? mentionedAll
      ? agents.filter((a) => isGroupHumanAgent(a))
      : selectedAgents
    : summary.kind === "explicit"
      ? summary.targets
      : mentionedAll
        ? agents
        : selectedAgents;
  const displayTargets =
    !hasExplicitDraft && (summary.kind === "fallback" || summary.kind === "steer")
      ? summary.targets
      : explicitTargets;
  const stackAgents = displayTargets.slice(0, 4);
  const overflowCount = Math.max(0, displayTargets.length - 4);
  const isAllExplicit =
    isExplicit && (isCatGroup ? mentionedAll : summary.kind === "explicit" ? summary.allSelected : mentionedAll);
  const implicitTargetIds = new Set(
    summary.kind === "fallback" || summary.kind === "steer" ? summary.targets.map((a) => a.id) : [],
  );
  const triggerClass = [
    "mention-picker-trigger",
    isExplicit ? "is-active" : "",
    !isExplicit && summary.kind === "steer" ? "is-steer" : "",
    !isExplicit && summary.kind === "fallback" ? "is-preview" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    hasExplicitDraft, isExplicit, explicitTargets, displayTargets, stackAgents, overflowCount,
    isAllExplicit, implicitTargetIds, triggerClass,
  };
}

export function MemberMentionPicker({
  agents,
  isCatGroup = false,
  isDirectFriendChat = false,
  harnesses = [],
  agentEfforts,
  draft,
  onDraftChange,
  onFocusInput,
  placement = "up",
  routingPreview = null,
}: MemberMentionPickerProps) {
  const { L } = useI18n();
  const { presets } = useUIStyle();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  useMentionMenuDismiss(open, wrapRef, setOpen);

  const { mentionedAll, mentionedAgentIds } = useMemo(
    () => inspectDraftMentions(draft, agents, presets),
    [draft, agents, presets],
  );
  const selectedAgents = useMemo(
    () => agents.filter((a) => mentionedAgentIds.has(a.id)),
    [agents, mentionedAgentIds],
  );
  const summary = useMemo(
    () => summarizeRoutingPreview(routingPreview, agents),
    [routingPreview, agents],
  );

  const view = computeMentionPickerDisplay(agents, selectedAgents, mentionedAll, summary, isCatGroup);
  const nameRef = useRef<HTMLSpanElement>(null);
  const nameClipped = useClippedName(nameRef, view.displayTargets.map((a) => a.displayName).join());

  if (agents.length === 0 && (!isCatGroup || isDirectFriendChat)) return null;

  const triggerTitle = resolveRecipientTooltip({ summary, isCatGroup, mentionedAll, selectedAgents, nameClipped });

  return (
    <div className="mention-picker-wrap" ref={wrapRef}>
      <button
        type="button"
        className={open ? `${view.triggerClass} is-open` : view.triggerClass}
        aria-expanded={open}
        aria-haspopup="menu"
        title={triggerTitle || undefined}
        onClick={() => setOpen((v) => !v)}
      >
        <MentionTriggerContent
          agents={agents}
          summary={summary}
          isExplicit={view.isExplicit}
          isAllExplicit={view.isAllExplicit}
          explicitTargets={view.explicitTargets}
          stackAgents={view.stackAgents}
          overflowCount={view.overflowCount}
          nameRef={nameRef}
        />
      </button>

      {open && (
        <Suspense fallback={null}>
          <MentionPickerMenu
            agents={agents}
            isCatGroup={isCatGroup}
            isDirectFriendChat={isDirectFriendChat}
            harnesses={harnesses}
            agentEfforts={agentEfforts}
            placement={placement}
            mentionedAll={mentionedAll}
            mentionedAgentIds={mentionedAgentIds}
            hasExplicitDraft={view.hasExplicitDraft}
            isExplicit={view.isExplicit}
            summaryKind={summary.kind}
            implicitTargetIds={view.implicitTargetIds}
            onClearAll={() => {
              onDraftChange(clearMentionsInDraft(draft, agents, presets));
              onFocusInput?.();
            }}
            onToggleAgent={(agent) => {
              onDraftChange(toggleAgentMentionInDraft(draft, agent, agents, presets));
              onFocusInput?.();
            }}
            onToggleAll={() => {
              onDraftChange(
                toggleAllMentionInDraft(
                  draft,
                  agents,
                  presets,
                  isCatGroup ? L("所有人", "everyone") : "all",
                ),
              );
              onFocusInput?.();
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
