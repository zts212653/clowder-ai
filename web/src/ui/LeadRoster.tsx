import { Compass, Infinity as InfinityIcon, RefreshCw, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { isAgentReady, type Agent, type DetectedHarness } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { AVATAR_SIZE, AgentAvatar, resolveFormattedAgentRuntime } from "./AgentAvatar";
import { EndlessGoalPopover, FreshLoopPopover } from "./LeadRosterEndless";
import "./LeadRoster.css";

export interface RsiBoardShortcut {
  version: number;
  title: string;
  open: () => void;
}

interface LeadRosterProps {
  topicId?: string;
  agents: Agent[];
  harnesses?: DetectedHarness[];
  agentEfforts?: Record<string, string>;
  leadAgentId: string;
  endlessMode?: boolean;
  endlessRounds?: number;
  endlessRetrying?: boolean;
  endlessGoal?: string;
  endlessGoalSource?: "agent" | "manual" | "";
  freshLoopMode?: boolean;
  freshLoopRounds?: number;
  freshLoopPrompt?: string;
  rsiBoard?: RsiBoardShortcut | null;
  placement: "hero" | "topbar";
  popUp?: boolean;
  onSelect: (agentId: string) => void | Promise<void>;
  onToggleEndless?: (enabled: boolean) => void | Promise<void>;
  onSaveEndlessGoal?: (goal: string) => void | Promise<void>;
  onUpdateFreshLoop?: (patch: { freshLoopMode?: boolean; freshLoopPrompt?: string }) => void | Promise<void>;
}

const MAX_INLINE_OTHERS = 5;

function useDismissCandidates(
  open: boolean,
  rosterRef: RefObject<HTMLDivElement | null>,
  onClose: () => void,
) {
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!rosterRef.current?.contains(e.target as Node)) onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      onClose();
      rosterRef.current?.querySelector<HTMLElement>(".lead-pick")?.focus();
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, rosterRef, onClose]);
}

function LeadOverflowMenu({
  overflowOthers,
  harnesses,
  agentEfforts,
  hasLead,
  busy,
  popUp,
  onPick,
}: {
  overflowOthers: Agent[];
  harnesses: DetectedHarness[];
  agentEfforts?: Record<string, string>;
  hasLead: boolean;
  busy: boolean;
  popUp: boolean;
  onPick: (agentId: string) => void;
}) {
  const { L } = useI18n();
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) setMoreOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [moreOpen]);

  return (
    <div className="proj-add-wrap" ref={moreRef}>
      <button
        type="button"
        disabled={busy}
        className={`lead-av-btn lead-av-more${hasLead ? " is-dim" : ""}`}
        title={L("更多成员", "More members")}
        aria-label={L("更多可选统筹成员", "More Lead candidates")}
        aria-expanded={moreOpen}
        onClick={() => setMoreOpen((v) => !v)}
      >
        +{overflowOthers.length}
      </button>
      {moreOpen && (
        <div
          className={`proj-popover${popUp ? " is-up" : ""}`}
          style={{ left: "auto", right: 0, width: 296 }}
        >
          {overflowOthers.map((a) => {
            const spec = resolveFormattedAgentRuntime(a, harnesses, agentEfforts?.[a.id]);
            const quotaHint = a.quotaExhausted
              ? a.quotaExhaustedReason || L("额度已耗尽", "Quota exhausted")
              : "";
            return (
              <button
                key={a.id}
                type="button"
                className={`proj-pop-item lead-pop-member-row${quotaHint ? " is-quota-exhausted" : ""}`}
                title={quotaHint ? `${spec.fullText} · ${quotaHint}` : spec.fullText}
                onClick={() => {
                  setMoreOpen(false);
                  onPick(a.id);
                }}
              >
                <span className="lead-pop-member-left">
                  <AgentAvatar agent={a} size={AVATAR_SIZE.control} showHarnessCorner />
                  <span className="lead-pop-member-stack">
                    <span className="lead-pop-member-name">
                      {a.displayName}
                      {quotaHint && (
                        <span className="lead-quota-tag">{L("额度耗尽", "Quota out")}</span>
                      )}
                    </span>
                    <span className="lead-pop-member-model">{spec.shortModelPart}</span>
                  </span>
                </span>
                {spec.effortPart && (
                  <span
                    className={`runtime-effort-kbd is-compact${spec.effortSource === "topic" ? " is-overridden" : ""}`}
                    data-effort-tier={spec.effortTier ?? undefined}
                    title={spec.effortTitle || undefined}
                  >
                    {spec.effortPart}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function LeadEndlessButton({
  endlessMode,
  endlessRounds,
  endlessRetrying,
  placement,
  hasGoalPopover,
  goalOpen,
  busy,
  endlessBtnRef,
  onEndlessClick,
}: {
  endlessMode: boolean;
  endlessRounds: number;
  endlessRetrying: boolean;
  placement: "hero" | "topbar";
  hasGoalPopover: boolean;
  goalOpen: boolean;
  busy: boolean;
  endlessBtnRef: RefObject<HTMLButtonElement | null>;
  onEndlessClick: () => void;
}) {
  const { L } = useI18n();
  const title = hasGoalPopover
    ? L(
        `RSI 模式运行中${endlessRounds > 0 ? `（第 ${endlessRounds} 轮）` : ""} · 点击查看/修改话题目标或关闭 RSI`,
        `RSI mode active${endlessRounds > 0 ? ` (Round ${endlessRounds})` : ""} · Click to view/edit topic goal or stop`,
      )
    : endlessMode
      ? L(
          `RSI 模式运行中${endlessRounds > 0 ? `（第 ${endlessRounds} 轮）` : ""} · 仅人可控，禁 ping / 提问；点击关闭`,
          `RSI mode active${endlessRounds > 0 ? ` (Round ${endlessRounds})` : ""} · Runs autonomously without pings; click to stop`,
        )
      : L(
          "开启 RSI 模式：统筹汇报后不收工，持续推进直到手动停止",
          "Enable RSI mode: Lead keeps iterating autonomously until you stop it",
        );

  const ariaLabel = hasGoalPopover
    ? L("查看 RSI 模式目标与控制", "View RSI mode goal and controls")
    : endlessMode
      ? L("关闭 RSI 模式", "Disable RSI mode")
      : L("开启 RSI 模式", "Enable RSI mode");

  return (
    <button
      ref={endlessBtnRef}
      type="button"
      className={`lead-endless-btn${endlessMode ? " is-on" : ""}${endlessMode && endlessRetrying ? " is-retrying" : ""}${goalOpen ? " is-open" : ""}`}
      disabled={busy}
      aria-pressed={!hasGoalPopover ? endlessMode : undefined}
      aria-expanded={hasGoalPopover ? goalOpen : undefined}
      aria-haspopup={hasGoalPopover ? "dialog" : undefined}
      title={title}
      aria-label={ariaLabel}
      onClick={onEndlessClick}
    >
      <InfinityIcon size={12.5} strokeWidth={endlessMode ? 2.2 : 1.85} />
      {endlessMode ? (
        <span className="lead-endless-label">
          {endlessRetrying
            ? L("重试", "Retry")
            : endlessRounds > 0
              ? L(`第${endlessRounds}轮`, `R${endlessRounds}`)
              : L("RSI", "RSI")}
        </span>
      ) : (
        placement === "hero" && <span className="lead-endless-label">{L("RSI", "RSI")}</span>
      )}
      {hasGoalPopover && <span className="lead-endless-dot" aria-hidden="true" />}
    </button>
  );
}

function LeadFreshLoopButton({
  freshLoopMode,
  freshLoopRounds,
  freshOpen,
  busy,
  freshBtnRef,
  onFreshClick,
}: {
  freshLoopMode: boolean;
  freshLoopRounds: number;
  freshOpen: boolean;
  busy: boolean;
  freshBtnRef: RefObject<HTMLButtonElement | null>;
  onFreshClick: () => void;
}) {
  const { L } = useI18n();
  const title = freshLoopMode
    ? L(
        `冷启循环运行中${freshLoopRounds > 0 ? `（第 ${freshLoopRounds} 轮）` : ""} · 点击修改引导词或关闭`,
        `Fresh Loop active${freshLoopRounds > 0 ? ` (Round ${freshLoopRounds})` : ""} · Click to edit prompt or stop`,
      )
    : L(
        "冷启循环：每轮重启新会话，只喂引导词与新人类插话",
        "Fresh Loop: restarts a clean session each round with only your prompt and new human messages",
      );
  return (
    <button
      ref={freshBtnRef}
      type="button"
      className={`lead-endless-btn${freshLoopMode ? " is-on" : ""}${freshOpen ? " is-open" : ""}`}
      disabled={busy}
      aria-expanded={freshOpen}
      aria-haspopup="dialog"
      title={title}
      aria-label={freshLoopMode ? L("管理冷启循环", "Manage Fresh Loop") : L("配置并开启冷启循环", "Configure Fresh Loop")}
      onClick={onFreshClick}
    >
      <RefreshCw size={12.5} strokeWidth={freshLoopMode ? 2.2 : 1.85} />
      {freshLoopMode && (
        <span className="lead-endless-label">
          {freshLoopRounds > 0 ? L(`第${freshLoopRounds}轮`, `R${freshLoopRounds}`) : L("冷启", "Fresh")}
        </span>
      )}
      {freshLoopMode && <span className="lead-endless-dot" aria-hidden="true" />}
    </button>
  );
}

interface LeadSelectedPillProps {
  leadAgent: Agent;
  endlessMode: boolean;
  endlessRounds: number;
  endlessRetrying: boolean;
  freshLoopMode: boolean;
  freshLoopRounds: number;
  rsiBoard?: RsiBoardShortcut | null;
  placement: "hero" | "topbar";
  hasGoalPopover: boolean;
  goalOpen: boolean;
  freshOpen: boolean;
  busy: boolean;
  endlessBtnRef: RefObject<HTMLButtonElement | null>;
  freshBtnRef: RefObject<HTMLButtonElement | null>;
  hasEndlessToggle: boolean;
  hasFreshLoop: boolean;
  /** Topbar only: the other cats stay folded until the Lead is clicked. */
  picker?: Omit<LeadPickerProps, "label" | "children">;
  onEndlessClick: () => void;
  onFreshClick: () => void;
  onClearLead: () => void;
}

function LeadSelectedPill({
  leadAgent,
  endlessMode,
  endlessRounds,
  endlessRetrying,
  freshLoopMode,
  freshLoopRounds,
  rsiBoard,
  placement,
  hasGoalPopover,
  goalOpen,
  freshOpen,
  busy,
  endlessBtnRef,
  freshBtnRef,
  hasEndlessToggle,
  hasFreshLoop,
  picker,
  onEndlessClick,
  onFreshClick,
  onClearLead,
}: LeadSelectedPillProps) {
  const { L } = useI18n();
  const quotaHint = leadAgent.quotaExhausted
    ? leadAgent.quotaExhaustedReason || L("额度已耗尽", "Quota exhausted")
    : "";
  const baseTitle = L(
    "本话题统筹（负责分工和收口）",
    "Topic Lead (coordinates tasks and drives closure)",
  );
  // Topbar: actions lead the pill so revealing them never moves the avatar or its neighbours.
  const loopActive = endlessMode || freshLoopMode;
  const actions = (
    <>
      {hasFreshLoop && (
        <LeadFreshLoopButton
          freshLoopMode={freshLoopMode}
          freshLoopRounds={freshLoopRounds}
          freshOpen={freshOpen}
          busy={busy}
          freshBtnRef={freshBtnRef}
          onFreshClick={onFreshClick}
        />
      )}
      {hasEndlessToggle && (
        <LeadEndlessButton
          endlessMode={endlessMode}
          endlessRounds={endlessRounds}
          endlessRetrying={endlessRetrying}
          placement={placement}
          hasGoalPopover={hasGoalPopover}
          goalOpen={goalOpen}
          busy={busy}
          endlessBtnRef={endlessBtnRef}
          onEndlessClick={onEndlessClick}
        />
      )}
      {placement === "topbar" && endlessMode && rsiBoard && (
        <button
          type="button"
          className={`lead-endless-btn lead-board-btn is-on${endlessRetrying ? " is-retrying" : ""}`}
          title={L(
            `打开看板：${rsiBoard.title}（v${rsiBoard.version}）`,
            `Open board: ${rsiBoard.title} (v${rsiBoard.version})`,
          )}
          aria-label={L(
            `打开看板 ${rsiBoard.title} v${rsiBoard.version}`,
            `Open board ${rsiBoard.title} v${rsiBoard.version}`,
          )}
          onClick={rsiBoard.open}
        >
          <span className="lead-endless-label">
            <span className="lead-board-prefix">{L("看板 ", "Board ")}</span>
            {`v${rsiBoard.version}`}
          </span>
        </button>
      )}
      <button
        type="button"
        className="lead-pill-clear"
        disabled={busy}
        title={L("取消统筹（恢复全员平等）", "Remove Lead (all members equal)")}
        aria-label={L(`取消 ${leadAgent.displayName} 的统筹`, `Remove ${leadAgent.displayName} as Lead`)}
        onClick={onClearLead}
      >
        <X size={11} />
      </button>
    </>
  );
  const identity = (
    <>
      <span
        className={`lead-pill-av${loopActive ? " is-endless-ring" : ""}${endlessMode && endlessRetrying ? " is-retrying" : ""}`}
      >
        <AgentAvatar agent={leadAgent} size={AVATAR_SIZE.compact} />
      </span>
      <span className="lead-pill-name">{leadAgent.displayName}</span>
      {quotaHint && (
        <span className="lead-quota-dot" title={quotaHint} aria-label={quotaHint} />
      )}
    </>
  );
  return (
    <div
      className={`lead-pill${placement === "topbar" ? " is-topbar" : ""}${loopActive ? " is-endless" : ""}${endlessMode && endlessRetrying ? " is-retrying" : ""}${quotaHint ? " is-quota-exhausted" : ""}`}
      title={quotaHint ? `${baseTitle} · ${quotaHint}` : baseTitle}
    >
      {placement === "topbar" && actions}
      {picker ? (
        <LeadPicker
          {...picker}
          label={L(`统筹：${leadAgent.displayName}，换一只猫`, `Lead: ${leadAgent.displayName}. Choose another`)}
        >
          {identity}
        </LeadPicker>
      ) : (
        identity
      )}
      {placement === "hero" && actions}
    </div>
  );
}

interface LeadPickerProps {
  /** Who leads now, or "Equal". */
  children: ReactNode;
  label: string;
  candidates: Agent[];
  open: boolean;
  busy: boolean;
  onToggle: () => void;
  onPick: (agentId: string) => void;
}

/** Opens in place: the card's first row lies exactly over the button, so the two read as one box growing down. */
function LeadPicker({ children, label, candidates, open, busy, onToggle, onPick }: LeadPickerProps) {
  const { L } = useI18n();
  return (
    <span className="lead-pick-wrap">
      <button type="button" className="lead-pick" aria-expanded={open} aria-label={label} onClick={onToggle}>
        {children}
      </button>
      {open && (
        <span className="lead-pick-card">
          <span className="lead-pick is-current" aria-hidden="true" onClick={onToggle}>
            {children}
          </span>
          <span className="lead-pick-list">
            {candidates.map((a) => {
              const quotaHint = a.quotaExhausted
                ? a.quotaExhaustedReason || L("额度已耗尽", "Quota exhausted")
                : "";
              const baseTitle = L(`设 ${a.displayName} 为本话题统筹`, `Set ${a.displayName} as Topic Lead`);
              const title = quotaHint ? `${baseTitle} · ${quotaHint}` : baseTitle;
              return (
                <button
                  key={a.id}
                  type="button"
                  disabled={busy}
                  className={`lead-pick${quotaHint ? " is-quota-exhausted" : ""}`}
                  title={title}
                  aria-label={title}
                  onClick={() => onPick(a.id)}
                >
                  <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
                  <span className="lead-pill-name">{a.displayName}</span>
                  {quotaHint && <span className="lead-quota-dot" />}
                </button>
              );
            })}
          </span>
        </span>
      )}
    </span>
  );
}

function LeadOtherAvatars({
  others,
  harnesses,
  agentEfforts,
  hasLead,
  busy,
  popUp,
  onPick,
}: {
  others: Agent[];
  harnesses: DetectedHarness[];
  agentEfforts?: Record<string, string>;
  hasLead: boolean;
  busy: boolean;
  popUp: boolean;
  onPick: (agentId: string) => void;
}) {
  const { L } = useI18n();
  if (others.length === 0) return null;
  const hasOverflow = others.length > MAX_INLINE_OTHERS;
  const visibleOthers = hasOverflow ? others.slice(0, MAX_INLINE_OTHERS - 1) : others;
  const overflowOthers = hasOverflow ? others.slice(MAX_INLINE_OTHERS - 1) : [];
  return (
    <div className="lead-avatar-row">
      {visibleOthers.map((a) => {
        const quotaHint = a.quotaExhausted
          ? a.quotaExhaustedReason || L("额度已耗尽", "Quota exhausted")
          : "";
        const baseTitle = L(`设 ${a.displayName} 为本话题统筹`, `Set ${a.displayName} as Topic Lead`);
        return (
          <button
            key={a.id}
            type="button"
            disabled={busy}
            className={`lead-av-btn${hasLead ? " is-dim" : ""}${quotaHint ? " is-quota-exhausted" : ""}`}
            title={quotaHint ? `${baseTitle} · ${quotaHint}` : baseTitle}
            aria-label={quotaHint ? `${baseTitle} (${quotaHint})` : baseTitle}
            onClick={() => onPick(a.id)}
          >
            <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
          </button>
        );
      })}
      {overflowOthers.length > 0 && (
        <LeadOverflowMenu
          overflowOthers={overflowOthers}
          harnesses={harnesses}
          agentEfforts={agentEfforts}
          hasLead={hasLead}
          busy={busy}
          popUp={popUp}
          onPick={onPick}
        />
      )}
    </div>
  );
}

function useLeadRosterActions({
  leadAgentId,
  endlessMode,
  onSelect,
  onToggleEndless,
  onEndlessOff,
}: {
  leadAgentId: string;
  endlessMode: boolean;
  onSelect: LeadRosterProps["onSelect"];
  onToggleEndless: LeadRosterProps["onToggleEndless"];
  onEndlessOff: () => void;
}) {
  const [busy, setBusy] = useState(false);

  const handlePick = async (nextId: string) => {
    if (busy) return;
    const resolved = nextId === leadAgentId ? "" : nextId;
    try {
      const result = onSelect(resolved);
      if (result && typeof (result as Promise<void>).then === "function") {
        setBusy(true);
        await result;
      }
    } finally {
      setBusy(false);
    }
  };

  const handleToggleEndless = async (nextEnabled?: boolean) => {
    if (busy || !onToggleEndless) return;
    const target = typeof nextEnabled === "boolean" ? nextEnabled : !endlessMode;
    try {
      const result = onToggleEndless(target);
      if (result && typeof (result as Promise<void>).then === "function") {
        setBusy(true);
        await result;
      }
      if (!target) onEndlessOff();
    } finally {
      setBusy(false);
    }
  };

  return { busy, handlePick, handleToggleEndless };
}

/**
 * Scheme B direct member-avatar roster for topic coordinator ("统筹"):
 * - Unset: quiet Compass icon + equal-weight member avatars (1-click sets coordinator).
 * - Set: selected member expands into a pill; its actions show on hover, remaining members step back beside it.
 * - Topbar: only the Lead (or "Equal") stays; clicking it unfolds the candidates below.
 * - Zero "统筹" text badge clutter; role is communicated via tooltips.
 */
export function LeadRoster(props: LeadRosterProps) {
  const {
    topicId, agents, harnesses = [], agentEfforts, leadAgentId,
    endlessMode = false, endlessRounds = 0, endlessRetrying = false,
    endlessGoal = "", endlessGoalSource = "",
    freshLoopMode = false, freshLoopRounds = 0, freshLoopPrompt = "",
    rsiBoard = null, placement, popUp = false,
    onSelect, onToggleEndless, onSaveEndlessGoal, onUpdateFreshLoop,
  } = props;
  const { L } = useI18n();
  // One at a time: they hang from neighbouring buttons and would cover each other.
  const [panel, setPanel] = useState<"goal" | "fresh" | "candidates" | null>(null);
  const togglePanel = (next: typeof panel) => setPanel((cur) => (cur === next ? null : next));
  const closePanel = useCallback(() => setPanel(null), []);
  const rosterRef = useRef<HTMLDivElement>(null);
  const endlessBtnRef = useRef<HTMLButtonElement>(null);
  const freshBtnRef = useRef<HTMLButtonElement>(null);
  const isTopbar = placement === "topbar";
  const hasGoalPopover = isTopbar && endlessMode && Boolean(onSaveEndlessGoal);
  const hasFreshLoop = isTopbar && Boolean(onUpdateFreshLoop);

  useEffect(closePanel, [closePanel, topicId, endlessMode, leadAgentId]);
  useDismissCandidates(panel === "candidates", rosterRef, closePanel);

  const availAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);
  const leadAgent = useMemo(
    () => (leadAgentId ? agents.find((a) => a.id === leadAgentId) ?? null : null),
    [agents, leadAgentId],
  );
  const others = useMemo(
    () => (leadAgent ? availAgents.filter((a) => a.id !== leadAgent.id) : availAgents),
    [availAgents, leadAgent],
  );
  const { busy, handlePick, handleToggleEndless } = useLeadRosterActions({
    leadAgentId, endlessMode, onSelect, onToggleEndless, onEndlessOff: closePanel,
  });

  if (availAgents.length === 0 && !leadAgent) return null;

  const picker = {
    candidates: others,
    open: panel === "candidates",
    busy,
    onToggle: () => togglePanel("candidates"),
    onPick: (id: string) => void handlePick(id),
  };

  return (
    <div
      ref={rosterRef}
      className={`lead-roster${isTopbar ? " is-topbar" : " is-hero"}${panel === "candidates" ? " is-open" : ""}${busy ? " is-busy" : ""}`}
      role="group"
      aria-label={L("本话题统筹成员", "Topic Lead")}
    >
      {leadAgent ? (
        <LeadSelectedPill
          leadAgent={leadAgent}
          endlessMode={endlessMode}
          endlessRounds={endlessRounds}
          endlessRetrying={endlessRetrying}
          freshLoopMode={freshLoopMode}
          freshLoopRounds={freshLoopRounds}
          rsiBoard={rsiBoard}
          placement={placement}
          hasGoalPopover={hasGoalPopover}
          goalOpen={panel === "goal"}
          freshOpen={panel === "fresh"}
          busy={busy}
          endlessBtnRef={endlessBtnRef}
          freshBtnRef={freshBtnRef}
          hasEndlessToggle={Boolean(onToggleEndless)}
          hasFreshLoop={hasFreshLoop}
          picker={isTopbar && others.length > 0 ? picker : undefined}
          onEndlessClick={() => {
            if (hasGoalPopover) {
              togglePanel("goal");
              return;
            }
            closePanel();
            void handleToggleEndless();
          }}
          onFreshClick={() => togglePanel("fresh")}
          onClearLead={() => void handlePick("")}
        />
      ) : isTopbar ? (
        <LeadPicker {...picker} label={L("平等，设一只猫为统筹", "Equal. Choose a Lead")}>
          <span className="lead-equal-ico">
            <Compass size={14} />
          </span>
          <span className="lead-pill-name">{L("平等", "Equal")}</span>
        </LeadPicker>
      ) : (
        <span
          className="lead-roster-hint"
          title={L("点击右侧头像指定本话题统筹（可选）", "Click an avatar to set a Topic Lead (optional)")}
          aria-hidden="true"
        >
          <Compass size={14} />
        </span>
      )}

      {!isTopbar && (
        <LeadOtherAvatars
          others={others}
          harnesses={harnesses}
          agentEfforts={agentEfforts}
          hasLead={Boolean(leadAgent)}
          busy={busy}
          popUp={popUp}
          onPick={(id) => void handlePick(id)}
        />
      )}

      {hasGoalPopover && panel === "goal" && onSaveEndlessGoal && (
        <EndlessGoalPopover
          anchorRef={endlessBtnRef}
          endlessRounds={endlessRounds}
          endlessRetrying={endlessRetrying}
          endlessGoal={endlessGoal}
          endlessGoalSource={endlessGoalSource}
          busy={busy}
          onClose={closePanel}
          onStopEndless={() => void handleToggleEndless(false)}
          onSaveEndlessGoal={onSaveEndlessGoal}
        />
      )}

      {hasFreshLoop && panel === "fresh" && onUpdateFreshLoop && (
        <FreshLoopPopover
          anchorRef={freshBtnRef}
          freshLoopMode={freshLoopMode}
          freshLoopRounds={freshLoopRounds}
          freshLoopPrompt={freshLoopPrompt}
          busy={busy}
          onClose={closePanel}
          onUpdateFreshLoop={onUpdateFreshLoop}
        />
      )}
    </div>
  );
}
