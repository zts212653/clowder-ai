import { useCallback, useEffect, useState } from "react";
import { Check, History } from "lucide-react";
import { ApiError, api, type Agent, type Approval, type EvolutionDetailResponse } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";
import {
  EvolutionConflictNotice,
  EvolutionDetailContent,
  EvolutionDetailModal,
  type EvolutionConflictInfo,
} from "./EvolutionDetailModal";

export interface LegacyEvolutionFooterProps {
  approval: Approval;
  agents: Agent[];
  isPending: boolean;
  isRemoteHost: boolean;
  submitting: boolean;
  submittingAction: "approve" | "reject" | "choose" | "skip" | null;
  onRunResolve: (body: {
    decision: "approve" | "reject" | "choose";
    reason?: string;
    expectedVersion?: number;
  }) => Promise<{ ok: boolean; approval?: Approval; error?: unknown } | void>;
}

/**
 * Compatibility view for legacy `evolution.apply` approval cards rendered inside
 * the topic timeline. Blocks blind approval while details are loading, failed, or
 * viewed remotely; surfaces 409 conflicts for explicit second confirmation.
 */
export function EvolutionApprovalCardSection({
  approval, agents, isPending, isRemoteHost, submitting, submittingAction, onRunResolve,
}: LegacyEvolutionFooterProps) {
  const { L } = useI18n();
  const isRemoteReadOnly = isRemoteHost || relayClient.isRemoteMode();
  const [detail, setDetail] = useState<EvolutionDetailResponse | null>(null);
  const [loading, setLoading] = useState(!isRemoteReadOnly);
  const [loadError, setLoadError] = useState("");
  const [conflict, setConflict] = useState<EvolutionConflictInfo | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [settledApproval, setSettledApproval] = useState<Approval>(approval);

  useEffect(() => { setSettledApproval(approval); }, [approval]);

  const loadDetail = useCallback(async () => {
    if (isRemoteReadOnly) return;
    setLoading(true);
    setLoadError("");
    try { setDetail(await api.getApprovalEvolution(approval.id)); }
    catch (e) { setLoadError(e instanceof Error ? e.message : String(e)); }
    finally { setLoading(false); }
  }, [approval.id, isRemoteReadOnly]);

  useEffect(() => { if (!isRemoteReadOnly && isPending) void loadDetail(); }, [isRemoteReadOnly, isPending, loadDetail]);

  const handleApprove = async (expectedVersion?: number) => {
    if (isRemoteReadOnly || !detail || loading || loadError || submitting) return;
    const res = await onRunResolve({ decision: "approve", ...(expectedVersion != null ? { expectedVersion } : {}) });
    if (res && res.ok) {
      setConflict(null);
      if (res.approval) setSettledApproval(res.approval);
      return;
    }
    if (res && res.error instanceof ApiError && res.error.status === 409) {
      setConflict({
        currentVersion: typeof res.error.data?.currentVersion === "number" ? res.error.data.currentVersion : undefined,
        currentContent: typeof res.error.data?.currentContent === "string" ? res.error.data.currentContent : undefined,
      });
      await loadDetail();
    }
  };

  if (!isPending) {
    return (
      <div className="inline-apr-foot">
        <span className="inline-apr-gate-hint">
          {isRemoteReadOnly ? L("仅限本机桌面端查看详情或撤回", "Details and rollback are local desktop only") : L("可查看变更详情与依据来源", "Inspect diff and evidence")}
        </span>
        <div className="inline-apr-btns">
          <button type="button" className="btn" onClick={() => setDetailOpen(true)}>
            <History size={13} /><span>{L("查看详情", "View details")}</span>
          </button>
        </div>
        {detailOpen && (
          <EvolutionDetailModal
            approval={settledApproval}
            agents={agents}
            hostId={isRemoteHost ? "remote" : undefined}
            onClose={() => setDetailOpen(false)}
            onUpdated={(updated) => setSettledApproval(updated)}
          />
        )}
      </div>
    );
  }

  return (
    <div className="evo-legacy-wrap">
      <EvolutionDetailContent
        isRemoteReadOnly={isRemoteReadOnly}
        remoteHint={L("为防止盲签，请在本机桌面端查看完整变更与依据后再处理。", "To prevent blind approval, review full details on the local desktop app.")}
        loading={loading}
        loadError={loadError}
        loadErrorTitle={L("详情加载失败，已禁用批准以防盲签", "Details failed to load; approval disabled")}
        detail={detail}
        approval={approval}
        agents={agents}
        onRetry={() => void loadDetail()}
      />
      {conflict && (
        <EvolutionConflictNotice
          conflict={conflict}
          title={L(`目标内容已变化${conflict.currentVersion != null ? `（当前 v${conflict.currentVersion}）` : ""}，请确认是否继续覆盖`, `Content changed${conflict.currentVersion != null ? ` (current v${conflict.currentVersion})` : ""}. Confirm before overwriting.`)}
        />
      )}
      <div className="inline-apr-foot">
        <span className="inline-apr-gate-hint">
          {isRemoteReadOnly ? L("远端只读", "Remote read-only") : L("历史审批单 · 请核对变更后再批准", "Legacy approval · Review changes before approving")}
        </span>
        <div className="inline-apr-btns">
          <button type="button" className="btn" disabled={submitting || isRemoteReadOnly} onClick={() => void onRunResolve({ decision: "reject" })}>
            {L("拒绝", "Reject")}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={submitting || isRemoteReadOnly || loading || Boolean(loadError) || !detail}
            onClick={() => void handleApprove(conflict?.currentVersion ?? detail?.payload.baseVersion)}
          >
            <Check size={13} />
            <span>
              {submittingAction === "approve" ? L("执行中…", "Running…")
                : conflict ? L("确认仍要覆盖", "Confirm overwrite") : L("批准并执行", "Approve & run")}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
