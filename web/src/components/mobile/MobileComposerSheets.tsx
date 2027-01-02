import { AtSign, Check, Infinity as InfinityIcon, Square, Users, X } from "lucide-react";
import type { CSSProperties } from "react";
import type { Agent, DetectedHarness } from "../../lib/api";
import { isGroupHumanAgent, isGroupRemoteCatAgent } from "../../lib/groupMentions";
import { useI18n } from "../../lib/i18n";
import {
  computeNextAgentEfforts,
  formatEffortShort,
  resolveAgentEffortMeta,
  resolveAgentTopicEffort,
  resolveEffortTier,
} from "../../lib/topicEffort";
import { AVATAR_SIZE, AgentAvatar, resolveFormattedAgentRuntime } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { MobileBottomSheet } from "./MobileBottomSheet";
import "./MobileComposerSheets.css";

export interface MobileMentionSheetProps {
  open: boolean;
  onClose: () => void;
  isCatGroup?: boolean;
  isDirectFriendChat?: boolean;
  hasExplicitMention: boolean;
  mentionedAll: boolean;
  mentionedAgentIds: Set<string>;
  readyAgents: Agent[];
  routingTargets: Agent[];
  harnesses: DetectedHarness[];
  agentEfforts: Record<string, string>;
  onClearAll: () => void;
  onToggleAll: () => void;
  onToggleAgent: (agent: Agent) => void;
}

function MobileMentionAgentList({
  readyAgents,
  isCatGroup,
  mentionedAll,
  mentionedAgentIds,
  harnesses,
  agentEfforts,
  onToggleAgent,
}: Pick<
  MobileMentionSheetProps,
  "readyAgents" | "isCatGroup" | "mentionedAll" | "mentionedAgentIds" | "harnesses" | "agentEfforts" | "onToggleAgent"
>) {
  const { L } = useI18n();
  return (
    <div className="m-bs-group">
      {readyAgents.map((a, idx) => {
        const isHuman = Boolean(isCatGroup && isGroupHumanAgent(a));
        const isRemoteCat = Boolean(isCatGroup && isGroupRemoteCatAgent(a));
        const selected = (!isCatGroup && mentionedAll) || mentionedAgentIds.has(a.id);
        const spec = resolveFormattedAgentRuntime(a, harnesses, agentEfforts[a.id]);
        const subText = isHuman
          ? a.model === "online"
            ? L(`@${a.name} · 在线 · 仅提醒`, `@${a.name} · Online · notify only`)
            : L(`@${a.name} · 离线 · 仅提醒`, `@${a.name} · Offline · notify only`)
          : isRemoteCat
            ? L(`@${a.name} · 对方的猫`, `@${a.name} · Peer's cat`)
            : isCatGroup
              ? `${L("我的猫", "My cat")} · ${spec.shortModelPart || spec.harnessLabel}`
              : spec.shortModelPart || spec.harnessLabel;
        return (
          <div key={a.id}>
            {idx > 0 && <div className="m-bs-div" />}
            <button
              type="button"
              className={`m-bs-row${selected ? " is-selected" : ""}`}
              onClick={() => onToggleAgent(a)}
            >
              {isHuman ? (
                <HumanAvatar name={a.displayName || a.name} avatar={a.avatar} size={AVATAR_SIZE.control} />
              ) : (
                <AgentAvatar agent={a} size={AVATAR_SIZE.control} showHarnessCorner={!isRemoteCat} />
              )}
              <span className="m-bs-row-main">
                <span className="m-bs-row-title-line">
                  <span className="m-bs-row-title">{a.displayName}</span>
                  {!isHuman && !isRemoteCat && spec.effortPart && (
                    <span
                      className={`runtime-effort-kbd is-compact${spec.effortSource === "topic" ? " is-overridden" : ""}`}
                      data-effort-tier={spec.effortTier ?? undefined}
                      title={spec.effortTitle || undefined}
                    >
                      {spec.effortPart}
                    </span>
                  )}
                </span>
                <span className="m-bs-row-sub">{subText}</span>
              </span>
              {selected && <Check size={14} className="m-check-ico" />}
            </button>
          </div>
        );
      })}
    </div>
  );
}

function MobileMentionQuickOptions({
  isCatGroup,
  isDirectFriendChat,
  hasExplicitMention,
  mentionedAll,
  readyAgentsCount,
  routingTargets,
  onClearAndClose,
  onToggleAll,
}: {
  isCatGroup?: boolean;
  isDirectFriendChat?: boolean;
  hasExplicitMention: boolean;
  mentionedAll: boolean;
  readyAgentsCount: number;
  routingTargets: Agent[];
  onClearAndClose: () => void;
  onToggleAll: () => void;
}) {
  const { L } = useI18n();
  const showAll = isCatGroup ? !isDirectFriendChat : readyAgentsCount > 1;
  return (
    <div className="m-bs-group">
      {!isCatGroup && (
        <button
          type="button"
          className={`m-bs-row${!hasExplicitMention ? " is-selected" : ""}`}
          onClick={onClearAndClose}
        >
          <span className="m-bs-row-ico">
            <AtSign size={14} />
          </span>
          <span className="m-bs-row-main">
            <span className="m-bs-row-title">{L("自动路由（默认）", "Auto routing (default)")}</span>
            <span className="m-bs-row-sub">
              {routingTargets.length > 0 && !hasExplicitMention
                ? L(
                    `当前将由 ${routingTargets.map((a) => a.displayName).join("、")} 响应`,
                    `Will route to ${routingTargets.map((a) => a.displayName).join(", ")}`,
                  )
                : L(
                    "按话题统筹或最近对话成员自动响应",
                    "Routes automatically to the topic lead or recent responder",
                  )}
            </span>
          </span>
          {!hasExplicitMention && <Check size={14} className="m-check-ico" />}
        </button>
      )}

      {showAll && (
        <>
          {!isCatGroup && <div className="m-bs-div" />}
          <button
            type="button"
            className={`m-bs-row${mentionedAll ? " is-selected" : ""}`}
            onClick={onToggleAll}
          >
            <span className="m-bs-row-ico">
              <Users size={14} />
            </span>
            <span className="m-bs-row-main">
              <span className="m-bs-row-title">
                {isCatGroup
                  ? L("@所有人（提醒全体群友）", "@everyone (Notify all members)")
                  : L("@all 全体可用成员", "@all All available members")}
              </span>
              <span className="m-bs-row-sub">
                {isCatGroup
                  ? L("仅提醒群友，不会唤醒任何猫", "Notify people only, won't wake any cats")
                  : L(
                      `并行呼叫全部 ${readyAgentsCount} 位成员`,
                      `Call all ${readyAgentsCount} members in parallel`,
                    )}
              </span>
            </span>
            {mentionedAll && <Check size={14} className="m-check-ico" />}
          </button>
        </>
      )}
    </div>
  );
}

export function MobileMentionSheet({
  open,
  onClose,
  isCatGroup = false,
  isDirectFriendChat = false,
  hasExplicitMention,
  mentionedAll,
  mentionedAgentIds,
  readyAgents,
  routingTargets,
  harnesses,
  agentEfforts,
  onClearAll,
  onToggleAll,
  onToggleAgent,
}: MobileMentionSheetProps) {
  const { L } = useI18n();
  return (
    <MobileBottomSheet
      open={open}
      onClose={onClose}
      ariaLabel={L("选择呼叫成员", "Choose members to call")}
      header={
        <>
          <h3>
            {isCatGroup
              ? isDirectFriendChat
                ? L("选择要唤醒的猫", "Choose cats to wake")
                : L("提醒群友或唤醒猫", "Mention people or cats")
              : L("选择呼叫成员", "Choose members to call")}
          </h3>
          <div className="m-bs-head-right">
            {hasExplicitMention && (
              <button type="button" className="btn subtle btn-sm" onClick={onClearAll}>
                {isCatGroup ? L("清空", "Clear") : L("恢复自动", "Auto")}
              </button>
            )}
            <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
              <X size={16} />
            </button>
          </div>
        </>
      }
    >
      <MobileMentionQuickOptions
        isCatGroup={isCatGroup}
        isDirectFriendChat={isDirectFriendChat}
        hasExplicitMention={hasExplicitMention}
        mentionedAll={mentionedAll}
        readyAgentsCount={readyAgents.length}
        routingTargets={routingTargets}
        onClearAndClose={() => {
          onClearAll();
          onClose();
        }}
        onToggleAll={onToggleAll}
      />

      <div className="m-bs-sec">
        <span>{L("点选成员（支持多选）", "Select members (multi-select)")}</span>
        <span>{L(`${readyAgents.length} 位就绪`, `${readyAgents.length} ready`)}</span>
      </div>

      <MobileMentionAgentList
        readyAgents={readyAgents}
        isCatGroup={isCatGroup}
        mentionedAll={mentionedAll}
        mentionedAgentIds={mentionedAgentIds}
        harnesses={harnesses}
        agentEfforts={agentEfforts}
        onToggleAgent={onToggleAgent}
      />
    </MobileBottomSheet>
  );
}

function MobileEffortAgentTabs({
  effortCapableAgents,
  activeEffortAgentId,
  effortMetaById,
  agentEfforts,
  onSelectTab,
}: {
  effortCapableAgents: Agent[];
  activeEffortAgentId: string;
  effortMetaById: Map<string, ReturnType<typeof resolveAgentEffortMeta>>;
  agentEfforts: Record<string, string>;
  onSelectTab: (agentId: string) => void;
}) {
  const { L } = useI18n();
  if (effortCapableAgents.length <= 1) return null;
  return (
    <div
      className="m-effort-agent-tabs no-scrollbar"
      role="tablist"
      aria-label={L("切换成员", "Switch member")}
    >
      {effortCapableAgents.map((a) => {
        const isAct = a.id === activeEffortAgentId;
        const eff = resolveAgentTopicEffort(a, agentEfforts, effortMetaById.get(a.id));
        return (
          <button
            key={a.id}
            type="button"
            role="tab"
            aria-selected={isAct}
            className={`m-effort-agent-tab${isAct ? " is-active" : ""}`}
            onClick={() => onSelectTab(a.id)}
          >
            <AgentAvatar agent={a} size={AVATAR_SIZE.compact} showHarnessCorner />
            <span className="m-effort-agent-name">{a.displayName}</span>
            {eff.tabLabel && (
              <span
                className={`runtime-effort-kbd is-compact${eff.override ? " is-overridden" : ""}`}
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

function MobileEffortCard({
  agent,
  meta,
  agentEfforts,
  harnesses,
  onChangeAgentEfforts,
}: {
  agent: Agent;
  meta: ReturnType<typeof resolveAgentEffortMeta>;
  agentEfforts: Record<string, string>;
  harnesses: DetectedHarness[];
  onChangeAgentEfforts: (next: Record<string, string>) => Promise<void>;
}) {
  const { L } = useI18n();
  const active = resolveAgentTopicEffort(agent, agentEfforts, meta);
  const activeOverride = active.override;
  const activeGlobal = active.global;
  const activeSelected = active.effective;
  const spec = resolveFormattedAgentRuntime(agent, harnesses, activeOverride || undefined);
  const baseLabel = activeGlobal
    ? formatEffortShort(activeGlobal)
    : active.baseDefault
      ? L(`CLI 默认 · ${formatEffortShort(active.baseDefault)}`, `CLI default · ${formatEffortShort(active.baseDefault)}`)
      : L("CLI 默认", "CLI default");
  const pickEffort = (nextEffort: string) => {
    void onChangeAgentEfforts(computeNextAgentEfforts(agentEfforts, agent, nextEffort, meta.defaultEffort));
  };
  // Up to five levels share one row; more split into two, so the last one never takes a row to itself.
  const count = meta.efforts.length;
  const cols = count > 5 ? Math.ceil(count / 2) : count;

  return (
    <div className="m-bs-group m-effort-card">
      <div className="m-effort-card-head">
        <div className="m-effort-card-who">
          <AgentAvatar agent={agent} size={AVATAR_SIZE.control} showHarnessCorner />
          <div className="m-bs-row-main">
            <span className="m-bs-row-title">{agent.displayName}</span>
            <span className="m-bs-row-sub">{spec.shortModelPart || spec.harnessLabel}</span>
          </div>
        </div>
        {activeOverride ? (
          <button type="button" className="btn subtle btn-sm" onClick={() => pickEffort("")}>
            {L(`恢复默认 (${baseLabel})`, `Reset (${baseLabel})`)}
          </button>
        ) : (
          <span className="m-effort-base-hint">
            {activeGlobal ? L(`已用默认 (${baseLabel})`, `Default (${baseLabel})`) : baseLabel}
          </span>
        )}
      </div>

      <div
        className="m-effort-grid"
        style={{ "--effort-cols": cols } as CSSProperties}
        role="radiogroup"
        aria-label={L("选择思考强度", "Choose reasoning effort")}
      >
        {meta.efforts.map((lv) => {
          const isSelected = activeSelected === lv;
          const tier = resolveEffortTier(lv, meta.efforts);
          return (
            <button
              key={lv}
              type="button"
              role="radio"
              aria-checked={isSelected}
              className={`m-effort-pill${isSelected ? " is-active" : ""}`}
              data-effort-tier={tier ?? undefined}
              onClick={() => pickEffort(activeOverride === lv ? "" : lv)}
            >
              {lv === "persistent" && <InfinityIcon size={12} />}
              <span>{formatEffortShort(lv)}</span>
            </button>
          );
        })}
      </div>
      <p className="m-effort-footnote">
        {L(
          "仅对当前话题生效，不改动电脑端全局成员设置。",
          "Applies to this topic only and does not change global desktop settings.",
        )}
      </p>
    </div>
  );
}

export function MobileEffortSheet({
  open,
  onClose,
  activeEffortAgent,
  effortCapableAgents,
  effortMetaById,
  agentEfforts,
  harnesses,
  onSelectTab,
  onChangeAgentEfforts,
}: {
  open: boolean;
  onClose: () => void;
  activeEffortAgent: Agent | null;
  effortCapableAgents: Agent[];
  effortMetaById: Map<string, ReturnType<typeof resolveAgentEffortMeta>>;
  agentEfforts: Record<string, string>;
  harnesses: DetectedHarness[];
  onSelectTab: (agentId: string) => void;
  onChangeAgentEfforts: (next: Record<string, string>) => Promise<void>;
}) {
  const { L } = useI18n();
  const activeMeta = activeEffortAgent
    ? (effortMetaById.get(activeEffortAgent.id) ?? { efforts: [], defaultEffort: "" })
    : { efforts: [], defaultEffort: "" };
  return (
    <MobileBottomSheet
      open={open && Boolean(activeEffortAgent)}
      onClose={onClose}
      expandable={false}
      ariaLabel={L("本话题思考强度", "Topic reasoning effort")}
      header={
        <>
          <h3>{L("本话题思考强度", "Topic reasoning effort")}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={16} />
          </button>
        </>
      }
    >
      {activeEffortAgent && (
        <>
          <MobileEffortAgentTabs
            effortCapableAgents={effortCapableAgents}
            activeEffortAgentId={activeEffortAgent.id}
            effortMetaById={effortMetaById}
            agentEfforts={agentEfforts}
            onSelectTab={onSelectTab}
          />
          <MobileEffortCard
            agent={activeEffortAgent}
            meta={activeMeta}
            agentEfforts={agentEfforts}
            harnesses={harnesses}
            onChangeAgentEfforts={onChangeAgentEfforts}
          />
        </>
      )}
    </MobileBottomSheet>
  );
}

export function MobileStopAgentsSheet({
  open,
  onClose,
  activeAgentItems,
  harnesses,
  agentEfforts,
  endlessMode,
  onCancel,
}: {
  open: boolean;
  onClose: () => void;
  activeAgentItems: Agent[];
  harnesses: DetectedHarness[];
  agentEfforts: Record<string, string>;
  endlessMode: boolean;
  onCancel: (keepQueue?: boolean, agentId?: string) => Promise<void>;
}) {
  const { L } = useI18n();
  return (
    <MobileBottomSheet
      open={open}
      onClose={onClose}
      expandable={false}
      ariaLabel={L("停止运行中的成员", "Stop running members")}
      header={
        <>
          <h3>{L("正在干活 · 点选单停", "Working · Tap to stop")}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={16} />
          </button>
        </>
      }
    >
      <div className="m-bs-group">
        {activeAgentItems.map((ag, idx) => {
          const spec = resolveFormattedAgentRuntime(ag, harnesses, agentEfforts[ag.id]);
          return (
            <div key={ag.id}>
              {idx > 0 && <div className="m-bs-div" />}
              <button
                type="button"
                className="m-bs-row"
                onClick={() => {
                  onClose();
                  void onCancel(true, ag.id);
                }}
              >
                <AgentAvatar agent={ag} size={AVATAR_SIZE.control} showHarnessCorner />
                <span className="m-bs-row-main">
                  <span className="m-bs-row-title">{ag.displayName}</span>
                  <span className="m-bs-row-sub">{spec.shortModelPart || spec.harnessLabel}</span>
                </span>
                <span className="m-stop-row-pill">
                  <Square size={9} fill="currentColor" />
                  <span>{L("停止", "Stop")}</span>
                </span>
              </button>
            </div>
          );
        })}
        <div className="m-bs-div" />
        <button
          type="button"
          className="m-bs-row m-stop-all-row"
          onClick={() => {
            onClose();
            void onCancel(true);
          }}
        >
          <span className="m-bs-row-ico is-danger">
            <Square size={11} fill="currentColor" />
          </span>
          <span className="m-bs-row-main">
            <span className="m-bs-row-title">
              {endlessMode
                ? L("停止全部并关闭 RSI 模式", "Stop all & disable RSI mode")
                : L(`全部停止（${activeAgentItems.length} 位）`, `Stop all (${activeAgentItems.length})`)}
            </span>
            <span className="m-bs-row-sub">{L("保留当前待发队列", "Keep queued messages")}</span>
          </span>
        </button>
      </div>
    </MobileBottomSheet>
  );
}
