import { AlertCircle, Check, Eye, ShieldAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { ApiError, api, type Agent, type Approval, type EvolutionDetailResponse } from "../lib/api";
import { classifyApprovalState } from "../lib/approvalCard";
import {
  formatEvolutionTargetFallback,
  getEvolutionApprovalGate,
  getEvolutionApprovalStatusLabel,
  parseEvolutionPayloadDelete,
  type EvolutionApprovalBlockReason,
} from "../lib/evolutionDiff";
import { useI18n } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";
import { EvolutionDetailModal, EvolutionDiffView, EvolutionEvidenceList, EvolutionMoveNotice } from "./EvolutionDetailModal";
import "./EvolutionDetailModal.css";

interface ConflictBannerState { currentVersion?: number; currentContent?: string; }

export interface EvolutionApprovalCardBodyProps {
  approval: Approval;
  agents: Agent[];
  hostId?: string;
  hostName?: string;
  targetName: string;
  submitting: boolean;
  submittingAction: "approve" | "reject" | "choose" | "skip" | null;
  onRunResolve: (body: { decision: "approve" | "reject" | "choose"; reason?: string; expectedVersion?: number }) => Promise<{ ok: boolean; approval?: Approval; error?: unknown }>;
}

function getGateHint(reason: EvolutionApprovalBlockReason, L: (zh: string, en: string) => string): string {
  switch (reason) {
    case "remote_delete": return L("永久删除仅限电脑本机确认", "Permanent delete requires local confirmation");
    case "remote_readonly": return L("远程端仅支持拒绝，请在电脑本机批准", "Reject only on remote; approve on local desktop");
    case "loading": return L("正在加载改动详情，加载完成前暂不可批准", "Loading diff before approval");
    case "load_error": return L("未加载改动详情，暂不可批准", "Diff unavailable; approval disabled");
    default: return L("请核对改动后再批准", "Review changes before approving");
  }
}

function EvolutionSettledBody({
  approval, approvalState, agents, hostId, hostName, isRemote, detailOpen, setDetailOpen, onUpdated,
}: {
  approval: Approval;
  approvalState: ReturnType<typeof classifyApprovalState>;
  agents: Agent[];
  hostId?: string;
  hostName?: string;
  isRemote: boolean;
  detailOpen: boolean;
  setDetailOpen: (open: boolean) => void;
  onUpdated: (next: Approval) => void;
}) {
  const { L } = useI18n();
  const settledMain = approvalState === "auto_updated"
    ? L("已自动更新", "Auto-updated")
    : getEvolutionApprovalStatusLabel(approvalState, approval.execStatus, L);
  return (
    <>
      {approval.summary && <div className="inline-apr-summary">{approval.summary}</div>}
      <div className="inline-apr-settled">
        <div className="inline-apr-settled-main">{settledMain}</div>
        {approval.execStatus === "succeeded" && approval.execSummary && <div className="inline-apr-settled-sub">{approval.execSummary}</div>}
        {approval.execStatus === "failed" && (
          <div className="inline-apr-settled-err">
            {approval.execError ? L(`执行失败：${approval.execError}`, `Execution failed: ${approval.execError}`) : L("执行失败", "Execution failed")}
          </div>
        )}
        {approval.decisionReason && <div className="inline-apr-settled-sub">{L(`理由：${approval.decisionReason}`, `Reason: ${approval.decisionReason}`)}</div>}
      </div>
      <div className="inline-apr-foot">
        <span className="inline-apr-gate-hint">
          {isRemote ? L("远程只读 · 详情仅限本机", "Remote · Details local only") : L("可查看逐字改动与依据", "Inspect diff and evidence")}
        </span>
        <div className="inline-apr-btns">
          <button type="button" className="btn" onClick={() => setDetailOpen(true)}>
            <Eye size={13} /><span>{L("查看改动详情", "View details")}</span>
          </button>
        </div>
      </div>
      {detailOpen && (
        <EvolutionDetailModal approval={approval} agents={agents} hostId={hostId} hostName={hostName} onClose={() => setDetailOpen(false)} onUpdated={onUpdated} />
      )}
    </>
  );
}

function EvolutionPendingContent({
  approval, agents, isRemote, remoteDeleteBlocked, loading, loadError, loadErrorStatus, detail, expectedVersion, onRetry,
}: {
  approval: Approval;
  agents: Agent[];
  isRemote: boolean;
  remoteDeleteBlocked: boolean;
  loading: boolean;
  loadError: string;
  loadErrorStatus: number | null;
  detail: EvolutionDetailResponse | null;
  expectedVersion?: number;
  onRetry: () => void;
}) {
  const { L } = useI18n();
  if (isRemote) {
    return (
      <div className="evo-banner is-warn">
        <div className="evo-banner-title">
          <ShieldAlert size={13} />
          {remoteDeleteBlocked ? L("永久删除仅限电脑本机确认", "Permanent delete requires local desktop") : L("请在电脑本机查看详情并批准", "Review and approve on local desktop")}
        </div>
        <div>
          {remoteDeleteBlocked
            ? L("远程端暂不支持查看改动详情或批准永久删除操作，你可以直接拒绝此提案，或回到电脑本机处理。", "Remote clients cannot inspect or approve permanent deletions. Reject here or handle it on your local desktop.")
            : L("当前远程端暂不支持拉取改动详情与批准，你可以直接拒绝此提案，或回到电脑本机核对后处理。", "Remote clients cannot load diff details or approve this proposal yet. Reject here or handle it on your local desktop.")}
        </div>
      </div>
    );
  }
  if (loading && !detail) return <div className="evo-loading">{L("正在加载改动详情…", "Loading changes…")}</div>;
  if (loadError && !detail) {
    return (
      <div className="evo-banner is-danger">
        <div className="evo-banner-title">
          <AlertCircle size={13} />
          {loadErrorStatus === 403 ? L("需本机或升级主机后查看详情", "Local access or host upgrade required") : L("改动详情加载失败", "Failed to load changes")}
        </div>
        <div>{loadError}</div>
        <div><button type="button" className="btn btn-sm" onClick={onRetry}>{L("重试", "Retry")}</button></div>
      </div>
    );
  }
  if (!detail) return null;
  const targetTitle = detail.targetLabel || formatEvolutionTargetFallback(detail.payload.targetType, L);
  return (
    <>
      <div className="evo-meta-row">
        <span>{targetTitle}</span>
        {expectedVersion != null && <span className="evo-version-badge">v{expectedVersion}</span>}
      </div>
      <EvolutionMoveNotice detail={detail} approval={approval} />
      <EvolutionDiffView beforeText={detail.payload.baseText ?? ""} afterText={detail.payload.afterText ?? ""} isDelete={detail.payload.delete} />
      <EvolutionEvidenceList details={detail.evidenceDetails ?? []} agents={agents} />
    </>
  );
}

export function EvolutionApprovalCardBody({
  approval: initialApproval, agents, hostId, hostName, targetName, submitting, submittingAction, onRunResolve,
}: EvolutionApprovalCardBodyProps) {
  const { L } = useI18n();
  const [localApproval, setLocalApproval] = useState(initialApproval);
  const approval = initialApproval.status === "pending" && localApproval.status === "pending"
    ? initialApproval
    : localApproval.id === initialApproval.id && localApproval.status !== "pending" ? localApproval : initialApproval;

  const approvalState = classifyApprovalState(approval);
  const isPending = approvalState === "pending";
  const isRemote = Boolean(hostId) || relayClient.isRemoteMode();
  const isDelete = parseEvolutionPayloadDelete(approval.payloadJson);

  const [detail, setDetail] = useState<EvolutionDetailResponse | null>(null);
  const [loading, setLoading] = useState(isPending && !isRemote);
  const [loadError, setLoadError] = useState("");
  const [loadErrorStatus, setLoadErrorStatus] = useState<number | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [conflict, setConflict] = useState<ConflictBannerState | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);

  useEffect(() => {
    if (!isPending || isRemote) { setLoading(false); return; }
    let active = true;
    setLoading(true); setLoadError(""); setLoadErrorStatus(null);
    api.getApprovalEvolution(approval.id)
      .then((resp) => { if (active) { setDetail(resp); setLoading(false); } })
      .catch((e: unknown) => {
        if (!active) return;
        setLoadErrorStatus(e instanceof ApiError ? e.status : null);
        setLoadError(e instanceof Error ? e.message : String(e));
        setLoading(false);
      });
    return () => { active = false; };
  }, [approval.id, isPending, isRemote, reloadSeq]);

  const expectedVersion = detail?.payload.baseVersion;
  const gate = getEvolutionApprovalGate({ isRemote, isDelete, loading, loadError, hasDetail: Boolean(detail), expectedVersion });

  const handleApprove = async () => {
    if (!gate.canApprove || submitting) return;
    setConflict(null);
    const res = await onRunResolve({ decision: "approve", expectedVersion });
    if (res.ok && res.approval) { setLocalApproval(res.approval); return; }
    if (!res.ok && res.error instanceof ApiError && res.error.status === 409) {
      const data = res.error.data;
      setConflict({
        currentVersion: typeof data?.currentVersion === "number" ? data.currentVersion : undefined,
        currentContent: typeof data?.currentContent === "string" ? data.currentContent : undefined,
      });
      setReloadSeq((n) => n + 1);
    }
  };

  const handleReject = async () => {
    if (submitting) return;
    const res = await onRunResolve({ decision: "reject", reason: rejectReason });
    if (res.ok) { setRejectOpen(false); if (res.approval) setLocalApproval(res.approval); }
  };

  if (!isPending) {
    return (
      <EvolutionSettledBody
        approval={approval} approvalState={approvalState} agents={agents} hostId={hostId} hostName={hostName}
        isRemote={isRemote} detailOpen={detailOpen} setDetailOpen={setDetailOpen} onUpdated={setLocalApproval}
      />
    );
  }

  return (
    <>
      {approval.summary && <div className="inline-apr-summary">{approval.summary}</div>}
      <EvolutionPendingContent
        approval={approval} agents={agents} isRemote={isRemote} remoteDeleteBlocked={gate.remoteDeleteBlocked}
        loading={loading} loadError={loadError} loadErrorStatus={loadErrorStatus}
        detail={detail} expectedVersion={expectedVersion} onRetry={() => setReloadSeq((n) => n + 1)}
      />
      {conflict && (
        <div className="evo-banner is-warn">
          <div className="evo-banner-title">
            <AlertCircle size={13} />
            {L(
              `目标内容已变化${conflict.currentVersion != null ? `（当前 v${conflict.currentVersion}）` : ""}，已刷新最新改动`,
              `Target changed${conflict.currentVersion != null ? ` (now v${conflict.currentVersion})` : ""}; refreshed latest diff`,
            )}
          </div>
          {conflict.currentContent != null && <div className="evo-quote-box">{conflict.currentContent || L("（已为空）", "(empty)")}</div>}
        </div>
      )}
      {rejectOpen && (
        <div className="inline-apr-input-row">
          <input
            type="text" className="inline-apr-input" autoFocus value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) void handleReject();
              else if (e.key === "Escape") setRejectOpen(false);
            }}
            placeholder={L(`写一句拒绝理由（可选，会回传给${targetName}）`, `Optional reason for rejecting (sent to ${targetName})`)}
            disabled={submitting}
          />
          <button type="button" className="btn danger" disabled={submitting} onClick={() => void handleReject()}>{L("确认拒绝", "Reject")}</button>
          <button type="button" className="btn" disabled={submitting} onClick={() => setRejectOpen(false)}>{L("取消", "Cancel")}</button>
        </div>
      )}
      <div className="inline-apr-foot">
        <span className="inline-apr-gate-hint">{getGateHint(gate.blockReason, L)}</span>
        <div className="inline-apr-btns">
          {!rejectOpen && <button type="button" className="btn" disabled={submitting} onClick={() => setRejectOpen(true)}>{L("拒绝", "Reject")}</button>}
          <button type="button" className="btn primary" disabled={submitting || !gate.canApprove} onClick={() => void handleApprove()}>
            <Check size={13} /><span>{submittingAction === "approve" ? L("执行中…", "Running…") : L("批准并执行", "Approve & run")}</span>
          </button>
        </div>
      </div>
    </>
  );
}
