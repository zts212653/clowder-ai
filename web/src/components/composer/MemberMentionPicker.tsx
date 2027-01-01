import { AtSign, Check, Users } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { isAgentReady, type Agent, type DetectedHarness, type RoutingDecision } from "../../lib/api";
import { isGroupHumanAgent, isGroupRemoteCatAgent } from "../../lib/groupMentions";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import {
  clearMentionsInDraft,
  inspectDraftMentions,
  toggleAgentMentionInDraft,
  toggleAllMentionInDraft,
} from "../../lib/mentionDraft";
import { resolveRecipientTooltip, summarizeRoutingPreview } from "../../lib/routingPreview";
import { useUIStyle } from "../../lib/uiStyle";
import { AVATAR_SIZE, AgentAvatar, resolveFormattedAgentRuntime } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { LoopIcon, LoopTextEditor, type LoopKind } from "../../ui/LoopTag";
import "./MemberMentionPicker.css";

/** Lead and RSI controls for the menu. Left out where a topic has no Lead: groups, friend chats, Companion. */
export interface RecipientLeadControls {
  leadAgent: Agent | null;
  rsi: boolean;
  rsiRetrying?: boolean;
  /** An empty id removes the Lead, which also stops RSI or Fresh Loop. */
  onSetLead: (agentId: string) => void | Promise<void>;
  /** RSI needs a Lead, so turning it on among equals also names one. */
  onToggleRsi: (enabled: boolean, leadAgentId?: string) => void | Promise<void>;
  /** Fresh Loop, which the server keeps exclusive with RSI. Left out where the topic does not exist yet. */
  fresh?: {
    on: boolean;
    prompt: string;
    onStart: (prompt: string, leadAgentId?: string) => void | Promise<void>;
    onStop: () => void | Promise<void>;
  };
}

function runningLoop(lead?: RecipientLeadControls): LoopKind | null {
  return lead?.rsi ? "rsi" : lead?.fresh?.on ? "fresh" : null;
}

interface MemberMentionPickerProps {
  agents: Agent[];
  lead?: RecipientLeadControls;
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
  loop,
  isExplicit,
  isAllExplicit,
  explicitTargets,
  stackAgents,
  overflowCount,
  nameRef,
}: {
  agents: Agent[];
  summary: ReturnType<typeof summarizeRoutingPreview>;
  loop: LoopKind | null;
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
    const tag = loop === "rsi" ? "RSI" : loop === "fresh" ? L("冷启", "Fresh") : summary.shortTag;
    return (
      <>
        <span className="mention-picker-prefix">{L("发给", "To")}</span>
        <AvatarStack agents={stackAgents} overflowCount={overflowCount} />
        <span ref={nameRef} className="mention-picker-name">{targetNameLabel(summary.targets, false)}</span>
        {tag && <span className="mention-picker-meta">· {tag}</span>}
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

/** Shows "Lead" at rest and swaps to the action on hover, in the same spot, so nothing in the row moves. */
function MemberLeadButton({
  agent,
  isLead,
  loop,
  onClick,
}: {
  agent: Agent;
  isLead: boolean;
  loop: LoopKind | null;
  onClick: () => void;
}) {
  const { L } = useI18n();
  return (
    <button
      type="button"
      role="menuitem"
      className="member-pop-lead"
      aria-label={
        isLead
          ? L(`取消 ${agent.displayName} 的统筹`, `Remove ${agent.displayName} as Lead`)
          : L(`设 ${agent.displayName} 为统筹`, `Make ${agent.displayName} the Lead`)
      }
      title={
        isLead && loop
          ? loop === "rsi"
            ? L("会一起关掉 RSI", "Also turns RSI off")
            : L("会一起关掉冷启循环", "Also stops Fresh Loop")
          : undefined
      }
      onClick={onClick}
    >
      {isLead && <span className="is-state">{L("统筹", "Lead")}</span>}
      <span className="is-act">{isLead ? L("取消统筹", "Remove Lead") : L("设为统筹", "Make Lead")}</span>
    </button>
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
  lead,
  onSetLead,
  onToggle,
}: {
  agent: Agent;
  isCatGroup: boolean;
  harnesses: DetectedHarness[];
  effortOverride?: string;
  selected: boolean;
  isImplicitHit: boolean;
  summaryKind: ReturnType<typeof summarizeRoutingPreview>["kind"];
  lead?: RecipientLeadControls;
  onSetLead: (agentId: string) => void;
  onToggle: () => void;
}) {
  const { L } = useI18n();
  // After a click the row rests on its new state; the opposite action waits for the pointer to come back.
  const [settled, setSettled] = useState(false);
  const isHuman = isCatGroup && isGroupHumanAgent(agent);
  const isRemoteGroupCat = isCatGroup && isGroupRemoteCatAgent(agent);
  const isLead = lead?.leadAgent?.id === agent.id;
  const ready = isCatGroup || isAgentReady(agent);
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
  const routeTag = selected || !isImplicitHit
    ? ""
    : summaryKind === "steer"
      ? L("实时插话", "Steer")
      : isLead
        ? ""
        : L("当前默认", "Default");
  const rowClass = [
    "member-pop-row is-member",
    selected ? "is-selected" : "",
    quotaHint || !ready ? "is-dimmed" : "",
    isLead ? "is-lead" : "",
    settled ? "is-settled" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div role="none" className={rowClass} onMouseLeave={() => setSettled(false)}>
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={selected}
        title={rowTitle}
        className="member-pop-pick"
        disabled={!ready}
        onClick={onToggle}
      >
        {isHuman ? (
          <HumanAvatar name={agent.displayName || agent.name} avatar={agent.avatar} size={AVATAR_SIZE.control} />
        ) : (
          <AgentAvatar agent={agent} size={AVATAR_SIZE.control} showHarnessCorner={!isRemoteGroupCat} />
        )}
        <span className="member-pop-stack">
          <span className="member-pop-top">
            <span className="member-pop-name">{agent.displayName}</span>
            {selected && <Check size={13} className="member-pop-check" />}
            {quotaHint && (
              <span className="member-pop-quota-tag" title={quotaHint}>
                {L("额度耗尽", "Quota out")}
              </span>
            )}
            {!ready && <span className="member-pop-quota-tag">{L("未就绪", "Not ready")}</span>}
            {routeTag && <span className="member-pop-default">{routeTag}</span>}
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
                <span className="member-pop-x" aria-hidden="true">·</span>
                <span className="member-pop-model">
                  {spec.modelShortLabel || L("默认模型", "Default model")}
                </span>
                {spec.effortPart && (
                  <span
                    className={`runtime-effort-kbd${spec.effortSource === "topic" ? " is-overridden" : ""}`}
                    data-effort-tier={spec.effortTier ?? undefined}
                    title={spec.effortTitle || undefined}
                  >
                    {spec.effortPart}
                  </span>
                )}
              </>
            )}
          </span>
        </span>
      </button>
      {lead && (
        <MemberLeadButton
          agent={agent}
          isLead={isLead}
          loop={runningLoop(lead)}
          onClick={() => {
            setSettled(true);
            onSetLead(isLead ? "" : agent.id);
          }}
        />
      )}
    </div>
  );
}

function MentionPickerHead({
  isCatGroup,
  isDirectFriendChat,
  canClear,
  lead,
  writingPrompt,
  onClearAll,
  onToggleRsi,
  onToggleFresh,
}: {
  isCatGroup: boolean;
  isDirectFriendChat: boolean;
  canClear: boolean;
  lead?: RecipientLeadControls;
  /** The Fresh Loop prompt has taken the list's place. */
  writingPrompt: boolean;
  onClearAll: () => void;
  onToggleRsi: () => void;
  onToggleFresh: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="member-pop-head">
      {writingPrompt ? (
        <span className="member-pop-to">{L("每轮引导词", "Per-round prompt")}</span>
      ) : (
        <span className="member-pop-to">
          {isCatGroup
            ? isDirectFriendChat
              ? L("对话中可唤醒的猫", "Cats in this chat")
              : L("提醒群友或唤醒猫", "Mention people or cats")
            : L("发给", "To")}
          {canClear ? (
            <button type="button" className="member-pop-clear" onClick={onClearAll}>
              {L("清空", "Clear")}
            </button>
          ) : (
            <em>{L("（可多选）", " (multi-select)")}</em>
          )}
        </span>
      )}
      {lead?.fresh && (
        <LoopSwitch
          kind="fresh"
          on={lead.fresh.on}
          pending={writingPrompt}
          label={L("冷启", "Fresh")}
          title={L("冷启循环：每轮重开新会话，只给引导词和你的新消息", "Fresh Loop: a clean session each round, given only the prompt and your new messages")}
          onClick={onToggleFresh}
        />
      )}
      {lead && (
        <LoopSwitch
          kind="rsi"
          on={lead.rsi}
          retrying={lead.rsiRetrying}
          label="RSI"
          title={L("汇报后不收工，一轮接一轮做到你喊停", "Keeps going round after round until you stop it")}
          onClick={onToggleRsi}
        />
      )}
    </div>
  );
}

function LoopSwitch({
  kind,
  on,
  pending = false,
  retrying = false,
  label,
  title,
  onClick,
}: {
  kind: LoopKind;
  on: boolean;
  pending?: boolean;
  retrying?: boolean;
  label: string;
  title: string;
  onClick: () => void;
}) {
  const { L } = useI18n();
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      className={[
        "member-pop-loop",
        kind === "fresh" ? "is-fresh" : "",
        on ? "is-on" : "",
        pending ? "is-pending" : "",
        on && retrying ? "is-retrying" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      title={on ? L("关掉后，做完手上这一轮就停", "Turn off to stop after the current round") : title}
      onClick={onClick}
    >
      <LoopIcon kind={kind} size={14} />
      {label}
      <span className={`toggle-switch${on ? " is-on" : ""}`} aria-hidden="true" />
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
  /** Who leads if RSI or Fresh Loop is turned on among equals. */
  pickNextLead: () => string;
  lead?: RecipientLeadControls;
  onFocusInput?: () => void;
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
  pickNextLead,
  lead,
  onFocusInput,
  onClearAll,
  onToggleAgent,
  onToggleAll,
}: MentionPickerMenuProps) {
  const { L } = useI18n();
  const [writingPrompt, setWritingPrompt] = useState(false);
  const savingRef = useRef(false);
  const save = async (action: () => void | Promise<void>) => {
    onFocusInput?.();
    if (savingRef.current) return;
    savingRef.current = true;
    try {
      await action();
    } finally {
      savingRef.current = false;
    }
  };
  const groupHumans = isCatGroup ? agents.filter((a) => isGroupHumanAgent(a)) : [];
  const cats = isCatGroup ? agents.filter((a) => !isGroupHumanAgent(a)) : agents;
  // A Lead whose CLI went missing stays listed, or there would be nowhere left to remove it.
  const offlineLead = lead?.leadAgent && !cats.some((a) => a.id === lead.leadAgent?.id) ? [lead.leadAgent] : [];
  const showAllRow = !isCatGroup || !isDirectFriendChat;
  const fresh = lead?.fresh;
  return (
    <div
      className={`member-pop${placement === "down" ? " is-down" : " is-up"}${writingPrompt ? " is-writing" : ""}`}
      role={writingPrompt ? "dialog" : "menu"}
      aria-label={L("选择要呼叫的成员", "Select members to mention")}
    >
      <MentionPickerHead
        isCatGroup={isCatGroup}
        isDirectFriendChat={isDirectFriendChat}
        canClear={hasExplicitDraft || summaryKind === "explicit"}
        lead={lead}
        writingPrompt={writingPrompt}
        onClearAll={onClearAll}
        onToggleRsi={() => {
          setWritingPrompt(false);
          if (lead) void save(() => lead.onToggleRsi(!lead.rsi, lead.leadAgent ? undefined : pickNextLead()));
        }}
        onToggleFresh={() => {
          if (fresh?.on) void save(fresh.onStop);
          else setWritingPrompt((v) => !v);
        }}
      />

      {writingPrompt && fresh && (
        <div
          className="member-pop-prompt"
          onKeyDown={(e) => {
            if (e.key !== "Escape" || isImeComposing(e)) return;
            e.stopPropagation();
            setWritingPrompt(false);
          }}
        >
          <LoopTextEditor
            kind="fresh"
            starting
            initial={fresh.prompt}
            onDone={() => setWritingPrompt(false)}
            onSave={(prompt) => save(() => fresh.onStart(prompt, lead.leadAgent ? undefined : pickNextLead()))}
          />
        </div>
      )}

      <div className="member-pop-list">
        {[...groupHumans, ...offlineLead, ...cats].map((a) => (
          <MentionPickerMemberRow
            key={a.id}
            agent={a}
            isCatGroup={isCatGroup}
            harnesses={harnesses}
            effortOverride={agentEfforts?.[a.id]}
            selected={mentionedAgentIds.has(a.id)}
            isImplicitHit={!isExplicit && implicitTargetIds.has(a.id)}
            summaryKind={summaryKind}
            lead={lead}
            onSetLead={(id) => {
              if (lead) void save(() => lead.onSetLead(id));
            }}
            onToggle={() => onToggleAgent(a)}
          />
        ))}
      </div>

      {showAllRow && (
        <button
          type="button"
          role="menuitemcheckbox"
          aria-checked={mentionedAll}
          className={`member-pop-row is-all${mentionedAll ? " is-selected" : ""}`}
          onClick={onToggleAll}
        >
          <span className="member-pop-all-ico">
            <Users size={13.5} />
          </span>
          <span className="member-pop-name">
            {isCatGroup ? L("所有人", "Everyone") : L("全体成员", "All members")}
          </span>
          {mentionedAll && <Check size={13} className="member-pop-check" />}
          <span className="member-pop-sub">
            {isCatGroup
              ? L("仅提醒群友 · 不唤醒猫", "Notify people only")
              : L("@all 并行", "@all parallel")}
          </span>
        </button>
      )}
    </div>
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
  lead,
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
  const leadId = lead?.leadAgent?.id;
  const lastLeadRef = useRef("");
  useEffect(() => {
    if (leadId) lastLeadRef.current = leadId;
  }, [leadId]);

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
          loop={summary.targets[0]?.id === lead?.leadAgent?.id ? runningLoop(lead) : null}
          isExplicit={view.isExplicit}
          isAllExplicit={view.isAllExplicit}
          explicitTargets={view.explicitTargets}
          stackAgents={view.stackAgents}
          overflowCount={view.overflowCount}
          nameRef={nameRef}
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
          pickNextLead={() =>
            agents.find((a) => a.id === lastLeadRef.current)?.id ?? summary.targets[0]?.id ?? agents[0]?.id ?? ""
          }
          lead={lead}
          onFocusInput={onFocusInput}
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
