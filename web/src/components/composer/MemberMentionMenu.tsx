import { Check, Users } from "lucide-react";
import type { Agent, DetectedHarness } from "../../lib/api";
import { isGroupHumanAgent, isGroupRemoteCatAgent } from "../../lib/groupMentions";
import { useI18n } from "../../lib/i18n";
import type { summarizeRoutingPreview } from "../../lib/routingPreview";
import { AVATAR_SIZE, AgentAvatar, resolveFormattedAgentRuntime } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import "./MemberMentionMenu.css";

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

export interface MentionPickerMenuProps {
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

export function MentionPickerMenu({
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

      <div className="member-pop-list pop-scroll">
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
            className={`member-pop-row member-pop-all-row${mentionedAll ? " is-selected" : ""}`}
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
