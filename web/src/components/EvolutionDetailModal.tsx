import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, ArrowUpRight, Check, History, MessageSquare, RotateCcw, ShieldAlert, User, X } from "lucide-react";
import { ApiError, api, type Agent, type Approval, type EvolutionDetailResponse, type EvolutionEvidenceDetail } from "../lib/api";
import { classifyApprovalState, parseEvolutionExecResult } from "../lib/approvalCard";
import {
  classifyEvolutionUndoError,
  diffEvolutionText,
  formatEvolutionTargetFallback,
  formatEvolutionUndoBlockedReason,
  formatEvolutionVersionLabel,
} from "../lib/evolutionDiff";
import { useI18n } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";
import { useDialogFocusTrap } from "../lib/useDialogFocusTrap";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";
import "./EvolutionDetailModal.css";

type LFn = (zh: string, en: string) => string;
interface ConflictInfo { currentVersion?: number; currentContent?: string; }

export const EvolutionDetailOpenerContext = createContext<((approval: Approval) => void) | null>(null);

export interface EvolutionDetailModalProps {
  approval: Approval;
  agents: Agent[];
  hostId?: string;
  hostName?: string;
  onClose: () => void;
  onUpdated?: (approval: Approval) => void;
  onJumpToMessage?: (topicId: string, messageId?: string) => void;
  onManageTarget?: (targetType: string, targetId: string) => void;
}

function getStatusDisplay(approval: Approval, L: LFn) {
  const st = classifyApprovalState(approval);
  if (st === "undone") return { text: L("已撤回", "Undone"), className: "is-rejected", kind: "undone" as const };
  if (approval.status === "approved" && approval.execStatus === "failed") return { text: L("执行失败", "Failed"), className: "is-error", kind: "failed" as const };
  if (st === "auto_updated") return { text: L("自动更新", "Auto-updated"), className: "is-approved", kind: "auto" as const };
  if (st === "approved") return { text: L("已批准", "Approved"), className: "is-approved", kind: "other" as const };
  if (st === "rejected") return { text: L("已拒绝", "Rejected"), className: "is-rejected", kind: "other" as const };
  if (st === "canceled") return { text: L("已撤回", "Canceled"), className: "is-rejected", kind: "other" as const };
  return { text: L("待审批", "Pending"), className: "is-action", kind: "other" as const };
}

function formatEvidenceTime(iso?: string): string {
  const ts = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts), p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function EvolutionDiffView({ beforeText, afterText, isDelete, failed }: { beforeText: string; afterText: string; isDelete?: boolean; failed?: boolean }) {
  const { L } = useI18n();
  const diff = useMemo(() => diffEvolutionText(beforeText, isDelete ? "" : afterText), [beforeText, afterText, isDelete]);
  return (
    <div className="evo-section">
      <div className="evo-section-head">
        <span>{failed ? L("拟议改动（未生效）", "Proposed changes (not applied)") : L("变更对比", "Changes")}</span>
        <span className="evo-diff-stats">
          {diff.removedChars > 0 && <span className="evo-stat-del">−{diff.removedChars}</span>}
          {diff.addedChars > 0 && <span className="evo-stat-add">+{diff.addedChars}</span>}
        </span>
      </div>
      <div className="evo-diff-box" data-testid="evolution-diff-box">
        {isDelete && <div><span className="evo-diff-flag">{failed ? L("拟议删除（未生效）", "Proposed delete (not applied)") : L("永久删除", "Permanent delete")}</span></div>}
        {!isDelete && diff.isCleared && <div><span className="evo-diff-flag">{failed ? L("拟议清空（未生效）", "Proposed clear (not applied)") : L("已清空正文", "Content cleared")}</span></div>}
        {!isDelete && diff.isInitial && <div><span className="evo-diff-flag is-initial">{failed ? L("拟议新增（未生效）", "Proposed addition (not applied)") : L("新增内容", "Added content")}</span></div>}
        {diff.segments.length === 0 ? <span className="evo-ev-missing">{L("（无文本内容）", "(empty)")}</span>
          : diff.segments.map((seg, i) => seg.kind === "del" ? <del key={i} className="evo-diff-del">{seg.text}</del>
            : seg.kind === "add" ? <ins key={i} className="evo-diff-add">{seg.text}</ins> : <span key={i}>{seg.text}</span>)}
      </div>
    </div>
  );
}

function EvolutionEvidenceList({ details, agents, onJump }: { details: EvolutionEvidenceDetail[]; agents: Agent[]; onJump?: (tid: string, mid?: string) => void }) {
  const { L } = useI18n();
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  if (details.length === 0) return null;
  return (
    <div className="evo-section">
      <div className="evo-section-head"><span>{L("依据来源", "Evidence")} ({details.length})</span></div>
      <div className="evo-ev-list">
        {details.map((ev) => {
          const agent = ev.agentId ? agentMap.get(ev.agentId) : undefined;
          return (
            <div key={ev.messageId} className="evo-ev-item">
              <div className="evo-ev-top">
                {agent ? <AgentAvatar agent={agent} size={AVATAR_SIZE.inline} />
                  : <span className="evo-ev-avatar-fallback" aria-hidden="true">{ev.senderType === "user" ? <User size={11} /> : <MessageSquare size={11} />}</span>}
                <span className="evo-ev-sender">{ev.missing ? L("未知消息", "Unavailable message") : ev.senderName || (ev.senderType === "user" ? L("你", "You") : L("系统", "System"))}</span>
                {ev.topicTitle && <span className="evo-ev-topic">{ev.topicTitle}</span>}
                {ev.createdAt && <span className="evo-ev-time">{formatEvidenceTime(ev.createdAt)}</span>}
              </div>
              {ev.missing ? <div className="evo-ev-missing">{L("原消息不可见或已删除", "Original message is unavailable or deleted")}</div> : (
                <>
                  {ev.snippet && <div className="evo-ev-snippet">{ev.snippet}</div>}
                  {ev.topicId && onJump && (
                    <div className="evo-ev-actions">
                      <button type="button" className="evo-link-btn" onClick={() => onJump(ev.topicId!, ev.messageId)}>{L("跳转原消息", "Jump to message")} <ArrowUpRight size={12} /></button>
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

function EvolutionMoveNotice({ detail, approval }: { detail: EvolutionDetailResponse; approval: Approval }) {
  const { L } = useI18n();
  const moveId = detail.execResult?.moveId;
  if (!detail.hasMove && !detail.payload.move && !moveId) return null;
  const isPartialFailure = approval.execStatus === "failed" && Boolean(moveId);
  const retained = Boolean(detail.moveRetained || detail.execResult?.moveRetained);
  const isProposalOnly = (approval.status !== "approved" || approval.execStatus === "failed") && !moveId;
  const scopeLabel = detail.payload.move?.scope === "global" ? L("全局长期记忆", "Global long-term memory") : L("成员长期记忆", "Member long-term memory");
  return (
    <div className={`evo-banner${isPartialFailure ? " is-warn" : " is-info"}`}>
      <div className="evo-banner-title">
        <History size={13} />
        {isPartialFailure ? L("长期记忆已写入但正文未更新，原正文未改", "Long-term memory saved, but content was not updated")
          : isProposalOnly ? L("拟议转存长期记忆（未执行）", "Proposed long-term memory archive (not applied)")
            : retained ? L("已保留转存的长期记忆副本", "Archived long-term memory copy retained") : L("包含长期记忆转存", "Includes long-term memory archive")}
      </div>
      <div>{scopeLabel}{moveId && <> · <span className="evo-mono">{moveId}</span></>}</div>
      {!isPartialFailure && detail.payload.move?.text && <div className="evo-quote-box">{detail.payload.move.text}</div>}
      {isPartialFailure && approval.execSummary && <div>{approval.execSummary}</div>}
      {!isProposalOnly && <div>{L("撤回正文会保留已转存的长期记忆副本。", "Undoing the content change keeps the archived long-term memory copy.")}</div>}
    </div>
  );
}

export function EvolutionDetailModal({
  approval: initialApproval, agents, hostId, hostName, onClose, onUpdated, onJumpToMessage, onManageTarget,
}: EvolutionDetailModalProps) {
  const { L } = useI18n();
  const modalRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  useDialogFocusTrap(modalRef);

  const isRemoteReadOnly = Boolean(hostId) || relayClient.isRemoteMode();
  const [detail, setDetail] = useState<EvolutionDetailResponse | null>(null);
  const [loading, setLoading] = useState(!isRemoteReadOnly);
  const [loadError, setLoadError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const [undoing, setUndoing] = useState(false);
  const [undoError, setUndoError] = useState("");
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const approval = detail?.approval ?? initialApproval;
  const parsedExec = useMemo(() => detail?.execResult ?? parseEvolutionExecResult(approval.execResultJson), [detail?.execResult, approval.execResultJson]);
  const statusDisplay = getStatusDisplay(approval, L);
  const isFailed = approval.execStatus === "failed";
  const notApplied = approval.status !== "approved" || isFailed;

  const loadDetail = useCallback(async (isRefresh = false) => {
    if (isRemoteReadOnly) return;
    setLoading(true);
    if (isRefresh) setRefreshError("");
    else setLoadError("");
    try {
      const resp = await api.getApprovalEvolution(initialApproval.id);
      if (!mountedRef.current) return;
      setDetail(resp);
      setRefreshError("");
      setLoadError("");
    } catch (e) {
      if (!mountedRef.current) return;
      const msg = e instanceof Error ? e.message : String(e);
      if (isRefresh) setRefreshError(msg);
      else setLoadError(msg);
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [initialApproval.id, isRemoteReadOnly]);

  useEffect(() => { if (!isRemoteReadOnly) void loadDetail(false); }, [isRemoteReadOnly, loadDetail]);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const handleUndo = async () => {
    if (isRemoteReadOnly || !detail?.undoable || undoing) return;
    setUndoing(true); setUndoError(""); setConflict(null); setRefreshError("");
    try {
      const res = await api.undoApproval(approval.id);
      if (!mountedRef.current) return;
      const nextExec = parseEvolutionExecResult(res.approval.execResultJson);
      setDetail((prev) => prev ? { ...prev, approval: res.approval, execResult: nextExec ?? prev.execResult, undoable: false, undoBlockedReason: "already_undone", moveRetained: res.moveRetained } : prev);
      onUpdated?.(res.approval);
      await loadDetail(true);
    } catch (e) {
      if (!mountedRef.current) return;
      if (e instanceof ApiError) {
        const res = classifyEvolutionUndoError(e.status, e.code, e.message, e.data, L);
        if (res.blockedReason) {
          setDetail((prev) => prev ? { ...prev, undoable: false, undoBlockedReason: res.blockedReason } : prev);
        }
        if (res.conflict) setConflict(res.conflict);
        setUndoError(res.message);
        if (res.blockedReason) await loadDetail(true);
      } else {
        setUndoError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (mountedRef.current) setUndoing(false);
    }
  };

  const title = isRemoteReadOnly
    ? approval.title || formatEvolutionTargetFallback(parsedExec?.targetType, L)
    : detail?.targetLabel || formatEvolutionTargetFallback(detail?.payload.targetType ?? parsedExec?.targetType, L);
  const versionLabel = formatEvolutionVersionLabel({
    baseVersion: detail?.payload.baseVersion,
    afterVersion: parsedExec?.afterVersion,
    undoVersion: parsedExec?.undoVersion,
    failed: notApplied,
    remote: isRemoteReadOnly,
  }, L);
  const canManage = Boolean(onManageTarget && detail?.payload.targetType && detail.payload.targetId && !detail.targetMissing);
  const showNotLatestJump = detail?.undoBlockedReason === "auto_rollback_not_latest" && canManage;

  const modal = (
    <div className="evo-scrim" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={modalRef} className="evo-modal" tabIndex={-1}>
        <div className="evo-head">
          <div className="evo-head-main">
            <div className="evo-title-row">
              <h2 className="evo-title">{title}</h2>
              <span className={`inbox-kind-chip ${statusDisplay.className}`}>
                {statusDisplay.kind === "auto" && <Check size={10} />}{statusDisplay.kind === "failed" && <X size={10} />}{statusDisplay.kind === "undone" && <RotateCcw size={10} />}{statusDisplay.text}
              </span>
            </div>
            <div className="evo-meta-row">
              {hostName && <span>{hostName}</span>}
              {versionLabel && <span className="evo-version-badge">{versionLabel}</span>}
              {approval.topicTitle && <span>{approval.topicTitle}</span>}
              {detail?.targetMissing && <span>{L("目标已删除", "Target deleted")}</span>}
            </div>
          </div>
          <button type="button" className="icon-btn is-sm" aria-label={L("关闭", "Close")} onClick={onClose}><X size={14} /></button>
        </div>
        <div className="evo-body">
          {isRemoteReadOnly ? (
            <div className="evo-banner is-warn">
              <div className="evo-banner-title"><ShieldAlert size={13} />{L("仅限本机桌面端操作", "Local desktop only")}</div>
              <div>{L("为保护隐私与本机记忆，自动更新详情与撤回操作仅支持在本机桌面端查看和执行。", "For privacy, auto-update details and rollback are only available on the local desktop app.")}</div>
            </div>
          ) : loading && !detail ? <div className="evo-loading">{L("正在加载详情…", "Loading details…")}</div>
            : loadError && !detail ? (
              <div className="evo-banner is-danger">
                <div className="evo-banner-title"><AlertCircle size={13} />{L("加载失败", "Failed to load")}</div>
                <div>{loadError}</div>
                <div><button type="button" className="btn btn-sm" onClick={() => void loadDetail(false)}>{L("重试", "Retry")}</button></div>
              </div>
            ) : detail ? (
              <>
                {isFailed && (
                  <div className="evo-banner is-danger">
                    <div className="evo-banner-title"><AlertCircle size={13} />{L("执行失败", "Execution failed")}</div>
                    <div>{approval.execError || approval.execSummary || L("未能完成写入", "Write failed")}</div>
                  </div>
                )}
                <EvolutionMoveNotice detail={detail} approval={approval} />
                <EvolutionDiffView beforeText={detail.payload.baseText ?? ""} afterText={detail.payload.afterText ?? ""} isDelete={detail.payload.delete} failed={notApplied} />
                <EvolutionEvidenceList details={detail.evidenceDetails ?? []} agents={agents} onJump={onJumpToMessage ? (tid, mid) => { onJumpToMessage(tid, mid); onClose(); } : undefined} />
              </>
            ) : null}
          {conflict && (
            <div className="evo-banner is-warn">
              <div className="evo-banner-title"><AlertCircle size={13} />{L(`目标内容已变化${conflict.currentVersion != null ? `（当前 v${conflict.currentVersion}）` : ""}`, `Content changed${conflict.currentVersion != null ? ` (current v${conflict.currentVersion})` : ""}`)}</div>
              {conflict.currentContent != null && <div className="evo-quote-box">{conflict.currentContent || L("（已为空）", "(empty)")}</div>}
            </div>
          )}
          {undoError && !conflict && <div className="evo-banner is-danger">{undoError}</div>}
          {refreshError && (
            <div className="evo-banner is-warn">
              <div>{L(`状态已更新，但详情刷新失败：${refreshError}`, `State updated, but failed to refresh details: ${refreshError}`)}</div>
              <div><button type="button" className="btn btn-sm" onClick={() => void loadDetail(true)}>{L("重试刷新", "Retry refresh")}</button></div>
            </div>
          )}
        </div>
        <div className="evo-foot">
          <div className="evo-foot-hint">
            {isRemoteReadOnly ? L("只读模式", "Read-only")
              : detail && !detail.undoable && detail.undoBlockedReason ? formatEvolutionUndoBlockedReason(detail.undoBlockedReason, L)
                : detail?.undoable ? L("撤回后将恢复到改前版本", "Restores the previous version") : ""}
          </div>
          <div className="evo-foot-actions">
            {showNotLatestJump && (
              <button type="button" className="btn" onClick={() => { onManageTarget!(detail!.payload.targetType, detail!.payload.targetId); onClose(); }}>
                {detail!.payload.targetType === "profile" ? L("管理成员画像", "Open profile") : L("管理活记忆", "Open memory")}
              </button>
            )}
            {approval.topicId && onJumpToMessage && (
              <button type="button" className="btn" onClick={() => { onJumpToMessage(approval.topicId, approval.cardMessageId || approval.sourceMessageId || undefined); onClose(); }}>{L("查看原话题", "Open topic")}</button>
            )}
            {!isRemoteReadOnly && detail?.undoable && (
              <button type="button" className="btn primary" disabled={undoing} onClick={() => void handleUndo()}>
                <RotateCcw size={13} />{undoing ? L("撤回中…", "Undoing…") : L("一键撤回", "Undo")}
              </button>
            )}
            <button type="button" className="btn" onClick={onClose}>{L("关闭", "Close")}</button>
          </div>
        </div>
      </div>
    </div>
  );
  return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
}

export function EvolutionApprovalFooter({
  approval,
  isPending,
  isRemoteHost,
  submitting,
  submittingAction,
  settledSummary,
  onRunResolve,
}: {
  approval: Approval;
  isPending: boolean;
  isRemoteHost: boolean;
  submitting: boolean;
  submittingAction: "approve" | "reject" | "choose" | "skip" | null;
  settledSummary: ReactNode;
  onRunResolve: (body: { decision: "approve" | "reject" }) => Promise<unknown>;
}) {
  const { L } = useI18n();
  const openEvolutionDetail = useContext(EvolutionDetailOpenerContext);
  const isRemote = isRemoteHost || relayClient.isRemoteMode();
  if (isRemote && isPending) {
    return (
      <div className="inline-apr-foot">
        <span className="inline-apr-gate-hint">
          {L("进化提案仅限电脑本机查看与处理", "Evolution proposals can only be reviewed on the local desktop")}
        </span>
      </div>
    );
  }
  if (!isPending) {
    return (
      <>
        {settledSummary}
        <div className="inline-apr-foot">
          <span className="inline-apr-gate-hint">
            {isRemote ? L("仅限电脑本机查看与操作", "Local desktop only") : ""}
          </span>
          {!isRemote && openEvolutionDetail && (
            <div className="inline-apr-btns">
              <button type="button" className="btn" onClick={() => openEvolutionDetail(approval)}>
                {L("查看改动详情", "View details")}
              </button>
            </div>
          )}
        </div>
      </>
    );
  }
  return (
    <div className="inline-apr-foot">
      <span className="inline-apr-gate-hint">
        {L("目标受保护（锁定 / 固定 / 删除），需本人授权确认", "Protected target (locked / pinned / delete) — requires your approval")}
      </span>
      <div className="inline-apr-btns">
        {openEvolutionDetail && (
          <button type="button" className="btn" onClick={() => openEvolutionDetail(approval)}>
            {L("查看改动详情", "View details")}
          </button>
        )}
        <button type="button" className="btn" disabled={submitting} onClick={() => void onRunResolve({ decision: "reject" })}>
          {submitting && submittingAction === "reject" ? L("拒绝中…", "Rejecting…") : L("拒绝", "Reject")}
        </button>
        <button type="button" className="btn primary" disabled={submitting} onClick={() => void onRunResolve({ decision: "approve" })}>
          {submitting && submittingAction === "approve" ? L("批准中…", "Approving…") : L("批准", "Approve")}
        </button>
      </div>
    </div>
  );
}
