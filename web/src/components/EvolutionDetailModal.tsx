import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, ArrowUpRight, Check, RotateCcw, ShieldAlert, User, X } from "lucide-react";
import { ChatBubbleIcon } from "../ui/ChatBubbleIcon";
import { ApiError, api, type Agent, type Approval, type EvolutionDetailResponse, type EvolutionEvidenceDetail } from "../lib/api";
import { classifyApprovalState, parseEvolutionExecResult } from "../lib/approvalCard";
import {
  classifyEvolutionLoadError,
  classifyEvolutionUndoError,
  diffEvolutionText,
  evolutionReviewVersion,
  formatEvolutionTargetFallback,
  formatEvolutionUndoBlockedReason,
  formatEvolutionVersionLabel,
  resolveEvolutionCurrentContentState,
} from "../lib/evolutionDiff";
import { useI18n } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";
import { useDialogFocusTrap } from "../lib/useDialogFocusTrap";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";
import { profileFieldLabel } from "./EvolutionApprovalParts";
import "./InboxKindChip.css";
import "./EvolutionDetailModal.css";

type LFn = (zh: string, en: string) => string;
interface ConflictInfo { currentVersion?: number; currentContent?: string; }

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
                  : <span className="evo-ev-avatar-fallback" aria-hidden="true">{ev.senderType === "user" ? <User size={11} /> : <ChatBubbleIcon size={11} />}</span>}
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
  approval, detail, isRemoteContext, isPending, isCreate, isCreated, isDelete, isUndone, legacyBlock403, hasActionError, canManage,
  retryCount, busy, reviewBlocked, onRetry, onResolve, onUndo, onManage, onJumpTopic, onClose, L,
}: {
  approval: Approval;
  detail: EvolutionDetailResponse | null;
  isRemoteContext: boolean;
  isPending: boolean;
  isCreate: boolean;
  isCreated: boolean;
  isDelete: boolean;
  isUndone: boolean;
  legacyBlock403: boolean;
  hasActionError: boolean;
  canManage: boolean;
  retryCount: number;
  reviewBlocked: boolean;
  busy: "undo" | "approve" | "reject" | null;
  onRetry: () => void;
  onResolve: (decision: "approve" | "reject") => void;
  onUndo: () => void;
  onManage?: () => void;
  onJumpTopic?: () => void;
  onClose: () => void;
  L: LFn;
}) {
  const showUndo = !legacyBlock403 && Boolean(detail?.undoable);
  const reviewVersion = detail && evolutionReviewVersion(detail);
  const canApprove = !legacyBlock403 && reviewVersion != null && isPending && !(isDelete && isRemoteContext);
  const hint = legacyBlock403 || hasActionError || isUndone ? ""
    : detail && !detail.undoable && detail.undoBlockedReason && !isPending ? formatEvolutionUndoBlockedReason(detail.undoBlockedReason, L, { canManage })
      : showUndo ? (isCreated ? L("撤回后将删除这条新建的活记忆", "Deletes this newly created working memory") : L("撤回后将恢复到改前版本", "Restores the previous version")) : "";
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
              <button type="button" className="btn primary" disabled={busy !== null || reviewBlocked} onClick={() => onResolve("approve")}>
                {busy === "approve" ? L("执行中…", "Applying…") : isCreate
                  ? L("批准并新建", "Approve & create") : isDelete
                  ? L("确认永久删除当前内容", "Permanently delete current content") : reviewVersion !== detail.payload.baseVersion
                  ? L("用建议替换当前内容并批准", "Replace current content and approve")
                  : L("批准并执行", "Approve & apply")}
              </button>
            )}
          </>
        ) : (
          <>
            {onManage && <button type="button" className="btn" onClick={onManage}>{detail?.payload.targetType === "profile" ? L("管理成员画像", "Open profile") : L("管理活记忆", "Open memory")}</button>}
            {onJumpTopic && !isRemoteContext && <button type="button" className="btn" onClick={onJumpTopic}>{L("查看原话题", "Open topic")}</button>}
            {showUndo && (
              <button type="button" className="btn primary" disabled={busy !== null} onClick={onUndo}>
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
  const [busy, setBusy] = useState<"undo" | "approve" | "reject" | null>(null);
  const [actionError, setActionError] = useState("");
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);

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
      if (mode === "init") setConflict(null);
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
    const expectedVersion = decision === "approve" ? evolutionReviewVersion(detail) : undefined;
    if (decision === "approve" && (expectedVersion == null || loading || fetchError || (isDelete && isRemoteContext))) return;
    setBusy(decision); setActionError(""); setConflict(null); setFetchError("");
    try {
      const updated = await api.resolveApproval(approval.id, {
        decision,
        expectedVersion,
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
        await loadDetail("refresh");
      } else {
        setActionError(e instanceof Error ? e.message : String(e));
      }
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
    busy, actionError, conflict, loadDetail, handleResolve, handleUndo,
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
  const { detail, approval, isDelete, loading, fetchError, legacy403, retryCount, busy, actionError, conflict } = ctrl;

  const approvalState = classifyApprovalState(approval);
  const isPending = approvalState === "pending";
  const isUndone = approvalState === "undone";
  const isFailed = approval.execStatus === "failed";
  const parsedExec = useMemo(() => detail?.execResult ?? parseEvolutionExecResult(approval.execResultJson), [detail?.execResult, approval.execResultJson]);
  const statusDisplay = getStatusDisplay(approval, L);
  const notApplied = approval.status !== "approved" || isFailed;
  const showNotApplied = notApplied && !isPending && !isUndone;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const isCreate = Boolean(detail?.payload.create);
  const isCreated = Boolean(parsedExec?.created);
  const title = detail?.targetLabel || approval.title || formatEvolutionTargetFallback(detail?.payload.targetType ?? parsedExec?.targetType, L);
  const versionLabel = legacy403 ? "" : formatEvolutionVersionLabel({
    baseVersion: detail?.payload.baseVersion,
    afterVersion: parsedExec?.afterVersion,
    undoVersion: parsedExec?.undoVersion,
    failed: showNotApplied,
    remote: isRemoteContext,
  }, L);
  const manageTargetId = isCreate ? parsedExec?.targetId : detail?.payload.targetId;
  const canManage = !isRemoteContext && Boolean(onManageTarget && detail?.payload.targetType && manageTargetId && !detail.targetMissing);
  const showNotLatestJump = detail?.undoBlockedReason === "auto_rollback_not_latest" && canManage;
  const currentVersion = detail?.currentVersion ?? conflict?.currentVersion;
  const currentContent = detail?.currentText ?? conflict?.currentContent;
  const reviewMemory = !isCreate && isPending && detail?.payload.targetType === "memory" && currentVersion !== detail.payload.baseVersion;
  const currentState = resolveEvolutionCurrentContentState({
    isUndone, targetMissing: detail?.targetMissing, currentVersion, currentContent,
    undoVersion: parsedExec?.undoVersion, hasConflict: Boolean(conflict),
  }, L);
  const pinCurrentTop = reviewMemory || (isPending && detail?.profileConflict) || currentState.isRestored || Boolean(conflict) || Boolean(actionError && !isPending);
  const diffHeading = isCreate
    ? (isPending ? L("拟新建初始内容", "Proposed initial content") : L("新建初始内容", "Initial content"))
    : isDelete
      ? (isPending ? L("将删除的内容", "Content to delete") : L("提议删除的内容", "Proposed deletion"))
      : isPending || approvalState === "rejected" ? L("拟修改内容", "Proposed changes")
        : isUndone || Boolean(conflict) ? L("原更新内容", "Original update")
          : isFailed ? L("拟议改动（未生效）", "Proposed changes (not applied)") : L("内容变化", "Changes");
  const createVisLabel = !detail?.payload.visibleAgents?.length || detail.payload.visibleAgents.includes("*")
    ? L("全部猫猫", "All cats")
    : detail.payload.visibleAgents.join("、");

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
                  {isUndone && !actionError && <div className="evo-banner is-info" role="status">{isCreated ? L("已撤回，这条新建的活记忆已删除。", "Undone. Newly created working memory deleted.") : L("已撤回，改前内容已恢复。", "Undone. Previous content restored.")}</div>}
                  {actionError && (
                    <div className={`evo-banner${conflict ? " is-warn" : " is-danger"}`} role="alert">
                      <div className="evo-banner-title"><AlertCircle size={13} />{actionError}{conflict ? L("（409）", " (409)") : ""}</div>
                      {detail.undoBlockedReason === "auto_rollback_manual_override" && <div>{L("手动修改的内容已保留。", "Your manual edits have been kept.")}</div>}
                    </div>
                  )}
                  {isFailed && (
                    <div className="evo-banner is-danger">
                      <div className="evo-banner-title"><AlertCircle size={13} />{L("执行失败", "Execution failed")}</div>
                      <div>{approval.execError || approval.execSummary || L("未能完成写入", "Write failed")}</div>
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
                  {isCreate && (
                    <div className="evo-banner">
                      <div>{L("整理提示：", "Prompt: ")}{detail.payload.prompt}</div>
                      <div>{L(`可见：${createVisLabel} · 上限 ${detail.payload.maxChars ?? 160} 字`, `Visible: ${createVisLabel} · Limit ${detail.payload.maxChars ?? 160} chars`)}</div>
                    </div>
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
                  }) ?? (isCreate && !detail.payload.afterText ? (
                    <div className="evo-section">
                      <div className="evo-section-head"><span>{diffHeading}</span></div>
                      <div className="evo-diff-box">{L("初始内容留空", "Empty initial content")}</div>
                    </div>
                  ) : <EvolutionDiffView beforeText={(reviewMemory ? detail.currentText : detail.payload.baseText) ?? ""} afterText={detail.payload.afterText ?? ""} isDelete={isDelete} heading={diffHeading} failed={showNotApplied} />)}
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
          isCreate={isCreate}
          isCreated={isCreated}
          isDelete={isDelete}
          isUndone={isUndone}
          legacyBlock403={legacy403 !== null}
          hasActionError={Boolean(actionError)}
          canManage={canManage}
          retryCount={retryCount}
          busy={busy}
          reviewBlocked={loading || Boolean(fetchError)}
          onRetry={() => void ctrl.loadDetail("retry")}
          onResolve={(d) => void ctrl.handleResolve(d)}
          onUndo={() => void ctrl.handleUndo(canManage)}
          onManage={showNotLatestJump && manageTargetId ? () => { onManageTarget!(detail!.payload.targetType, manageTargetId); onClose(); } : undefined}
          onJumpTopic={approval.topicId && onJumpToMessage ? () => { onJumpToMessage(approval.topicId, approval.cardMessageId || approval.sourceMessageId || undefined); onClose(); } : undefined}
          onClose={onClose}
          L={L}
        />
      </div>
    </div>
  );
  return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
}
