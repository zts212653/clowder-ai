import { X } from "lucide-react";
import { useMemo, useState } from "react";
import { api, type Agent, type Approval } from "../../lib/api";
import { EVOLUTION_APPLY_ACTION, classifyApprovalState } from "../../lib/approvalCard";
import { relayClient, type RelayHostState } from "../../lib/relayClient";
import { ApprovalHistoryWorks } from "../ApprovalWorks";
import { EvolutionDetailModal } from "../EvolutionDetailModal";
import { InlineApprovalCard } from "../InlineApprovalCard";
import { MobileBottomSheet } from "./MobileBottomSheet";
import type { MultiHostInboxEntry } from "./mobileTypes";

export interface MobileInboxSheetProps {
  open: boolean;
  hosts: RelayHostState[];
  activeHost: RelayHostState | undefined;
  agents: Agent[];
  pendingByHost: Record<string, MultiHostInboxEntry[]>;
  handledApprovals: Approval[];
  L: (zh: string, en: string) => string;
  onClose: () => void;
  onSelectTopic: (tid: string, hostId?: string, focusMessageId?: string) => void;
  setTopicApprovals: React.Dispatch<React.SetStateAction<Record<string, Approval>>>;
  refreshAllHostsInbox: () => Promise<void>;
  showToast: (msg: string) => void;
}

type InboxResolveBody = {
  decision: "approve" | "reject" | "choose";
  option?: string;
  reason?: string;
  expectedVersion?: number;
};

function formatApprovalStateLabel(apr: Approval, L: (zh: string, en: string) => string): string {
  if (apr.chosenOption) return apr.chosenOption;
  const st = classifyApprovalState(apr);
  if (st === "auto_updated") return L("自动更新", "Auto-updated");
  if (st === "undone") return L("已撤回", "Undone");
  if (st === "approved") {
    return apr.execStatus === "failed" ? L("执行失败", "Failed") : L("已通过", "Approved");
  }
  if (st === "custom_reply") return L("已回复", "Responded");
  if (st === "skipped") return L("已跳过", "Skipped");
  if (st === "rejected") return L("已拒绝", "Rejected");
  if (st === "canceled") return L("已撤回", "Canceled");
  return apr.status;
}

function formatResolveToast(
  apr: Approval,
  body: InboxResolveBody,
  L: (zh: string, en: string) => string,
  settled?: Approval,
): string {
  if (settled?.execStatus === "failed") {
    return settled.execError
      ? L(`已批准，但执行失败：${settled.execError}`, `Approved, but execution failed: ${settled.execError}`)
      : L("已批准，但执行失败", "Approved, but execution failed");
  }
  const selected = apr.options?.find((opt) => opt.id === body.option)?.label;
  if (selected) return L(`已选：${selected}`, `Selected: ${selected}`);
  if (body.decision === "approve") return L("已批准", "Approved");
  if (apr.kind === "decision") {
    return body.reason?.trim() ? L("已回复", "Responded") : L("已跳过", "Skipped");
  }
  return L("已拒绝", "Rejected");
}

async function resolveRemoteApproval(
  hostId: string,
  approvalId: string,
  payload: InboxResolveBody & { decidedBy: string },
): Promise<Approval | undefined> {
  const res = await relayClient.request(
    `/api/v1/approvals/${encodeURIComponent(approvalId)}/resolve`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    hostId,
  );
  if (res.ok) {
    try {
      return res.json<Approval>();
    } catch {
      return undefined;
    }
  }
  let message: string | undefined;
  try {
    message = res.json<{ error?: string }>()?.error;
  } catch {
    // A relay failure may have a non-JSON response.
  }
  throw new Error(message || `HTTP ${res.status}`);
}

function MobileInboxPendingList({
  entries,
  activeHostId,
  agents,
  L,
  onSelectTopic,
  onResolve,
}: {
  entries: MultiHostInboxEntry[];
  activeHostId: string | undefined;
  agents: Agent[];
  L: (zh: string, en: string) => string;
  onSelectTopic: (tid: string, hostId?: string, focusMessageId?: string) => void;
  onResolve: (entry: MultiHostInboxEntry, body: InboxResolveBody) => Promise<void>;
}) {
  if (entries.length === 0) {
    return <div className="m-bs-empty">{L("全部待办已清空", "All caught up")}</div>;
  }
  return (
    <>
      {entries.map((entry) => {
        const apr = entry.approval;
        const pending = apr?.status === "pending";
        const jumpToEntry = () => onSelectTopic(entry.topicId, entry.hostId, entry.focusMessageId);
        return (
          <div key={`${entry.hostId}:${entry.key}`} className="m-inbox-card">
            <button type="button" className="m-inbox-card-top" onClick={jumpToEntry}>
              <span className="m-inbox-host">
                {entry.hostName} · {entry.topicTitle}
              </span>
              <span
                className={
                  pending
                    ? "m-inbox-topic-link"
                    : `m-inbox-kind${entry.kind === "error" ? " is-err" : ""}`
                }
              >
                {pending ? L("进入话题 ›", "Open topic ›") : entry.badgeLabel}
              </span>
            </button>
            {pending ? (
              <InlineApprovalCard
                hostId={entry.hostId}
                hostName={entry.hostName}
                approval={apr}
                agents={entry.hostId === activeHostId ? agents : []}
                onResolve={(_, body) => onResolve(entry, body)}
              />
            ) : (
              <button type="button" className="m-inbox-card-title" onClick={jumpToEntry}>
                {entry.title}
              </button>
            )}
          </div>
        );
      })}
    </>
  );
}

function MobileInboxHistoryList({
  handledApprovals,
  agents,
  activeHostId,
  L,
  onSelectTopic,
  onOpenEvolution,
}: {
  handledApprovals: Approval[];
  agents: Agent[];
  activeHostId: string | undefined;
  L: (zh: string, en: string) => string;
  onSelectTopic: (tid: string, hostId?: string, focusMessageId?: string) => void;
  onOpenEvolution: (apr: Approval) => void;
}) {
  if (handledApprovals.length === 0) {
    return <div className="m-bs-empty">{L("暂无历史记录（自动更新与审批都会留档）", "No history yet (auto-updates and approvals appear here)")}</div>;
  }
  return (
    <div className="m-bs-group">
      {handledApprovals.map((apr, idx) => {
        const isEvolution = apr.actionType === EVOLUTION_APPLY_ACTION;
        const st = classifyApprovalState(apr);
        const isErr = apr.execStatus === "failed";
        const isUndone = st === "undone";
        return (
          <div className="approval-history-row" key={apr.id}>
            {idx > 0 && <div className="m-bs-div" />}
            <button
              type="button"
              className="m-bs-row"
              onClick={() => {
                if (isEvolution) {
                  onOpenEvolution(apr);
                  return;
                }
                onSelectTopic(apr.topicId, undefined, apr.cardMessageId || apr.sourceMessageId || undefined);
              }}
            >
              <span className="m-bs-row-main">
                <span className="m-bs-row-title">{apr.title}</span>
                <span className="m-bs-row-sub">
                  {apr.topicTitle || L("未命名话题", "Untitled topic")}
                </span>
              </span>
              <span className={`m-inbox-kind ${isErr ? "is-err" : isUndone ? "" : "is-done"}`}>
                {formatApprovalStateLabel(apr, L)}
              </span>
            </button>
            <ApprovalHistoryWorks approval={apr} agents={agents} hostId={activeHostId} />
          </div>
        );
      })}
    </div>
  );
}

function MobileInboxScopePills({
  hostsCount,
  activeHost,
  inboxScope,
  L,
  onChangeScope,
}: {
  hostsCount: number;
  activeHost: RelayHostState | undefined;
  inboxScope: "all" | "current";
  L: (zh: string, en: string) => string;
  onChangeScope: (scope: "all" | "current") => void;
}) {
  if (hostsCount <= 1) return null;
  return (
    <div className="m-dev-pills no-scrollbar">
      <button
        type="button"
        className={`m-dev-pill${inboxScope === "all" ? " is-active" : ""}`}
        onClick={() => onChangeScope("all")}
      >
        {L("全部设备", "All devices")}
      </button>
      {activeHost && (
        <button
          type="button"
          className={`m-dev-pill${inboxScope === "current" ? " is-active" : ""}`}
          onClick={() => onChangeScope("current")}
        >
          {L(`仅 ${activeHost.deviceName}`, `${activeHost.deviceName} only`)}
        </button>
      )}
    </div>
  );
}

function MobileInboxSheetHeader({
  inboxTab,
  L,
  onChangeTab,
  onClose,
}: {
  inboxTab: "pending" | "history";
  L: (zh: string, en: string) => string;
  onChangeTab: (tab: "pending" | "history") => void;
  onClose: () => void;
}) {
  return (
    <>
      <h3>{L("收件箱", "Inbox")}</h3>
      <div className="m-bs-head-right">
        <span className="seg">
          <button
            type="button"
            className={`seg-btn${inboxTab === "pending" ? " is-active" : ""}`}
            onClick={() => onChangeTab("pending")}
          >
            {L("待办", "Pending")}
          </button>
          <button
            type="button"
            className={`seg-btn${inboxTab === "history" ? " is-active" : ""}`}
            onClick={() => onChangeTab("history")}
          >
            {L("历史", "History")}
          </button>
        </span>
        <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
          <X size={16} />
        </button>
      </div>
    </>
  );
}

export function MobileInboxSheet({
  open,
  hosts,
  activeHost,
  agents,
  pendingByHost,
  handledApprovals,
  L,
  onClose,
  onSelectTopic,
  setTopicApprovals,
  refreshAllHostsInbox,
  showToast,
}: MobileInboxSheetProps) {
  const [inboxTab, setInboxTab] = useState<"pending" | "history">("pending");
  const [inboxScope, setInboxScope] = useState<"all" | "current">("all");
  const [evolutionDetail, setEvolutionDetail] = useState<Approval | null>(null);

  const visibleInboxEntries = useMemo(() => {
    const all =
      inboxScope === "all"
        ? Object.values(pendingByHost).flat()
        : pendingByHost[activeHost?.deviceId ?? ""] ?? [];
    return all.sort((a, b) => Date.parse(b.timestamp || "") - Date.parse(a.timestamp || ""));
  }, [pendingByHost, inboxScope, activeHost?.deviceId]);

  const handleResolveInboxApproval = async (
    entry: MultiHostInboxEntry,
    body: InboxResolveBody,
  ) => {
    const apr = entry.approval;
    if (!apr) return;
    try {
      const payload = { ...body, decidedBy: L("手机端", "Mobile") };
      let settled: Approval | undefined;
      if (entry.hostId === activeHost?.deviceId) {
        settled = await api.resolveApproval(apr.id, payload);
        setTopicApprovals((prev) => ({ ...prev, [settled!.id]: settled! }));
      } else {
        settled = await resolveRemoteApproval(entry.hostId, apr.id, payload);
      }
      showToast(formatResolveToast(apr, body, L, settled));
      await refreshAllHostsInbox();
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("操作失败", "Action failed"));
      throw e;
    }
  };

  return (
    <MobileBottomSheet
      open={open}
      onClose={onClose}
      ariaLabel={L("收件箱", "Inbox")}
      header={
        <MobileInboxSheetHeader
          inboxTab={inboxTab}
          L={L}
          onChangeTab={setInboxTab}
          onClose={onClose}
        />
      }
    >
      {inboxTab === "pending" && (
        <MobileInboxScopePills
          hostsCount={hosts.length}
          activeHost={activeHost}
          inboxScope={inboxScope}
          L={L}
          onChangeScope={setInboxScope}
        />
      )}

      {inboxTab === "pending" ? (
        <MobileInboxPendingList
          entries={visibleInboxEntries}
          activeHostId={activeHost?.deviceId}
          agents={agents}
          L={L}
          onSelectTopic={onSelectTopic}
          onResolve={handleResolveInboxApproval}
        />
      ) : (
        <MobileInboxHistoryList
          handledApprovals={handledApprovals}
          agents={agents}
          activeHostId={activeHost?.deviceId}
          L={L}
          onSelectTopic={onSelectTopic}
          onOpenEvolution={setEvolutionDetail}
        />
      )}
      {evolutionDetail && (
        <EvolutionDetailModal
          approval={evolutionDetail}
          agents={agents}
          hostId={activeHost?.deviceId}
          hostName={activeHost?.deviceName}
          onClose={() => setEvolutionDetail(null)}
          onUpdated={() => void refreshAllHostsInbox()}
          onJumpToMessage={(tid, mid) => { onSelectTopic(tid, undefined, mid); setEvolutionDetail(null); onClose(); }}
        />
      )}
    </MobileBottomSheet>
  );
}
