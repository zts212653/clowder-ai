import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle, ArrowUpRight, Check, History, MessageSquare, RotateCcw, ShieldAlert, User, X,
} from "lucide-react";
import {
  ApiError, api, type Agent, type Approval, type EvolutionDetailResponse, type EvolutionEvidenceDetail,
} from "../lib/api";
import { classifyApprovalState, parseEvolutionExecResult } from "../lib/approvalCard";
import {
  diffEvolutionText, formatEvolutionTargetFallback, formatEvolutionUndoBlockedReason,
} from "../lib/evolutionDiff";
import { useI18n } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";
import "./EvolutionDetailModal.css";

type LFn = (zh: string, en: string) => string;

export interface EvolutionConflictInfo {
  currentVersion?: number;
  currentContent?: string;
}

export interface EvolutionDetailModalProps {
  approval: Approval;
  agents: Agent[];
  hostId?: string;
  onClose: () => void;
  onUpdated?: (approval: Approval) => void;
  onJumpToMessage?: (topicId: string, messageId?: string) => void;
  onManageTarget?: (targetType: string, targetId: string) => void;
}

export function getEvolutionStatusDisplay(approval: Approval, L: LFn) {
  const st = classifyApprovalState(approval);
  if (st === "undone") return { text: L("已撤回", "Undone"), className: "is-rejected", kind: "undone" as const };
  if (approval.status === "approved" && approval.execStatus === "failed") {
    return { text: L("执行失败", "Failed"), className: "is-error", kind: "failed" as const };
  }
  if (st === "auto_updated") return { text: L("自动更新", "Auto-updated"), className: "is-approved", kind: "auto" as const };
  if (st === "approved") return { text: L("已批准", "Approved"), className: "is-approved", kind: "other" as const };
  if (st === "rejected") return { text: L("已拒绝", "Rejected"), className: "is-rejected", kind: "other" as const };
  if (st === "canceled") return { text: L("已撤回", "Canceled"), className: "is-rejected", kind: "other" as const };
  return { text: L("待审批", "Pending"), className: "is-action", kind: "other" as const };
}

function formatEvidenceTime(iso?: string): string {
  const ts = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function EvolutionDiffView({
  beforeText, afterText, isDelete,
}: { beforeText: string; afterText: string; isDelete?: boolean }) {
  const { L } = useI18n();
  const diff = useMemo(() => diffEvolutionText(beforeText, isDelete ? "" : afterText), [beforeText, afterText, isDelete]);
  return (
    <div className="evo-section">
      <div className="evo-section-head">
        <span>{L("变更对比", "Changes")}</span>
        <span className="evo-diff-stats">
          {diff.removedChars > 0 && <span className="evo-stat-del">−{diff.removedChars}</span>}
          {diff.addedChars > 0 && <span className="evo-stat-add">+{diff.addedChars}</span>}
        </span>
      </div>
      <div className="evo-diff-box" data-testid="evolution-diff-box">
        {isDelete && <div><span className="evo-diff-flag">{L("永久删除", "Permanent delete")}</span></div>}
        {!isDelete && diff.isCleared && <div><span className="evo-diff-flag">{L("已清空正文", "Content cleared")}</span></div>}
        {!isDelete && diff.isInitial && <div><span className="evo-diff-flag is-initial">{L("新增内容", "Added content")}</span></div>}
        {diff.segments.length === 0 ? (
          <span className="evo-ev-missing">{L("（无文本内容）", "(empty)")}</span>
        ) : diff.segments.map((seg, idx) =>
          seg.kind === "del" ? <del key={idx} className="evo-diff-del">{seg.text}</del>
            : seg.kind === "add" ? <ins key={idx} className="evo-diff-add">{seg.text}</ins>
              : <span key={idx}>{seg.text}</span>
        )}
      </div>
    </div>
  );
}

export function EvolutionEvidenceList({
  details, agents, onJumpToMessage,
}: { details: EvolutionEvidenceDetail[]; agents: Agent[]; onJumpToMessage?: (topicId: string, messageId?: string) => void }) {
  const { L } = useI18n();
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  if (details.length === 0) return null;
  return (
    <div className="evo-section">
      <div className="evo-section-head"><span>{L("依据来源", "Evidence")} ({details.length})</span></div>
      <div className="evo-ev-list">
        {details.map((ev) => {
          const agent = ev.agentId ? agentMap.get(ev.agentId) : undefined;
          const canJump = Boolean(!ev.missing && ev.topicId && onJumpToMessage);
          return (
            <div key={ev.messageId} className="evo-ev-item">
              <div className="evo-ev-top">
                {agent ? <AgentAvatar agent={agent} size={AVATAR_SIZE.inline} /> : (
                  <span className="evo-ev-avatar-fallback" aria-hidden="true">
                    {ev.senderType === "user" ? <User size={11} /> : <MessageSquare size={11} />}
                  </span>
                )}
                <span className="evo-ev-sender">
                  {ev.missing ? L("未知消息", "Unavailable message") : ev.senderName || (ev.senderType === "user" ? L("你", "You") : L("系统", "System"))}
                </span>
                {ev.topicTitle && <span className="evo-ev-topic">{ev.topicTitle}</span>}
                {ev.createdAt && <span className="evo-ev-time">{formatEvidenceTime(ev.createdAt)}</span>}
              </div>
              {ev.missing ? (
                <div className="evo-ev-missing">{L("原消息不可见或已删除", "Original message is unavailable or deleted")}</div>
              ) : (
                <>
                  {ev.snippet && <div className="evo-ev-snippet">{ev.snippet}</div>}
                  {canJump && (
                    <div className="evo-ev-actions">
                      <button type="button" className="evo-link-btn" onClick={() => onJumpToMessage!(ev.topicId!, ev.messageId)}>
                        {L("跳转原消息", "Jump to message")} <ArrowUpRight size={12} />
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function EvolutionMoveNotice({ detail, approval }: { detail: EvolutionDetailResponse; approval: Approval }) {
  const { L } = useI18n();
  const moveId = detail.execResult?.moveId;
  if (!detail.hasMove && !detail.payload.move && !moveId) return null;
  const isPartialFailure = approval.execStatus === "failed" && Boolean(moveId);
  const retained = Boolean(detail.moveRetained || detail.execResult?.moveRetained);
  const scopeLabel = detail.payload.move?.scope === "global"
    ? L("全局长期记忆", "Global long-term memory")
    : L("成员长期记忆", "Member long-term memory");
  return (
    <div className={`evo-banner${isPartialFailure ? " is-warn" : " is-info"}`}>
      <div className="evo-banner-title">
        <History size={13} />
        {isPartialFailure ? L("转存已落盘，但正文更新失败", "Archive saved, but content update failed")
          : retained ? L("已保留转存的长期记忆副本", "Archived long-term memory copy retained")
            : L("包含长期记忆转存", "Includes long-term memory archive")}
      </div>
      <div>{scopeLabel}{moveId && <> · <span className="evo-mono">{moveId}</span></>}</div>
      {detail.payload.move?.text && <div className="evo-quote-box">{detail.payload.move.text}</div>}
      {isPartialFailure && approval.execSummary && <div>{approval.execSummary}</div>}
      <div>{L("撤回正文会保留已转存的长期记忆副本。", "Undoing the content change keeps the archived long-term memory copy.")}</div>
    </div>
  );
}

export function EvolutionConflictNotice({ conflict, title }: { conflict: EvolutionConflictInfo; title: string }) {
  const { L } = useI18n();
  return (
    <div className="evo-banner is-warn">
      <div className="evo-banner-title"><AlertCircle size={13} />{title}</div>
      {conflict.currentContent != null && (
        <div className="evo-quote-box">{conflict.currentContent || L("（已为空）", "(empty)")}</div>
      )}
    </div>
  );
}

/** Shared body used by both EvolutionDetailModal and legacy inline cards. */
export function EvolutionDetailContent({
  isRemoteReadOnly, remoteHint, loading, loadError, loadErrorTitle, detail, approval, agents, onRetry, onJumpToMessage,
}: {
  isRemoteReadOnly: boolean;
  remoteHint: string;
  loading: boolean;
  loadError: string;
  loadErrorTitle?: string;
  detail: EvolutionDetailResponse | null;
  approval: Approval;
  agents: Agent[];
  onRetry: () => void;
  onJumpToMessage?: (topicId: string, messageId?: string) => void;
}) {
  const { L } = useI18n();
  if (isRemoteReadOnly) {
    return (
      <div className="evo-banner is-warn">
        <div className="evo-banner-title"><ShieldAlert size={13} />{L("仅限本机桌面端操作", "Local desktop only")}</div>
        <div>{remoteHint}</div>
      </div>
    );
  }
  if (loading && !detail) return <div className="evo-loading">{L("正在加载详情…", "Loading details…")}</div>;
  if (loadError && !detail) {
    return (
      <div className="evo-banner is-danger">
        <div className="evo-banner-title"><AlertCircle size={13} />{loadErrorTitle || L("加载失败", "Failed to load")}</div>
        <div>{loadError}</div>
        <div><button type="button" className="btn btn-sm" onClick={onRetry}>{L("重试", "Retry")}</button></div>
      </div>
    );
  }
  if (!detail) return null;
  return (
    <>
      <EvolutionMoveNotice detail={detail} approval={approval} />
      <EvolutionDiffView beforeText={detail.payload.baseText ?? ""} afterText={detail.payload.afterText ?? ""} isDelete={detail.payload.delete} />
      <EvolutionEvidenceList details={detail.evidenceDetails ?? []} agents={agents} onJumpToMessage={onJumpToMessage} />
    </>
  );
}

function EvolutionModalFooter({
  isRemoteReadOnly, detail, approval, undoing, canManage, onUndo, onManageTarget, onJumpToMessage, onClose,
}: {
  isRemoteReadOnly: boolean;
  detail: EvolutionDetailResponse | null;
  approval: Approval;
  undoing: boolean;
  canManage: boolean;
  onUndo: () => void;
  onManageTarget?: (targetType: string, targetId: string) => void;
  onJumpToMessage?: (topicId: string, messageId?: string) => void;
  onClose: () => void;
}) {
  const { L } = useI18n();
  const showNotLatestJump = detail?.undoBlockedReason === "auto_rollback_not_latest" && canManage;
  return (
    <div className="evo-foot">
      <div className="evo-foot-hint">
        {isRemoteReadOnly ? L("只读模式", "Read-only")
          : detail && !detail.undoable && detail.undoBlockedReason
            ? formatEvolutionUndoBlockedReason(detail.undoBlockedReason, L)
            : detail?.undoable ? L("撤回后将恢复到改前版本", "Restores the previous version") : ""}
      </div>
      <div className="evo-foot-actions">
        {showNotLatestJump && (
          <button type="button" className="btn" onClick={() => { onManageTarget!(detail!.payload.targetType, detail!.payload.targetId); onClose(); }}>
            {detail!.payload.targetType === "profile" ? L("管理成员画像", "Open profile") : L("管理活记忆", "Open memory")}
          </button>
        )}
        {approval.topicId && onJumpToMessage && !isRemoteReadOnly && (
          <button type="button" className="btn" onClick={() => { onJumpToMessage(approval.topicId, approval.cardMessageId || approval.sourceMessageId || undefined); onClose(); }}>
            {L("查看原话题", "Open topic")}
          </button>
        )}
        {!isRemoteReadOnly && detail?.undoable && (
          <button type="button" className="btn primary" disabled={undoing} onClick={onUndo}>
            <RotateCcw size={13} />
            {undoing ? L("撤回中…", "Undoing…") : L("一键撤回", "Undo")}
          </button>
        )}
        <button type="button" className="btn" onClick={onClose}>{L("关闭", "Close")}</button>
      </div>
    </div>
  );
}

export function EvolutionDetailModal({
  approval: initialApproval, agents, hostId, onClose, onUpdated, onJumpToMessage, onManageTarget,
}: EvolutionDetailModalProps) {
  const { L } = useI18n();
  const isRemoteReadOnly = Boolean(hostId) || relayClient.isRemoteMode();
  const [detail, setDetail] = useState<EvolutionDetailResponse | null>(null);
  const [loading, setLoading] = useState(!isRemoteReadOnly);
  const [loadError, setLoadError] = useState("");
  const [undoing, setUndoing] = useState(false);
  const [undoError, setUndoError] = useState("");
  const [conflict, setConflict] = useState<EvolutionConflictInfo | null>(null);

  const approval = detail?.approval ?? initialApproval;
  const parsedExec = useMemo(() => detail?.execResult ?? parseEvolutionExecResult(approval.execResultJson), [detail?.execResult, approval.execResultJson]);
  const statusDisplay = getEvolutionStatusDisplay(approval, L);

  const loadDetail = useCallback(async () => {
    if (isRemoteReadOnly) return;
    setLoading(true);
    setLoadError("");
    try { setDetail(await api.getApprovalEvolution(initialApproval.id)); }
    catch (e) { setLoadError(e instanceof Error ? e.message : String(e)); }
    finally { setLoading(false); }
  }, [initialApproval.id, isRemoteReadOnly]);

  useEffect(() => { if (!isRemoteReadOnly) void loadDetail(); }, [isRemoteReadOnly, loadDetail]);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const handleUndo = async () => {
    if (isRemoteReadOnly || !detail?.undoable || undoing) return;
    setUndoing(true); setUndoError(""); setConflict(null);
    try {
      const res = await api.undoApproval(approval.id);
      onUpdated?.(res.approval);
      await loadDetail();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setConflict({
          currentVersion: typeof e.data?.currentVersion === "number" ? e.data.currentVersion : undefined,
          currentContent: typeof e.data?.currentContent === "string" ? e.data.currentContent : undefined,
        });
        setUndoError(e.message || L("目标内容已变化，无法撤回", "Content changed; cannot undo"));
        await loadDetail();
        return;
      }
      setUndoError(e instanceof Error ? e.message : String(e));
    } finally { setUndoing(false); }
  };

  const title = detail?.targetLabel || formatEvolutionTargetFallback(detail?.payload.targetType ?? parsedExec?.targetType, L);
  const baseVer = detail?.payload.baseVersion;
  const afterVer = parsedExec?.afterVersion;
  const undoVer = parsedExec?.undoVersion;
  const canManage = Boolean(onManageTarget && detail?.payload.targetType && detail.payload.targetId && !detail.targetMissing);

  const modal = (
    <div className="evo-scrim" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="evo-modal">
        <div className="evo-head">
          <div className="evo-head-main">
            <div className="evo-title-row">
              <h2 className="evo-title">{title}</h2>
              <span className={`inbox-kind-chip ${statusDisplay.className}`}>
                {statusDisplay.kind === "auto" && <Check size={10} />}
                {statusDisplay.kind === "failed" && <X size={10} />}
                {statusDisplay.kind === "undone" && <RotateCcw size={10} />}
                {statusDisplay.text}
              </span>
            </div>
            <div className="evo-meta-row">
              {(baseVer != null || afterVer != null) && (
                <span className="evo-version-badge">v{baseVer ?? "?"} → v{afterVer ?? "?"}{undoVer != null ? ` → v${undoVer}` : ""}</span>
              )}
              {approval.topicTitle && <span>{approval.topicTitle}</span>}
              {detail?.targetMissing && <span>{L("目标已删除", "Target deleted")}</span>}
            </div>
          </div>
          <button type="button" className="icon-btn is-sm" aria-label={L("关闭", "Close")} onClick={onClose}><X size={14} /></button>
        </div>

        <div className="evo-body">
          {!isRemoteReadOnly && approval.execStatus === "failed" && detail && (
            <div className="evo-banner is-danger">
              <div className="evo-banner-title"><AlertCircle size={13} />{L("执行失败", "Execution failed")}</div>
              <div>{approval.execError || approval.execSummary || L("未能完成写入", "Write failed")}</div>
            </div>
          )}
          <EvolutionDetailContent
            isRemoteReadOnly={isRemoteReadOnly}
            remoteHint={L("为保护隐私与本机记忆，自动更新详情与撤回操作仅支持在本机桌面端查看和执行。", "For privacy, auto-update details and rollback are only available on the local desktop app.")}
            loading={loading} loadError={loadError} detail={detail} approval={approval} agents={agents}
            onRetry={() => void loadDetail()}
            onJumpToMessage={onJumpToMessage ? (tid, mid) => { onJumpToMessage(tid, mid); onClose(); } : undefined}
          />
          {conflict && (
            <EvolutionConflictNotice
              conflict={conflict}
              title={L(`目标内容已变化${conflict.currentVersion != null ? `（当前 v${conflict.currentVersion}）` : ""}`, `Content changed${conflict.currentVersion != null ? ` (current v${conflict.currentVersion})` : ""}`)}
            />
          )}
          {undoError && !conflict && <div className="evo-banner is-danger">{undoError}</div>}
        </div>

        <EvolutionModalFooter
          isRemoteReadOnly={isRemoteReadOnly} detail={detail} approval={approval} undoing={undoing}
          canManage={canManage} onUndo={() => void handleUndo()} onManageTarget={onManageTarget}
          onJumpToMessage={onJumpToMessage} onClose={onClose}
        />
      </div>
    </div>
  );
  return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
}
