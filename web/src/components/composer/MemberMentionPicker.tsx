import { ArrowUpRight, AtSign, Check, Users } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Agent, DetectedHarness, RoutingDecision } from "../../lib/api";
import {
  clearFriendTargetsInDraft,
  friendDirectTargetToAgent,
  toggleFriendTargetInDraft,
  type FriendDirectTarget,
} from "../../lib/friendDirect";
import { isGroupRemoteCatAgent } from "../../lib/groupMentions";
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
import "./MemberMentionPicker.css";

interface MemberMentionPickerProps {
  agents: Agent[];
  isCatGroup?: boolean;
  friendTargets?: readonly FriendDirectTarget[];
  activeDirectTarget?: FriendDirectTarget | null;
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
          <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
        </span>
      ))}
      {overflowCount > 0 && <span className="mention-stack-more">+{overflowCount}</span>}
    </span>
  );
}

function MentionTriggerContent({
  agents,
  summary,
  activeDirectTarget,
  isExplicit,
  isAllExplicit,
  explicitTargets,
  stackAgents,
  overflowCount,
}: {
  agents: Agent[];
  summary: ReturnType<typeof summarizeRoutingPreview>;
  activeDirectTarget?: FriendDirectTarget | null;
  isExplicit: boolean;
  isAllExplicit: boolean;
  explicitTargets: Agent[];
  stackAgents: Agent[];
  overflowCount: number;
}) {
  const { L } = useI18n();
  if (activeDirectTarget) {
    const label = activeDirectTarget.catName || activeDirectTarget.friendName;
    return (
      <>
        <ArrowUpRight size={13} className="mention-picker-ico is-friend-ico" />
        <span className="mention-picker-prefix is-friend">{L("本条直传", "Direct")}</span>
        <AgentAvatar agent={friendDirectTargetToAgent(activeDirectTarget)} size={AVATAR_SIZE.compact} />
        <span className="mention-picker-name">{label}</span>
        {activeDirectTarget.status === "offline" && (
          <span className="mention-picker-meta is-friend-offline">· {L("离线", "Offline")}</span>
        )}
      </>
    );
  }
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
        <span className="mention-picker-name">{targetNameLabel(explicitTargets, isAllExplicit)}</span>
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
        <span className="mention-picker-name">{targetNameLabel(summary.targets, false)}</span>
      </>
    );
  }
  if (summary.kind === "fallback") {
    return (
      <>
        <span className="mention-picker-prefix">{L("发给", "To")}</span>
        <AvatarStack agents={stackAgents} overflowCount={overflowCount} />
        <span className="mention-picker-name">{targetNameLabel(summary.targets, false)}</span>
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
  const isRemoteGroupCat = isCatGroup && isGroupRemoteCatAgent(agent);
  const spec = resolveFormattedAgentRuntime(agent, harnesses, effortOverride);
  const quotaHint = !isRemoteGroupCat && agent.quotaExhausted
    ? agent.quotaExhaustedReason || L("额度已耗尽", "Quota exhausted")
    : "";
  const rowTitle = isRemoteGroupCat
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
        <AgentAvatar agent={agent} size={AVATAR_SIZE.control} showHarnessCorner={!isRemoteGroupCat} />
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
            {isRemoteGroupCat ? (
              <span className="member-pop-model">
                {L(`@${agent.name} · 群友的猫`, `@${agent.name} · Peer's cat`)}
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
        {!isRemoteGroupCat && spec.effortPart && (
          <span
            className={`runtime-effort-kbd${spec.effortSource === "topic" ? " is-overridden" : ""}`}
            data-effort-tier={spec.effortTier ?? undefined}
          >
            {spec.effortPart}
          </span>
        )}
        {selected && <Check size={13} className="member-pop-check" />}
      </span>
    </button>
  );
}

function formatFriendLinkShort(
  target: FriendDirectTarget,
  L: (zh: string, en: string) => string,
): string {
  if (target.status === "lan") {
    return target.latencyMs ? L(`内网 ${target.latencyMs}ms`, `LAN ${target.latencyMs}ms`) : L("内网直连", "LAN");
  }
  if (target.status === "relay") {
    return target.latencyMs ? L(`中继 ${target.latencyMs}ms`, `Relay ${target.latencyMs}ms`) : L("中继在线", "Relay");
  }
  return L("离线", "Offline");
}

function FriendDirectMenuSection({
  friendTargets,
  activeDirectTarget,
  onSelectFriendTarget,
}: {
  friendTargets: readonly FriendDirectTarget[];
  activeDirectTarget?: FriendDirectTarget | null;
  onSelectFriendTarget: (target: FriendDirectTarget) => void;
}) {
  const { L } = useI18n();
  if (friendTargets.length === 0) return null;
  const first = friendTargets[0];
  return (
    <>
      <div className="member-pop-head">
        <span>{L("直传对方猫（本条生效）", "Direct to friend's cat (this message)")}</span>
        <span className={`member-pop-friend-status is-${first.status}`}>
          <span className="member-pop-friend-dot" aria-hidden="true" />
          <span>{formatFriendLinkShort(first, L)}</span>
        </span>
      </div>
      <div className="member-pop-friend-list">
        {friendTargets.map((ft) => {
          const picked = activeDirectTarget?.id === ft.id && activeDirectTarget.handle === ft.handle;
          return (
            <button
              key={`${ft.friendDeviceId}:${ft.id}`}
              type="button"
              role="menuitemcheckbox"
              aria-checked={picked}
              className={`member-pop-row is-member${picked ? " is-selected" : ""}`}
              onClick={() => onSelectFriendTarget(ft)}
            >
              <span className="member-pop-left">
                <AgentAvatar agent={friendDirectTargetToAgent(ft)} size={AVATAR_SIZE.control} />
                <span className="member-pop-stack">
                  <span className="member-pop-top">
                    <span className="member-pop-name">{ft.catName || ft.friendName}</span>
                    {ft.isDefault && (
                      <span className="member-pop-default">{L("默认接待", "Default")}</span>
                    )}
                  </span>
                  <span className="member-pop-sub">
                    <span className="member-pop-model">
                      {ft.role
                        ? `${ft.role} · ${ft.friendName}`
                        : L(`@${ft.handle} · 跨机纯文本直传`, `@${ft.handle} · Direct text`)}
                    </span>
                  </span>
                </span>
              </span>
              <span className="member-pop-right">
                {picked ? <Check size={13} className="member-pop-check" /> : <ArrowUpRight size={13} className="mention-picker-ico" />}
              </span>
            </button>
          );
        })}
      </div>
      <div className="member-pop-sep" />
    </>
  );
}

interface MentionPickerMenuProps {
  agents: Agent[];
  isCatGroup: boolean;
  friendTargets: readonly FriendDirectTarget[];
  activeDirectTarget?: FriendDirectTarget | null;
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
  onSelectFriendTarget: (target: FriendDirectTarget) => void;
}

function MentionPickerMenu({
  agents,
  isCatGroup,
  friendTargets,
  activeDirectTarget,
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
  onSelectFriendTarget,
}: MentionPickerMenuProps) {
  const { L } = useI18n();
  return (
    <div
      className={`member-pop${placement === "down" ? " is-down" : " is-up"}`}
      role="menu"
      aria-label={L("选择要呼叫的成员", "Select members to mention")}
    >
      <FriendDirectMenuSection
        friendTargets={friendTargets}
        activeDirectTarget={activeDirectTarget}
        onSelectFriendTarget={onSelectFriendTarget}
      />

      <div className="member-pop-head">
        <span>
          {isCatGroup
            ? L("群内可唤醒的猫", "Cats in this group")
            : friendTargets.length > 0
              ? L("本机成员（代转或协作）", "Local members (relay / discuss)")
              : L("选择要呼叫的成员", "Mention members")}
        </span>
        {hasExplicitDraft || summaryKind === "explicit" || Boolean(activeDirectTarget) ? (
          <button type="button" className="member-pop-clear" onClick={onClearAll}>
            {L("清空", "Clear")}
          </button>
        ) : (
          <span>{L("可多选", "Multi-select")}</span>
        )}
      </div>

      <div className="member-pop-list">
        {agents.map((a) => (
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

      {!isCatGroup && (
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
              <span className="member-pop-name">{L("全体成员", "All members")}</span>
              <span className="member-pop-sub">{L("@all 并行", "@all parallel")}</span>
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
  if (mentionedAll) return L("已呼叫：全体成员（点击调整）", "Mentioning: All members (click to change)");
  if (selectedAgents.length > 0) {
    return L(
      `已呼叫：${selectedAgents.map((a) => a.displayName).join("、")}（点击调整）`,
      `Mentioning: ${selectedAgents.map((a) => a.displayName).join(", ")} (click to change)`,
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
  open: boolean,
  activeDirectTarget?: FriendDirectTarget | null,
) {
  const hasExplicitDraft = mentionedAll || selectedAgents.length > 0;
  const isExplicit = summary.kind === "explicit" || (summary.kind === "empty" && hasExplicitDraft);
  const explicitTargets =
    summary.kind === "explicit" ? summary.targets : mentionedAll ? agents : selectedAgents;
  const displayTargets =
    summary.kind === "fallback" || summary.kind === "steer" ? summary.targets : explicitTargets;
  const stackAgents = displayTargets.slice(0, 4);
  const overflowCount = Math.max(0, displayTargets.length - 4);
  const isAllExplicit =
    isExplicit && (summary.kind === "explicit" ? summary.allSelected : mentionedAll);
  const implicitTargetIds = new Set(
    summary.kind === "fallback" || summary.kind === "steer" ? summary.targets.map((a) => a.id) : [],
  );
  const triggerClass = [
    "mention-picker-trigger",
    open ? "is-open" : "",
    activeDirectTarget
      ? activeDirectTarget.status === "offline"
        ? "is-friend-offline"
        : "is-friend-direct"
      : "",
    !activeDirectTarget && isExplicit ? "is-active" : "",
    !activeDirectTarget && !isExplicit && summary.kind === "steer" ? "is-steer" : "",
    !activeDirectTarget && !isExplicit && summary.kind === "fallback" ? "is-preview" : "",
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
  friendTargets = [],
  activeDirectTarget = null,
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

  if (agents.length === 0 && friendTargets.length === 0) return null;

  const view = computeMentionPickerDisplay(
    agents,
    selectedAgents,
    mentionedAll,
    summary,
    open,
    activeDirectTarget,
  );
  const triggerTitle = activeDirectTarget
    ? L(
        `本条将直接发给 ${activeDirectTarget.displayLabel}（不经本机猫推理，点击切换）`,
        `This message will be sent directly to ${activeDirectTarget.displayLabel} (click to change)`,
      )
    : resolveMentionTriggerTitle(summary, mentionedAll, selectedAgents, L);

  return (
    <div className="mention-picker-wrap" ref={wrapRef}>
      <button
        type="button"
        className={view.triggerClass}
        aria-expanded={open}
        aria-haspopup="menu"
        title={triggerTitle}
        onClick={() => setOpen((v) => !v)}
      >
        <MentionTriggerContent
          agents={agents}
          summary={summary}
          activeDirectTarget={activeDirectTarget}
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
          friendTargets={friendTargets}
          activeDirectTarget={activeDirectTarget}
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
            const withoutFriends = clearFriendTargetsInDraft(draft, friendTargets);
            onDraftChange(clearMentionsInDraft(withoutFriends, agents, presets));
            onFocusInput?.();
          }}
          onToggleAgent={(agent) => {
            const withoutFriends = clearFriendTargetsInDraft(draft, friendTargets);
            onDraftChange(toggleAgentMentionInDraft(withoutFriends, agent, agents, presets));
            onFocusInput?.();
          }}
          onToggleAll={() => {
            const withoutFriends = clearFriendTargetsInDraft(draft, friendTargets);
            onDraftChange(toggleAllMentionInDraft(withoutFriends, agents, presets));
            onFocusInput?.();
          }}
          onSelectFriendTarget={(target) => {
            const withoutLocal = clearMentionsInDraft(draft, agents, presets);
            onDraftChange(toggleFriendTargetInDraft(withoutLocal, target, friendTargets));
            setOpen(false);
            onFocusInput?.();
          }}
        />
      )}
    </div>
  );
}
