import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, ArrowUpRight, Check, MessageSquare, RotateCcw, ShieldAlert, User, X } from "lucide-react";
import { ApiError, api, type Agent, type Approval, type ApprovalResolveDecision, type EvolutionDetailResponse, type EvolutionEvidenceDetail } from "../lib/api";
import { classifyApprovalState, isReopenableApproval, parseEvolutionExecResult } from "../lib/approvalCard";
import {
  classifyEvolutionLoadError,
  classifyEvolutionUndoError,
  diffEvolutionText,
  formatEvolutionTargetFallback,
  formatEvolutionUndoBlockedReason,
  formatEvolutionVersionLabel,
  resolveEvolutionCurrentContentState,
} from "../lib/evolutionDiff";
import { useI18n } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";
import { useDialogFocusTrap } from "../lib/useDialogFocusTrap";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";
import "./EvolutionDetailModal.css";

type LFn = (zh: string, en: string) => string;
interface ConflictInfo { currentVersion?: number; currentContent?: string; }
export interface EvolutionDetailOpenOptions { hostId?: string; hostName?: string; }

export const EvolutionDetailOpenerContext = createContext<((approval: Approval, opts?: EvolutionDetailOpenOptions) => void) | null>(null);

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
  if (st === "approved") return { text: L("已执行", "Applied"), className: "is-approved", kind: "other" as const };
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

export function profileFieldLabel(field: string, L: LFn) {
  const labels: Record<string, string> = {
    summary: L("分工摘要", "Role"), strengths: L("擅长", "Strengths"), cautions: L("注意", "Cautions"),
    personality: L("性格", "Personality"), moments: L("相处片段", "Shared moments"),
  };
  return labels[field] ?? field;
}

function EvolutionDiffView({
  beforeText, afterText, isDelete, heading, failed,
}: { beforeText: string; afterText: string; isDelete?: boolean; heading?: string; failed?: boolean }) {
  const { L } = useI18n();
  const diff = useMemo(() => diffEvolutionText(beforeText, isDelete ? "" : afterText), [beforeText, afterText, isDelete]);
  const title = heading ?? (failed ? L("拟议改动（未生效）", "Proposed changes (not applied)") : L("变更对比", "Changes"));
  return (
    <div className="evo-section">
      <div className="evo-section-head">
        <span>{title}</span>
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

function EvolutionCurrentTextBox({
  label, content, open,
}: { label: string; content: string; open: boolean }) {
  const { L } = useI18n();
  return (
    <details className="evo-current-details" open={open}>
      <summary>{label}</summary>
      <div className="evo-current-body">{content || L("（已为空）", "(empty)")}</div>
    </details>
  );
}

function EvolutionEvidenceList({ details, agents, onJump }: { details: EvolutionEvidenceDetail[]; agents: Agent[]; onJump?: (tid: string, mid?: string) => void }) {
  const { L } = useI18n();
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  if (details.length === 0) return null;
  return (
    <div className="evo-section">
      <div className="evo-section-head"><span>{L("更新依据", "Evidence")} · {details.length}</span></div>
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

function LegacyHost403Banner({ rawMessage, retryCount }: { rawMessage: string; retryCount: number }) {
  const { L } = useI18n();
  return (
    <div className="evo-banner is-danger" role="alert">
      <div className="evo-banner-title"><ShieldAlert size={13} />{L("主机暂不支持远程查看（403）", "Host does not support remote review (403)")}</div>
      <div>{L("主机版本可能较旧，升级后可重试。", "The host may be running an older version. Upgrade and retry.")}</div>
      <details className="evo-raw-details" open>
        <summary>{L("主机返回", "Host response")}</summary>
        <div className="evo-raw-pre">{rawMessage}</div>
      </details>
      {retryCount > 0 && <div role="status">{L("仍无法查看，主机返回 403。", "Still unavailable — host returned 403.")}</div>}
    </div>
  );
}

function EvolutionFooter({
  approval, detail, isRemoteContext, isPending, isDelete, isUndone, legacyBlock403, hasActionError, canManage,
  retryCount, busy, reopenable, onRetry, onResolve, onUndo, onReopen, onManage, onJumpTopic, onClose, L,
}: {
  approval: Approval;
  detail: EvolutionDetailResponse | null;
  isRemoteContext: boolean;
  isPending: boolean;
  isDelete: boolean;
  isUndone: boolean;
  legacyBlock403: boolean;
  hasActionError: boolean;
  canManage: boolean;
  retryCount: number;
  busy: "undo" | "approve" | "reject" | "reopen" | null;
  /** Approved+failed card: show the explicit reopen entry instead of a terminal "failed" state. */
  reopenable: boolean;
  onRetry: () => void;
  onResolve: (decision: "approve" | "reject") => void;
  onUndo: () => void;
  onReopen: () => void;
  onManage?: () => void;
  onJumpTopic?: () => void;
  onClose: () => void;
  L: LFn;
}) {
  const showUndo = !legacyBlock403 && Boolean(detail?.undoable);
  const canApprove = !legacyBlock403 && Boolean(detail) && isPending && !(isDelete && isRemoteContext);
  const hint = legacyBlock403 || hasActionError || isUndone ? ""
    : detail && !detail.undoable && detail.undoBlockedReason && !isPending ? formatEvolutionUndoBlockedReason(detail.undoBlockedReason, L, { canManage })
      : showUndo ? L("撤回后将恢复到改前版本", "Restores the previous version") : "";
  return (
    <div className="evo-foot">
      {hint && <div className="evo-foot-hint">{hint}</div>}
      <div className="evo-foot-actions">
        {legacyBlock403 ? (
          <>
            <button type="button" className="btn" disabled>{approval.status === "pending" ? L("批准并执行", "Approve & apply") : L("撤回这次更新", "Undo update")}</button>
            <button type="button" className="btn" onClick={onRetry}>{retryCount > 0 ? L("再次重试", "Retry again") : L("重试", "Retry")}</button>
          </>
        ) : isPending && detail ? (
          <>
            <button type="button" className="btn" disabled={busy !== null} onClick={() => onResolve("reject")}>
              {busy === "reject" ? L("拒绝中…", "Rejecting…") : L("拒绝", "Reject")}
            </button>
            {canApprove && (
              <button type="button" className="btn primary" disabled={busy !== null} onClick={() => onResolve("approve")}>
                {busy === "approve" ? L("执行中…", "Applying…") : detail.profileConflict
                  ? L("用建议替换当前内容并批准", "Replace current content and approve")
                  : L("批准并执行", "Approve & apply")}
              </button>
            )}
          </>
        ) : (
          <>
            {onManage && <button type="button" className="btn" onClick={onManage}>{detail?.payload.targetType === "profile" ? L("管理成员画像", "Open profile") : L("管理活记忆", "Open memory")}</button>}
            {onJumpTopic && !isRemoteContext && <button type="button" className="btn" onClick={onJumpTopic}>{L("查看原话题", "Open topic")}</button>}
            {reopenable && (
              <button type="button" className="btn primary" disabled={busy !== null} onClick={onReopen}>
                <RotateCcw size={13} />{busy === "reopen" ? L("正在重新打开…", "Reopening…") : L("查看最新差异并重新确认", "Review latest and re-confirm")}
              </button>
            )}
            {showUndo && (
              <button type="button" className={`btn${reopenable ? "" : " primary"}`} disabled={busy !== null} onClick={onUndo}>
                <RotateCcw size={13} />{busy === "undo" ? L("撤回中…", "Undoing…") : L("撤回这次更新", "Undo update")}
              </button>
            )}
            <button type="button" className="btn" onClick={onClose}>{L("关闭", "Close")}</button>
          </>
        )}
      </div>
    </div>
  );
}

function applySettledDetail(
  prev: EvolutionDetailResponse | null,
  approval: Approval,
  extra?: Partial<EvolutionDetailResponse>,
): EvolutionDetailResponse | null {
  if (!prev) return prev;
  const nextExec = parseEvolutionExecResult(approval.execResultJson);
  return {
    ...prev,
    ...extra,
    approval,
    execResult: nextExec ?? prev.execResult,
    currentText: undefined,
    currentVersion: undefined,
  };
}

function useEvolutionDetailController({
  initialApproval, hostId, isRemoteContext, onUpdated, L,
}: {
  initialApproval: Approval;
  hostId?: string;
  isRemoteContext: boolean;
  onUpdated?: (approval: Approval) => void;
  L: LFn;
}) {
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const [detail, setDetail] = useState<EvolutionDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState("");
  const [legacy403, setLegacy403] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const [busy, setBusy] = useState<"undo" | "approve" | "reject" | "reopen" | null>(null);
  const [actionError, setActionError] = useState("");
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);
  // Set when a resolve attempt hit an approved+failed card: the card must be reopened before
  // re-confirmation. Reset whenever the card becomes pending again.
  const [reopenable, setReopenable] = useState(false);
  // Set when the server refused to reopen this card (not reopenable after all); hides the entry.
  const [reopenBlocked, setReopenBlocked] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const approval = detail?.approval ?? initialApproval;
  const isDelete = Boolean(detail?.payload.delete);

  const loadDetail = useCallback(async (mode: "init" | "refresh" | "retry" = "init") => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setFetchError("");
    try {
      const resp = await api.getApprovalEvolution(initialApproval.id, hostId);
      if (!mountedRef.current || reqSeqRef.current !== seq) return;
      setDetail(resp);
      // Profile cards render per-field "at draft time / current" boxes from detail.profileConflict,
      // so the single-content conflict box is redundant there — but only drop it on a fresh open;
      // a refresh after a 409/reopen must keep the conflict banner (and its warn styling).
      if (mode === "init" && resp.payload.targetType === "profile") setConflict(null);
      setLegacy403(null);
      setFetchError("");
    } catch (e) {
      if (!mountedRef.current || reqSeqRef.current !== seq) return;
      const status = e instanceof ApiError ? e.status : undefined;
      const msg = e instanceof Error ? e.message : String(e);
      const block = classifyEvolutionLoadError(status, msg, isRemoteContext);
      if (block.isLegacyHost403) {
        setLegacy403(block.rawMessage);
        setFetchError("");
        if (mode === "retry") setRetryCount((c) => c + 1);
      } else {
        setLegacy403(null);
        setFetchError(msg);
      }
    } finally {
      if (mountedRef.current && reqSeqRef.current === seq) setLoading(false);
    }
  }, [initialApproval.id, hostId, isRemoteContext]);

  useEffect(() => {
    setDetail(null);
    setLegacy403(null);
    setRetryCount(0);
    setConflict(null);
    setActionError("");
    void loadDetail("init");
  }, [loadDetail]);

  const handleResolve = async (decision: "approve" | "reject") => {
    if (!detail || busy || legacy403) return;
    if (decision === "approve" && isDelete && isRemoteContext) return;
    setBusy(decision); setActionError(""); setConflict(null); setFetchError("");
    try {
      const updated = await api.resolveApproval(approval.id, {
        decision,
        expectedVersion: decision === "approve" ? (detail.profileConflict ? detail.currentVersion : detail.payload.baseVersion) : undefined,
        decidedBy: isRemoteContext ? L("手机端", "Mobile") : undefined,
      }, hostId);
      if (!mountedRef.current) return;
      setDetail((prev) => decision === "approve" ? applySettledDetail(prev, updated) : prev ? { ...prev, approval: updated } : prev);
      onUpdated?.(updated);
      await loadDetail("refresh");
    } catch (e) {
      if (!mountedRef.current) return;
      if (e instanceof ApiError && e.status === 409) {
        setConflict({
          currentVersion: typeof e.data?.currentVersion === "number" ? e.data.currentVersion : undefined,
          currentContent: typeof e.data?.currentContent === "string" ? e.data.currentContent : undefined,
        });
        setActionError(e.message);
        // Approved+failed card: offer the explicit reopen entry instead of a dead end.
        setReopenable(e.data?.reopenable === true);
        // Refresh for every target type so the latest content (and conflict marker) is shown.
        await loadDetail("refresh");
      } else {
        setActionError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  // Reopen an approved-but-failed card: it goes back to pending (the server re-checks the
  // target and returns the current conflict, if any). Re-approval then goes through the normal
  // "review latest diff → confirm with expectedVersion" path, so version protection is kept.
  const handleReopen = async () => {
    if (busy || legacy403) return;
    setBusy("reopen"); setActionError(""); setFetchError("");
    try {
      const res = await api.reopenApproval(approval.id, hostId);
      if (!mountedRef.current) return;
      setReopenable(false);
      setConflict(res.conflict ? {
        currentVersion: res.conflict.currentVersion,
        currentContent: res.conflict.currentContent,
      } : null);
      onUpdated?.(res.approval);
      setDetail((prev) => prev ? { ...prev, approval: res.approval } : prev);
      if (res.conflict) setActionError(res.conflict.message ?? "");
      await loadDetail("refresh");
    } catch (e) {
      if (!mountedRef.current) return;
      setActionError(e instanceof Error ? e.message : String(e));
      // The server refused to reopen (target gone, draft already applied, not a version
      // conflict): stop offering the entry so the user is not sent into a guaranteed 409 again.
      if (e instanceof ApiError && e.status === 409) setReopenBlocked(true);
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleUndo = async (canManage: boolean) => {
    if (legacy403 || !detail?.undoable || busy) return;
    setBusy("undo"); setActionError(""); setConflict(null); setFetchError("");
    try {
      const res = await api.undoApproval(approval.id, hostId);
      if (!mountedRef.current) return;
      setDetail((prev) => applySettledDetail(prev, res.approval, { undoable: false, undoBlockedReason: "already_undone" }));
      onUpdated?.(res.approval);
      await loadDetail("refresh");
    } catch (e) {
      if (!mountedRef.current) return;
      if (e instanceof ApiError) {
        const res = classifyEvolutionUndoError(e.status, e.code, e.message, e.data, L, { canManage });
        if (res.blockedReason) setDetail((prev) => prev ? { ...prev, undoable: false, undoBlockedReason: res.blockedReason } : prev);
        if (res.conflict) setConflict(res.conflict);
        setActionError(res.message);
        if (res.blockedReason) await loadDetail("refresh");
      } else {
        setActionError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  return {
    detail, approval, isDelete, loading, fetchError, legacy403, retryCount,
    busy, actionError, conflict, reopenable, reopenBlocked, loadDetail, handleResolve, handleUndo, handleReopen,
  };
}

export function EvolutionDetailModal({
  approval: initialApproval, agents, hostId, hostName, onClose, onUpdated, onJumpToMessage, onManageTarget,
}: EvolutionDetailModalProps) {
  const { L } = useI18n();
  const modalRef = useRef<HTMLDivElement>(null);
  useDialogFocusTrap(modalRef);

  const isRemoteContext = Boolean(hostId) || relayClient.isRestrictedRemoteMode();
  const ctrl = useEvolutionDetailController({ initialApproval, hostId, isRemoteContext, onUpdated, L });
  const { detail, approval, isDelete, loading, fetchError, legacy403, retryCount, busy, actionError, conflict, reopenable, reopenBlocked } = ctrl;

  const approvalState = classifyApprovalState(approval);
  const isPending = approvalState === "pending";
  const isUndone = approvalState === "undone";
  const isFailed = approval.execStatus === "failed";
  // Approved+failed evolution card that the server marks reopenable: it is not terminal — the
  // user can reopen it, review the latest target diff and re-confirm. `reopenable` (set on a
  // reopenable 409 from resolve) keeps the entry sticky across detail refreshes; `reopenBlocked`
  // hides it once the server has refused to reopen this card.
  const showReopen = !reopenBlocked && (reopenable || isReopenableApproval(approval));
  const parsedExec = useMemo(() => detail?.execResult ?? parseEvolutionExecResult(approval.execResultJson), [detail?.execResult, approval.execResultJson]);
  const statusDisplay = showReopen
    ? { text: L("待重新确认", "Needs re-confirm"), className: "is-action", kind: "failed" as const }
    : getStatusDisplay(approval, L);
  const notApplied = approval.status !== "approved" || isFailed;
  const showNotApplied = notApplied && !isPending && !isUndone;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const title = detail?.targetLabel || approval.title || formatEvolutionTargetFallback(detail?.payload.targetType ?? parsedExec?.targetType, L);
  const versionLabel = legacy403 ? "" : formatEvolutionVersionLabel({
    baseVersion: detail?.payload.baseVersion,
    afterVersion: parsedExec?.afterVersion,
    undoVersion: parsedExec?.undoVersion,
    failed: showNotApplied,
    remote: isRemoteContext,
  }, L);
  const canManage = !isRemoteContext && Boolean(onManageTarget && detail?.payload.targetType && detail.payload.targetId && !detail.targetMissing);
  const showNotLatestJump = detail?.undoBlockedReason === "auto_rollback_not_latest" && canManage;
  const currentVersion = conflict?.currentVersion ?? detail?.currentVersion;
  const currentContent = conflict?.currentContent ?? detail?.currentText;
  const currentState = resolveEvolutionCurrentContentState({
    isUndone, targetMissing: detail?.targetMissing, currentVersion, currentContent,
    undoVersion: parsedExec?.undoVersion, hasConflict: Boolean(conflict),
  }, L);
  const pinCurrentTop = (isPending && detail?.profileConflict) || currentState.isRestored || Boolean(conflict) || Boolean(actionError && !isPending);
  const diffHeading = isDelete
    ? (isPending ? L("将删除的内容", "Content to delete") : L("提议删除的内容", "Proposed deletion"))
    : isPending || approvalState === "rejected" ? L("拟修改内容", "Proposed changes")
      : isUndone || Boolean(conflict) ? L("原更新内容", "Original update")
        : isFailed ? L("拟议改动（未生效）", "Proposed changes (not applied)") : L("内容变化", "Changes");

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
              {!isRemoteContext && approval.topicTitle && <span>{approval.topicTitle}</span>}
              {detail?.targetMissing && <span>{L("目标已删除", "Target deleted")}</span>}
            </div>
          </div>
          <button type="button" className="icon-btn is-sm" aria-label={L("关闭", "Close")} onClick={onClose}><X size={14} /></button>
        </div>
        <div className="evo-body">
          {legacy403 !== null ? <LegacyHost403Banner rawMessage={legacy403} retryCount={retryCount} />
            : loading && !detail ? <div className="evo-loading">{L("正在加载详情…", "Loading details…")}</div>
              : fetchError && !detail ? (
                <div className="evo-banner is-danger" role="alert">
                  <div className="evo-banner-title"><AlertCircle size={13} />{L("加载失败", "Failed to load")}</div>
                  <div>{fetchError}</div>
                  <div><button type="button" className="btn btn-sm" onClick={() => void ctrl.loadDetail("retry")}>{L("重试", "Retry")}</button></div>
                </div>
              ) : detail ? (
                <>
                  {isUndone && !actionError && <div className="evo-banner is-info" role="status">{L("已撤回，改前内容已恢复。", "Undone. Previous content restored.")}</div>}
                  {actionError && (
                    <div className={`evo-banner${conflict ? " is-warn" : " is-danger"}`} role="alert">
                      <div className="evo-banner-title"><AlertCircle size={13} />{actionError}{conflict ? L("（409）", " (409)") : ""}</div>
                      {detail.undoBlockedReason === "auto_rollback_manual_override" && <div>{L("手动修改的内容已保留。", "Your manual edits have been kept.")}</div>}
                    </div>
                  )}
                  {isFailed && !showReopen && (
                    <div className="evo-banner is-danger">
                      <div className="evo-banner-title"><AlertCircle size={13} />{L("执行失败", "Execution failed")}</div>
                      <div>{approval.execError || approval.execSummary || L("未能完成写入", "Write failed")}</div>
                    </div>
                  )}
                  {isFailed && showReopen && (
                    <div className="evo-banner is-warn" role="status" data-testid="evo-reopen-banner">
                      <div className="evo-banner-title"><AlertCircle size={13} />{L("上次未能写入，需要重新确认", "Not applied — needs re-confirmation")}</div>
                      <div>{approval.execError || L("起草后目标内容有改动，请核对最新内容后再批准。", "The target changed after drafting. Review the latest content before approving.")}</div>
                      {currentState.show && currentContent !== undefined && (
                        <EvolutionCurrentTextBox label={L(`当前内容 · v${currentVersion ?? ""}`, `Current content · v${currentVersion ?? ""}`)} content={currentContent} open />
                      )}
                    </div>
                  )}
                  {isDelete && isPending && isRemoteContext && (
                    <div className="evo-banner is-warn">
                      <div className="evo-banner-title"><ShieldAlert size={13} />{L("永久删除无法撤回，请回本机电脑确认；手机端可直接拒绝。", "Permanent deletion cannot be undone. Confirm on the local desktop, or reject from mobile.")}</div>
                    </div>
                  )}
                  {!detail.payload.changes && currentState.show && pinCurrentTop && <EvolutionCurrentTextBox label={currentState.label} content={currentContent!} open />}
                  {isPending && detail.profileConflict && (
                    <div className="evo-banner is-warn">{L("起草后画像有改动，请核对当前内容再批准。", "This profile changed. Review current text before approving.")}</div>
                  )}
                  {detail.payload.fields?.map(field => {
                    const current = detail.currentFields?.[field];
                    const base = detail.payload.bases?.[field] ?? "";
                    const changed = isPending && current !== undefined && base !== current;
                    return <div key={field}>
                      <EvolutionDiffView heading={profileFieldLabel(field, L)} beforeText={changed ? current : base}
                        afterText={detail.payload.changes?.[field] ?? ""} failed={showNotApplied} />
                      {changed && <EvolutionCurrentTextBox label={L("起草时", "At draft time")} content={base} open />}
                      {current !== undefined && (changed || !isPending) &&
                        <EvolutionCurrentTextBox label={L("当前内容", "Current content")} content={current} open={changed} />}
                    </div>;
                  }) ?? <EvolutionDiffView beforeText={detail.payload.baseText ?? ""} afterText={detail.payload.afterText ?? ""} isDelete={isDelete} heading={diffHeading} failed={showNotApplied} />}
                  {!detail.payload.changes && currentState.show && !pinCurrentTop && <EvolutionCurrentTextBox label={currentState.label} content={currentContent!} open={false} />}
                  <EvolutionEvidenceList details={detail.evidenceDetails ?? []} agents={agents} onJump={onJumpToMessage ? (tid, mid) => { onJumpToMessage(tid, mid); onClose(); } : undefined} />
                </>
              ) : null}
          {fetchError && detail && (
            <div className="evo-banner is-warn" role="alert">
              <div>{L(`状态已更新，但详情刷新失败：${fetchError}`, `State updated, but failed to refresh details: ${fetchError}`)}</div>
              <div><button type="button" className="btn btn-sm" onClick={() => void ctrl.loadDetail("refresh")}>{L("重试刷新", "Retry refresh")}</button></div>
            </div>
          )}
        </div>
        <EvolutionFooter
          approval={approval}
          detail={detail}
          isRemoteContext={isRemoteContext}
          isPending={isPending}
          isDelete={isDelete}
          isUndone={isUndone}
          legacyBlock403={legacy403 !== null}
          hasActionError={Boolean(actionError)}
          canManage={canManage}
          retryCount={retryCount}
          busy={busy}
          onRetry={() => void ctrl.loadDetail("retry")}
          onResolve={(d) => void ctrl.handleResolve(d)}
          onUndo={() => void ctrl.handleUndo(canManage)}
          reopenable={showReopen}
          onReopen={() => void ctrl.handleReopen()}
          onManage={showNotLatestJump ? () => { onManageTarget!(detail!.payload.targetType, detail!.payload.targetId); onClose(); } : undefined}
          onJumpTopic={approval.topicId && onJumpToMessage ? () => { onJumpToMessage(approval.topicId, approval.cardMessageId || approval.sourceMessageId || undefined); onClose(); } : undefined}
          onClose={onClose}
          L={L}
        />
      </div>
    </div>
  );
  return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
}

export function EvolutionApprovalFooter({
  approval,
  isPending,
  hostId,
  hostName,
  submitting,
  submittingAction,
  settledSummary,
  onRunResolve,
}: {
  approval: Approval;
  isPending: boolean;
  isRemoteHost?: boolean;
  hostId?: string;
  hostName?: string;
  submitting: boolean;
  submittingAction: ApprovalResolveDecision | null;
  settledSummary: ReactNode;
  onRunResolve: (body: { decision: "approve" | "reject" }) => Promise<unknown>;
}) {
  const { L } = useI18n();
  const openEvolutionDetail = useContext(EvolutionDetailOpenerContext);
  const openDetail = () => openEvolutionDetail?.(approval, hostId ? { hostId, hostName } : undefined);
  if (!isPending) {
    return (
      <>
        {settledSummary}
        <div className="inline-apr-foot">
          <span className="inline-apr-gate-hint" />
          {openEvolutionDetail && (
            <div className="inline-apr-btns">
              <button type="button" className="btn" onClick={openDetail}>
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
        {L("目标受保护（锁定 / 固定 / 删除），请先查看详情再批准或拒绝", "Protected target (locked / pinned / delete) — review details before approving or rejecting")}
      </span>
      <div className="inline-apr-btns">
        {openEvolutionDetail && (
          <button type="button" className="btn" onClick={openDetail}>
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
