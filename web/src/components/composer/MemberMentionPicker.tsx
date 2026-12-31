import { AtSign, Check, Users } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Agent, DetectedHarness, RoutingDecision } from "../../lib/api";
import { isGroupHumanAgent, isGroupRemoteCatAgent } from "../../lib/groupMentions";
import { useI18n } from "../../lib/i18n";
import {
  clearMentionsInDraft,
  inspectDraftMentions,
  toggleAgentMentionInDraft,
  toggleAllMentionInDraft,
} from "../../lib/mentionDraft";
import { summarizeRoutingPreview } from "../../lib/routingPreview";
import { useUIStyle } from "../../lib/uiStyle";
import { AVATAR_SIZE, AgentAvatar, resolveFormattedAgentRuntime } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import "./MemberMentionPicker.css";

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

/** Offers the full name only when the trigger clips it. */
function TriggerName({ label }: { label: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    setClipped(Boolean(el && el.scrollWidth > el.clientWidth));
  }, [label]);
  return (
    <span ref={ref} className="mention-picker-name" title={clipped ? label : undefined}>
      {label}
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
}: {
  agents: Agent[];
  summary: ReturnType<typeof summarizeRoutingPreview>;
  isExplicit: boolean;
  isAllExplicit: boolean;
  explicitTargets: Agent[];
  stackAgents: Agent[];
  overflowCount: number;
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
        <TriggerName label={targetNameLabel(explicitTargets, isAllExplicit)} />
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
        <TriggerName label={targetNameLabel(summary.targets, false)} />
      </>
    );
  }
  if (summary.kind === "fallback") {
    return (
      <>
        <span className="mention-picker-prefix">{L("发给", "To")}</span>
        <AvatarStack agents={stackAgents} overflowCount={overflowCount} />
        <TriggerName label={targetNameLabel(summary.targets, false)} />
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

function MentionPickerMemberRow({
  agent,
  isCatGroup,
  harnesses,
  effortOverride,
  selected,
  isImplicitHit,
  summaryKind,
  onToggle,
}: {
  agent: Agent;
  isCatGroup: boolean;
  harnesses: DetectedHarness[];
  effortOverride?: string;
  selected: boolean;
  isImplicitHit: boolean;
  summaryKind: ReturnType<typeof summarizeRoutingPreview>["kind"];
  onToggle: () => void;
}) {
  const { L } = useI18n();
  const isHuman = isCatGroup && isGroupHumanAgent(agent);
  const isRemoteGroupCat = isCatGroup && isGroupRemoteCatAgent(agent);
  const spec = resolveFormattedAgentRuntime(agent, harnesses, effortOverride);
  const quotaHint = !isHuman && !isRemoteGroupCat && agent.quotaExhausted
    ? agent.quotaExhaustedReason || L("额度已耗尽", "Quota exhausted")
    : "";
  const rowTitle = isHuman
    ? `@${agent.name} · ${L("仅提醒群友，不唤醒猫", "Notify member only, won't wake cats")}`
    : isRemoteGroupCat
      ? `@${agent.name}`
      : quotaHint
        ? `${spec.fullText} · ${quotaHint}`
        : spec.fullText;
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={selected}
      title={rowTitle}
      className={`member-pop-row is-member${selected ? " is-selected" : ""}${quotaHint ? " is-quota-exhausted" : ""}`}
      onClick={onToggle}
    >
      <span className="member-pop-left">
        {isHuman ? (
          <HumanAvatar name={agent.displayName || agent.name} avatar={agent.avatar} size={AVATAR_SIZE.control} />
        ) : (
          <AgentAvatar agent={agent} size={AVATAR_SIZE.control} showHarnessCorner={!isRemoteGroupCat} />
        )}
        <span className="member-pop-stack">
          <span className="member-pop-top">
            <span className="member-pop-name">{agent.displayName}</span>
            {quotaHint && (
              <span className="member-pop-quota-tag" title={quotaHint}>
                {L("额度耗尽", "Quota out")}
              </span>
            )}
            {!selected && isImplicitHit && (
              <span className="member-pop-default">
                {summaryKind === "steer" ? L("实时插话", "Steer") : L("当前默认", "Default")}
              </span>
            )}
          </span>
          <span className="member-pop-sub">
            {isHuman ? (
              <span className="member-pop-model">
                {agent.model === "online"
                  ? L(`@${agent.name} · 在线 · 仅提醒`, `@${agent.name} · Online · notify only`)
                  : L(`@${agent.name} · 离线 · 仅提醒`, `@${agent.name} · Offline · notify only`)}
              </span>
            ) : isRemoteGroupCat ? (
              <span className="member-pop-model">
                {L(`@${agent.name} · 对方的猫`, `@${agent.name} · Peer's cat`)}
              </span>
            ) : (
              <>
                <span className="member-pop-harness">
                  {isCatGroup ? L("我的猫", "My cat") : spec.harnessLabel}
                </span>
                <span className="member-pop-x" aria-hidden="true">
                  {spec.modelShortLabel ? "·" : "·"}
                </span>
                <span className="member-pop-model">
                  {spec.modelShortLabel || L("默认模型", "Default model")}
                </span>
              </>
            )}
          </span>
        </span>
      </span>
      <span className="member-pop-right">
        {!isHuman && !isRemoteGroupCat && spec.effortPart && (
          <span
            className={`runtime-effort-kbd${spec.effortSource === "topic" ? " is-overridden" : ""}`}
            data-effort-tier={spec.effortTier ?? undefined}
            title={spec.effortTitle || undefined}
          >
            {spec.effortPart}
          </span>
        )}
        {selected && <Check size={13} className="member-pop-check" />}
      </span>
    </button>
  );
}

interface MentionPickerMenuProps {
  agents: Agent[];
  isCatGroup: boolean;
  isDirectFriendChat: boolean;
  harnesses: DetectedHarness[];
  agentEfforts?: Record<string, string>;
  placement: "up" | "down";
  mentionedAll: boolean;
  mentionedAgentIds: Set<string>;
  hasExplicitDraft: boolean;
  isExplicit: boolean;
  summaryKind: ReturnType<typeof summarizeRoutingPreview>["kind"];
  implicitTargetIds: Set<string>;
  onClearAll: () => void;
  onToggleAgent: (agent: Agent) => void;
  onToggleAll: () => void;
}

function MentionPickerMenu({
  agents,
  isCatGroup,
  isDirectFriendChat,
  harnesses,
  agentEfforts,
  placement,
  mentionedAll,
  mentionedAgentIds,
  hasExplicitDraft,
  isExplicit,
  summaryKind,
  implicitTargetIds,
  onClearAll,
  onToggleAgent,
  onToggleAll,
}: MentionPickerMenuProps) {
  const { L } = useI18n();
  const groupHumans = isCatGroup ? agents.filter((a) => isGroupHumanAgent(a)) : [];
  const groupCats = isCatGroup ? agents.filter((a) => !isGroupHumanAgent(a)) : agents;
  const showAllRow = !isCatGroup || !isDirectFriendChat;
  return (
    <div
      className={`member-pop${placement === "down" ? " is-down" : " is-up"}`}
      role="menu"
      aria-label={L("选择要呼叫的成员", "Select members to mention")}
    >
      <div className="member-pop-head">
        <span>
          {isCatGroup
            ? isDirectFriendChat
              ? L("对话中可唤醒的猫", "Cats in this chat")
              : L("提醒群友或唤醒猫", "Mention people or cats")
            : L("选择要呼叫的成员", "Mention members")}
        </span>
        {hasExplicitDraft || summaryKind === "explicit" ? (
          <button type="button" className="member-pop-clear" onClick={onClearAll}>
            {L("清空", "Clear")}
          </button>
        ) : (
          <span>{L("可多选", "Multi-select")}</span>
        )}
      </div>

      <div className="member-pop-list">
        {groupHumans.map((a) => (
          <MentionPickerMemberRow
            key={a.id}
            agent={a}
            isCatGroup={isCatGroup}
            harnesses={harnesses}
            effortOverride={agentEfforts?.[a.id]}
            selected={mentionedAgentIds.has(a.id)}
            isImplicitHit={false}
            summaryKind={summaryKind}
            onToggle={() => onToggleAgent(a)}
          />
        ))}
        {groupHumans.length > 0 && groupCats.length > 0 && <div className="member-pop-sep" />}
        {groupCats.map((a) => (
          <MentionPickerMemberRow
            key={a.id}
            agent={a}
            isCatGroup={isCatGroup}
            harnesses={harnesses}
            effortOverride={agentEfforts?.[a.id]}
            selected={mentionedAgentIds.has(a.id)}
            isImplicitHit={!isExplicit && implicitTargetIds.has(a.id)}
            summaryKind={summaryKind}
            onToggle={() => onToggleAgent(a)}
          />
        ))}
      </div>

      {showAllRow && (
        <>
          <div className="member-pop-sep" />

          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={mentionedAll}
            className={`member-pop-row${mentionedAll ? " is-selected" : ""}`}
            onClick={onToggleAll}
          >
            <span className="member-pop-left">
              <span className="member-pop-all-ico">
                <Users size={13.5} />
              </span>
              <span className="member-pop-name">
                {isCatGroup ? L("所有人", "Everyone") : L("全体成员", "All members")}
              </span>
              <span className="member-pop-sub">
                {isCatGroup
                  ? L("仅提醒群友 · 不唤醒猫", "Notify people only")
                  : L("@all 并行", "@all parallel")}
              </span>
            </span>
            {mentionedAll && <Check size={13} className="member-pop-check" />}
          </button>
        </>
      )}
    </div>
  );
}

function resolveMentionTriggerTitle(
  summary: ReturnType<typeof summarizeRoutingPreview>,
  mentionedAll: boolean,
  selectedAgents: Agent[],
  L: (zh: string, en: string) => string,
): string {
  if (summary.kind !== "empty") return summary.tooltip;
  if (mentionedAll) return L("已选全体成员", "All members selected");
  if (selectedAgents.length > 0) {
    return L(
      `已选：${selectedAgents.map((a) => a.displayName).join("、")}`,
      `Selected: ${selectedAgents.map((a) => a.displayName).join(", ")}`,
    );
  }
  return L("选择要呼叫的成员", "Mention members");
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
    hasExplicitDraft, isExplicit, explicitTargets, stackAgents, overflowCount,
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

  if (agents.length === 0 && (!isCatGroup || isDirectFriendChat)) return null;

  const view = computeMentionPickerDisplay(agents, selectedAgents, mentionedAll, summary, isCatGroup);
  const triggerTitle = resolveMentionTriggerTitle(summary, mentionedAll, selectedAgents, L);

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
        />
      </button>

      {open && (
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
      )}
    </div>
  );
}
