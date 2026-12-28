import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, Bell, Check, CheckSquare, Laptop, Monitor, RotateCcw, ShieldCheck, X } from "lucide-react";
import type { Agent, Approval, Topic } from "../lib/api";
import {
  LOCAL_HOST_ID,
  mergeCrossHostPendingEntries,
  type CrossHostInboxEntry,
} from "../lib/desktopHostSync";
import {
  computeInboxPopoverPosition,
  type InboxPendingEntry,
  type InboxPopoverPosition,
} from "../lib/inbox";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";
import { EVOLUTION_APPLY_ACTION, classifyApprovalState, isReopenableApproval } from "../lib/approvalCard";
import { tr, useI18n } from "../lib/i18n";
import type { Locale } from "../lib/api";
import "./InboxDrawer.css";

export type InboxFilterKind = "all" | "action" | "decision" | "attention";

const KIND_CHIP_CLASS: Record<InboxPendingEntry["kind"], string> = {
  action: "is-action",
  decision: "is-decision",
  ping: "is-ping",
  error: "is-error",
};

function formatRelativeTime(iso: string, locale?: Locale): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return tr("刚刚", "just now", locale);
  if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60);
    return tr(`${mins} 分钟前`, `${mins}m ago`, locale);
  }
  if (diffSec < 86400) {
    const hours = Math.floor(diffSec / 3600);
    return tr(`${hours} 小时前`, `${hours}h ago`, locale);
  }
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export interface InboxHostOption {
  hostId: string;
  hostName: string;
  isLocal: boolean;
}

interface Props {
  pendingApprovals: Approval[];
  handledApprovals: Approval[];
  topics: Topic[];
  agents: Agent[];
  activeTopicId: string | null;
  activeApprovalKey: string | null;
  activeHostId?: string;
  activeHostName?: string;
  hostOptions?: InboxHostOption[];
  otherHostsInbox?: Record<string, CrossHostInboxEntry[]>;
  anchorRef?: RefObject<HTMLElement | null>;
  onSelectEntry: (entry: {
    key: string;
    topicId: string;
    focusMessageId?: string;
    approval?: Approval;
    hostId?: string;
    hostName?: string;
  }) => void;
  onDismissTopicAttention: (topicId: string, hostId?: string) => Promise<void>;
  onClose: () => void;
}

function useInboxPopoverBehavior(
  anchorRef: RefObject<HTMLElement | null> | undefined,
  popoverRef: RefObject<HTMLDivElement | null>,
  onClose: () => void,
) {
  const [pos, setPos] = useState<InboxPopoverPosition>(() =>
    computeInboxPopoverPosition(anchorRef?.current?.getBoundingClientRect() ?? null, {
      width: typeof window !== "undefined" ? window.innerWidth : 1280,
      height: typeof window !== "undefined" ? window.innerHeight : 800,
    }),
  );

  useLayoutEffect(() => {
    const updatePosition = () => {
      const rect = anchorRef?.current?.getBoundingClientRect() ?? null;
      setPos(
        computeInboxPopoverPosition(rect, {
          width: window.innerWidth,
          height: window.innerHeight,
        }),
      );
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    return () => window.removeEventListener("resize", updatePosition);
  }, [anchorRef]);

  useEffect(() => {
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
      onClose();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [anchorRef, popoverRef, onClose]);

  return pos;
}

function InboxDrawerHeader({
  tab,
  filter,
  hostFilter,
  hostOptions,
  countByHost,
  totalPendingAcrossHosts,
  pendingCount,
  handledCount,
  counts,
  onChangeTab,
  onChangeFilter,
  onChangeHostFilter,
  onClose,
}: {
  tab: "pending" | "handled";
  filter: InboxFilterKind;
  hostFilter: string;
  hostOptions: InboxHostOption[];
  countByHost: Record<string, number>;
  totalPendingAcrossHosts: number;
  pendingCount: number;
  handledCount: number;
  counts: { all: number; action: number; decision: number; attention: number };
  onChangeTab: (next: "pending" | "handled") => void;
  onChangeFilter: (next: InboxFilterKind) => void;
  onChangeHostFilter: (next: string) => void;
  onClose: () => void;
}) {
  const { L } = useI18n();
  const showHostPills = tab === "pending" && hostOptions.length > 1;
  return (
    <div className="inbox-drawer-head">
      <div className="inbox-drawer-title-row">
        <h2 className="inbox-drawer-title">
          {showHostPills ? L("收件箱 · 全设备", "Inbox · All Devices") : L("收件箱", "Inbox")}
        </h2>
        <div className="inbox-drawer-controls">
          <div className="seg seg-sm" role="tablist" aria-label={L("收件箱视图", "Inbox view")}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "pending"}
              className={`seg-btn${tab === "pending" ? " is-active" : ""}`}
              onClick={() => onChangeTab("pending")}
            >
              {L("待办", "Pending")} {pendingCount}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "handled"}
              className={`seg-btn${tab === "handled" ? " is-active" : ""}`}
              onClick={() => onChangeTab("handled")}
            >
              {L("历史", "History")} {handledCount}
            </button>
          </div>
          <button
            type="button"
            className="icon-btn is-sm"
            title={L("收起收件箱", "Close Inbox")}
            aria-label={L("收起收件箱", "Close Inbox")}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {showHostPills && (
        <div className="inbox-host-filters" role="group" aria-label={L("按设备筛选", "Filter by device")}>
          <button
            type="button"
            className={`inbox-filter-pill${hostFilter === "all" ? " is-active" : ""}`}
            onClick={() => onChangeHostFilter("all")}
          >
            {L("全部设备", "All devices")}{" "}
            {totalPendingAcrossHosts > 0 && (
              <span className="inbox-filter-cnt">{totalPendingAcrossHosts}</span>
            )}
          </button>
          {hostOptions.map((opt) => {
            const cnt = countByHost[opt.hostId] ?? 0;
            return (
              <button
                key={opt.hostId || "__local__"}
                type="button"
                className={`inbox-filter-pill${hostFilter === opt.hostId ? " is-active" : ""}`}
                onClick={() => onChangeHostFilter(opt.hostId)}
              >
                <span className="inbox-host-pill-name">{opt.hostName}</span>
                {cnt > 0 && <span className="inbox-filter-cnt">{cnt}</span>}
              </button>
            );
          })}
        </div>
      )}

      <div className="inbox-filters">
        <button
          type="button"
          className={`inbox-filter-pill${filter === "all" ? " is-active" : ""}`}
          onClick={() => onChangeFilter("all")}
        >
          {L("全部", "All")} {counts.all > 0 && <span className="inbox-filter-cnt">{counts.all}</span>}
        </button>
        <button
          type="button"
          className={`inbox-filter-pill${filter === "action" ? " is-active" : ""}`}
          onClick={() => onChangeFilter("action")}
        >
          {L("审批", "Approvals")}{" "}
          {counts.action > 0 && <span className="inbox-filter-cnt">{counts.action}</span>}
        </button>
        <button
          type="button"
          className={`inbox-filter-pill${filter === "decision" ? " is-active" : ""}`}
          onClick={() => onChangeFilter("decision")}
        >
          {L("拍板", "Decisions")}{" "}
          {counts.decision > 0 && <span className="inbox-filter-cnt">{counts.decision}</span>}
        </button>
        {tab === "pending" && (
          <button
            type="button"
            className={`inbox-filter-pill${filter === "attention" ? " is-active" : ""}`}
            onClick={() => onChangeFilter("attention")}
          >
            {L("@我/报错", "@Me / Errors")}{" "}
            {counts.attention > 0 && <span className="inbox-filter-cnt">{counts.attention}</span>}
          </button>
        )}
      </div>
    </div>
  );
}

function InboxPendingRow({
  entry,
  agent,
  isSelected,
  showHostBadge,
  activeHostId,
  onSelectEntry,
  onDismissTopicAttention,
}: {
  entry: CrossHostInboxEntry;
  agent?: Agent;
  isSelected: boolean;
  showHostBadge: boolean;
  activeHostId: string;
  onSelectEntry: Props["onSelectEntry"];
  onDismissTopicAttention: Props["onDismissTopicAttention"];
}) {
  const { L, resolvedLocale } = useI18n();
  const isOtherHost = entry.hostId !== activeHostId;
  return (
    <div className={`inbox-item${isSelected ? " is-selected" : ""}`}>
      <button
        type="button"
        className="inbox-item-jump"
        onClick={() =>
          onSelectEntry({
            key: entry.key,
            topicId: entry.topicId,
            focusMessageId: entry.focusMessageId,
            hostId: entry.hostId,
            hostName: entry.hostName,
          })
        }
      >
        <div className="inbox-item-top">
          {agent && !isOtherHost ? (
            <AgentAvatar agent={agent} size={AVATAR_SIZE.inline} />
          ) : (
            <span className={`inbox-avatar-fallback${entry.kind === "error" ? " is-error" : ""}`}>
              {entry.kind === "error" ? (
                <AlertCircle size={11} />
              ) : isOtherHost ? (
                entry.hostId === LOCAL_HOST_ID ? <Laptop size={11} /> : <Monitor size={11} />
              ) : (
                <Bell size={11} />
              )}
            </span>
          )}
          <span className="inbox-item-title">{entry.title}</span>
          <span className="inbox-item-time">{formatRelativeTime(entry.timestamp, resolvedLocale)}</span>
        </div>
        <div className="inbox-item-meta">
          {showHostBadge && (
            <span className={`inbox-host-chip${isOtherHost ? " is-remote" : ""}`}>
              {entry.hostId === LOCAL_HOST_ID ? <Laptop size={9.5} /> : <Monitor size={9.5} />}
              <span>{entry.hostName}</span>
            </span>
          )}
          <span className={`inbox-kind-chip ${KIND_CHIP_CLASS[entry.kind]}`}>
            {entry.kind === "action" && <ShieldCheck size={10} />}
            {entry.kind === "decision" && <CheckSquare size={10} />}
            {entry.kind === "ping" && <Bell size={10} />}
            {entry.kind === "error" && <AlertCircle size={10} />}
            {entry.badgeLabel}
          </span>
          <span className="inbox-item-topic">{entry.topicTitle}</span>
        </div>
      </button>
      {(entry.kind === "ping" || entry.kind === "error") && (
        <button
          type="button"
          className="inbox-item-dismiss"
          title={
            entry.kind === "error"
              ? L("忽略此报错并移出收件箱", "Dismiss error from Inbox")
              : L("标为已知晓", "Mark as acknowledged")
          }
          onClick={(e) => {
            e.stopPropagation();
            void onDismissTopicAttention(entry.topicId, entry.hostId);
          }}
        >
          {entry.kind === "error" ? L("忽略", "Dismiss") : L("知晓", "Dismiss")}
        </button>
      )}
    </div>
  );
}

function InboxHandledRow({
  approval: a,
  agent,
  isSelected,
  onSelectEntry,
}: {
  approval: Approval;
  agent?: Agent;
  isSelected: boolean;
  onSelectEntry: Props["onSelectEntry"];
}) {
  const { L, resolvedLocale } = useI18n();
  const key = `apr:${a.id}`;
  const settledState = classifyApprovalState(a);
  const isEvolution = a.actionType === EVOLUTION_APPLY_ACTION;
  // Approved+failed evolution cards are surfaced by the server in the pending list as
  // "needs re-confirm"; render them as actionable instead of a terminal failure.
  const needsReconfirm = isReopenableApproval(a);
  const isExecFailed = !needsReconfirm && settledState === "approved" && a.execStatus === "failed";
  const isPositive =
    (settledState === "approved" && !isExecFailed && !needsReconfirm) ||
    settledState === "auto_updated" ||
    settledState === "custom_reply";
  const isSkipped = settledState === "skipped";
  const isUndone = settledState === "undone";
  const chipClass = needsReconfirm ? "is-action" : isExecFailed ? "is-error" : isPositive ? "is-approved" : "is-rejected";
  const chipText = needsReconfirm
    ? L("待重新确认", "Needs re-confirm")
    : isExecFailed
      ? L("执行失败", "Failed")
      : settledState === "auto_updated"
        ? L("自动更新", "Auto-updated")
        : isUndone
          ? L("已撤回", "Undone")
          : settledState === "approved"
            ? a.kind === "decision"
              ? L("已拍板", "Decided")
              : L("已批准", "Approved")
            : settledState === "custom_reply"
              ? L("已回复", "Responded")
              : isSkipped
                ? L("已跳过", "Skipped")
                : settledState === "rejected"
                  ? L("已拒绝", "Rejected")
                  : L("已撤回", "Canceled");

  return (
    <div className={`inbox-item${isSelected ? " is-selected" : ""}`}>
      <button
        type="button"
        className="inbox-item-jump"
        onClick={() =>
          onSelectEntry({
            key,
            topicId: a.topicId,
            focusMessageId: a.cardMessageId || a.sourceMessageId || undefined,
            approval: isEvolution ? a : undefined,
          })
        }
      >
        <div className="inbox-item-top">
          {agent ? (
            <AgentAvatar agent={agent} size={AVATAR_SIZE.inline} />
          ) : (
            <span className="inbox-avatar-fallback">
              <ShieldCheck size={11} />
            </span>
          )}
          <span className="inbox-item-title">{a.title}</span>
          <span className="inbox-item-time">
            {formatRelativeTime(a.decidedAt || a.updatedAt, resolvedLocale)}
          </span>
        </div>
        <div className="inbox-item-meta">
          <span className={`inbox-kind-chip ${chipClass}`}>
            {isPositive ? (
              <Check size={10} />
            ) : isUndone ? (
              <RotateCcw size={10} />
            ) : !isSkipped ? (
              <X size={10} />
            ) : null}
            {chipText}
          </span>
          <span className="inbox-item-topic">{a.topicTitle || L("未命名话题", "Untitled topic")}</span>
        </div>
      </button>
    </div>
  );
}

function useInboxDrawerItems(params: {
  pendingApprovals: Approval[];
  handledApprovals: Approval[];
  topics: Topic[];
  tab: "pending" | "handled";
  filter: InboxFilterKind;
  hostFilter: string;
  activeHostId: string;
  activeHostName: string;
  otherHostsInbox: Record<string, CrossHostInboxEntry[]>;
}) {
  const {
    pendingApprovals, handledApprovals, topics, tab, filter, hostFilter,
    activeHostId, activeHostName, otherHostsInbox,
  } = params;

  const merged = useMemo(
    () =>
      mergeCrossHostPendingEntries({
        activeHostId,
        activeHostName,
        activePendingApprovals: pendingApprovals,
        activeTopics: topics,
        otherHostsEntries: otherHostsInbox,
        filterHostId: hostFilter,
      }),
    [activeHostId, activeHostName, pendingApprovals, topics, otherHostsInbox, hostFilter],
  );
  const pendingEntries = merged.entries;

  const counts = useMemo(() => {
    if (tab === "pending") {
      return {
        all: pendingEntries.length,
        action: pendingEntries.filter((e) => e.kind === "action").length,
        decision: pendingEntries.filter((e) => e.kind === "decision").length,
        attention: pendingEntries.filter((e) => e.kind === "ping" || e.kind === "error").length,
      };
    }
    return {
      all: handledApprovals.length,
      action: handledApprovals.filter((a) => a.kind === "action").length,
      decision: handledApprovals.filter((a) => a.kind === "decision").length,
      attention: 0,
    };
  }, [tab, pendingEntries, handledApprovals]);

  const visiblePending = useMemo(() => {
    if (filter === "all") return pendingEntries;
    if (filter === "attention") {
      return pendingEntries.filter((e) => e.kind === "ping" || e.kind === "error");
    }
    return pendingEntries.filter((e) => e.kind === filter);
  }, [pendingEntries, filter]);

  const visibleHandled = useMemo(() => {
    if (filter === "all" || filter === "attention") return handledApprovals;
    return handledApprovals.filter((a) => a.kind === filter);
  }, [handledApprovals, filter]);

  return {
    pendingEntries,
    totalPendingAcrossHosts: merged.totalCount,
    countByHost: merged.countByHost,
    counts,
    visiblePending,
    visibleHandled,
  };
}

function InboxDrawerList({
  tab,
  visiblePending,
  visibleHandled,
  agentMap,
  activeTopicId,
  activeApprovalKey,
  activeHostId,
  showHostBadge,
  onSelectEntry,
  onDismissTopicAttention,
}: {
  tab: "pending" | "handled";
  visiblePending: CrossHostInboxEntry[];
  visibleHandled: Approval[];
  agentMap: Map<string, Agent>;
  activeTopicId: string | null;
  activeApprovalKey: string | null;
  activeHostId: string;
  showHostBadge: boolean;
  onSelectEntry: Props["onSelectEntry"];
  onDismissTopicAttention: Props["onDismissTopicAttention"];
}) {
  const { L } = useI18n();
  if (tab === "pending") {
    if (visiblePending.length === 0) {
      return (
        <div className="inbox-empty">
          <div className="inbox-empty-title">{L("暂无待办", "All caught up")}</div>
          <div className="inbox-empty-sub">
            {L(
              "所有审批提案、拍板选择与主动 @ 都会汇总在这里，点击即可跳转到原话题处理。",
              "Approvals, decisions, and @mentions gather here. Click any item to jump straight to its topic.",
            )}
          </div>
        </div>
      );
    }
    return (
      <>
        {visiblePending.map((entry) => (
          <InboxPendingRow
            key={`${entry.hostId || "local"}:${entry.key}`}
            entry={entry}
            agent={entry.agentId ? agentMap.get(entry.agentId) : undefined}
            isSelected={
              entry.hostId === activeHostId &&
              (activeApprovalKey === entry.key ||
                (!activeApprovalKey && activeTopicId === entry.topicId))
            }
            showHostBadge={showHostBadge}
            activeHostId={activeHostId}
            onSelectEntry={onSelectEntry}
            onDismissTopicAttention={onDismissTopicAttention}
          />
        ))}
      </>
    );
  }
  if (visibleHandled.length === 0) {
    return (
      <div className="inbox-empty">
        <div className="inbox-empty-title">{L("暂无已处理记录", "No history yet")}</div>
        <div className="inbox-empty-sub">
          {L("自动更新以及你批准、拒绝或拍板过的记录会留档在这里。", "Auto-updates and past approvals or decisions will appear here.")}
        </div>
      </div>
    );
  }
  return (
    <>
      {visibleHandled.map((a) => (
        <InboxHandledRow
          key={`apr:${a.id}`}
          approval={a}
          agent={a.agentId ? agentMap.get(a.agentId) : undefined}
          isSelected={activeApprovalKey === `apr:${a.id}`}
          onSelectEntry={onSelectEntry}
        />
      ))}
    </>
  );
}

const EMPTY_HOST_OPTIONS: InboxHostOption[] = [];
const EMPTY_OTHER_HOSTS_INBOX: Record<string, CrossHostInboxEntry[]> = {};

export function InboxDrawer({
  pendingApprovals,
  handledApprovals,
  topics,
  agents,
  activeTopicId,
  activeApprovalKey,
  activeHostId = LOCAL_HOST_ID,
  activeHostName = "",
  hostOptions = EMPTY_HOST_OPTIONS,
  otherHostsInbox = EMPTY_OTHER_HOSTS_INBOX,
  anchorRef,
  onSelectEntry,
  onDismissTopicAttention,
  onClose,
}: Props) {
  const { L } = useI18n();
  const [tab, setTab] = useState<"pending" | "handled">("pending");
  const [filter, setFilter] = useState<InboxFilterKind>("all");
  const [hostFilter, setHostFilter] = useState<string>("all");
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const pos = useInboxPopoverBehavior(anchorRef, popoverRef, onClose);
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const {
    totalPendingAcrossHosts,
    countByHost,
    counts,
    visiblePending,
    visibleHandled,
  } = useInboxDrawerItems({
    pendingApprovals,
    handledApprovals,
    topics,
    tab,
    filter,
    hostFilter,
    activeHostId,
    activeHostName,
    otherHostsInbox,
  });

  const popover = (
    <div
      ref={popoverRef}
      className="inbox-drawer"
      role="dialog"
      aria-label={L("收件箱", "Inbox")}
      style={{
        top: `${pos.top}px`,
        left: `${pos.left}px`,
        width: `${pos.width}px`,
        maxHeight: `${pos.maxHeight}px`,
      }}
    >
      <InboxDrawerHeader
        tab={tab}
        filter={filter}
        hostFilter={hostFilter}
        hostOptions={hostOptions}
        countByHost={countByHost}
        totalPendingAcrossHosts={totalPendingAcrossHosts}
        pendingCount={totalPendingAcrossHosts}
        handledCount={handledApprovals.length}
        counts={counts}
        onChangeTab={(next) => {
          setTab(next);
          setFilter("all");
        }}
        onChangeFilter={setFilter}
        onChangeHostFilter={setHostFilter}
        onClose={onClose}
      />
      <div className="inbox-list">
        <InboxDrawerList
          tab={tab}
          visiblePending={visiblePending}
          visibleHandled={visibleHandled}
          agentMap={agentMap}
          activeTopicId={activeTopicId}
          activeApprovalKey={activeApprovalKey}
          activeHostId={activeHostId}
          showHostBadge={hostOptions.length > 1}
          onSelectEntry={onSelectEntry}
          onDismissTopicAttention={onDismissTopicAttention}
        />
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(popover, document.body) : popover;
}
