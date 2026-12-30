import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Folder,
  Info,
  Lock,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import {
  api,
  type Agent,
  type MemoryDreamChange,
  type MemoryDreamDetail,
  type MemoryDreamRollbackResult,
  type MemoryDreamRun,
  type Project,
} from "../../lib/api";
import {
  agentName,
  errorText,
  formatMemoryDateTime,
  memoryDreamActionLabel,
  memoryDreamReasonLabel,
  memoryKindLabel,
  memoryScopeLabel,
} from "../../lib/memoryViewUtils";
import { MemoryStateBox } from "./MemoryItemForm";

export interface MemoryDreamsPanelProps {
  dreams: MemoryDreamRun[];
  dreamsVersion?: number;
  dreamsLoading: boolean;
  dreamsErr: string | null;
  readyAgent: Agent | undefined;
  readyAgents: Agent[];
  agentMap: Map<string, Agent>;
  projectMap: Map<string, Project>;
  onRetryDreams: () => void;
  onOpenSettings: () => void;
  onOpenMemberSettings?: () => void;
  onRollback: (run: MemoryDreamRun) => Promise<MemoryDreamRollbackResult>;
  onNotice: (notice: { kind: "ok" | "err"; text: string }) => void;
}

function dreamReasonClass(reason?: string): string {
  if (reason === "correction") return "is-reason-correction";
  if (reason === "manual") return "is-reason-manual";
  return "is-reason-idle";
}

function MemoryDreamsEmptyState({
  readyAgent,
  readyAgents,
  onOpenSettings,
  onOpenMemberSettings,
}: Pick<MemoryDreamsPanelProps, "readyAgent" | "readyAgents" | "onOpenSettings" | "onOpenMemberSettings">) {
  const { L } = useI18n();
  if (!readyAgent) {
    if (readyAgents.length === 0 && onOpenMemberSettings) {
      return (
        <MemoryStateBox>
          <Sparkles size={20} />
          <strong>{L("还没有可用团队成员", "No team member is ready")}</strong>
          <span>
            {L(
              "先在 设置 → 团队成员 添加并准备好一只猫猫，就能整理长尾记忆。",
              "Add a cat in Settings → Team members and make sure it is ready to organize memories.",
            )}
          </span>
          <button type="button" className="btn btn-sm" onClick={onOpenMemberSettings}>
            <SlidersHorizontal size={13} />
            <span>{L("前往 设置 → 团队成员", "Open Settings → Team members")}</span>
          </button>
        </MemoryStateBox>
      );
    }
    return (
      <MemoryStateBox>
        <Sparkles size={20} />
        <strong>{L("还没有做梦日志", "No dream runs yet")}</strong>
        <span>{L("先选择一只可用的猫猫负责整理记忆", "Choose a ready cat to organize memories")}</span>
        <button type="button" className="btn btn-sm" onClick={onOpenSettings}>
          <SlidersHorizontal size={13} />
          <span>{L("打开设置选择猫猫", "Choose a cat in settings")}</span>
        </button>
      </MemoryStateBox>
    );
  }
  return (
    <MemoryStateBox>
      <Sparkles size={20} />
      <strong>{L("还没有做梦日志", "No dream runs yet")}</strong>
      <span>
        {L(
          "点击「立即整理」手动归并记忆，或在设置中开启按周期自动整理。",
          "Select Organize now to merge memories manually, or enable automatic runs in settings.",
        )}
      </span>
    </MemoryStateBox>
  );
}

function DreamChangeItem({
  change,
  index,
  total,
  rolledBack,
}: {
  change: MemoryDreamChange;
  index: number;
  total: number;
  rolledBack: boolean;
}) {
  const { L } = useI18n();
  const isForgotten = change.unavailable === "forgotten";
  const isMissing = change.unavailable === "missing";
  const isModified = change.unavailable === "modified";
  const isInPlace = (change.action === "update" || change.action === "merge") && !change.after.archived;
  const hasAfterText = isInPlace && !isForgotten && Boolean(change.after.text);
  const hasRelated = !isInPlace && (Boolean(change.related) || change.relatedUnavailable === "forgotten");
  const relatedForgotten = change.relatedUnavailable === "forgotten";
  const hasSecondColumn = hasAfterText || hasRelated;

  const beforeStatus = rolledBack
    ? L("已恢复", "Restored")
    : isMissing
      ? L("已不存在", "Missing")
      : isModified
        ? L("已手动修改", "Modified")
        : L("可恢复", "Restorable");

  const leftRoleLabel = isInPlace
    ? (change.action === "merge" ? L("合并前（原记忆）", "Before merge") : L("更新前（原记忆）", "Before update"))
    : change.action === "merged"
      ? L("已归档（合并来源）", "Archived (merged source)")
      : L("已归档（旧记忆）", "Archived (old memory)");

  const rightRoleLabel = isInPlace
    ? (change.action === "merge" ? L("合并后（精炼记忆）", "After merge") : L("更新后（新内容）", "After update"))
    : change.action === "merged"
      ? L("合并目标", "Merged into")
      : L("当时保留（新记忆）", "Kept (new memory)");

  return (
    <div className="dream-change-row">
      <div className="dream-change-head">
        <span className="dream-change-label">
          {total > 1 ? `#${index + 1} · ` : ""}
          {memoryDreamActionLabel(change.action)}
        </span>
      </div>
      <div className={`dream-compare${hasSecondColumn ? "" : " is-single"}`}>
        {isForgotten ? (
          <div className="dream-box">
            <div className="dream-box-head">
              <span className="dream-box-role">
                <span className="dream-role-dot is-forgotten" />
                {leftRoleLabel}
              </span>
              <span>{L("不可恢复", "Unavailable")}</span>
            </div>
            <div className="dream-box-hidden">
              <Lock size={13} />
              <span>{L("该记忆已遗忘，内容已隐藏", "This memory was forgotten and its content is hidden")}</span>
            </div>
          </div>
        ) : (
          <div className="dream-box">
            <div className="dream-box-head">
              <span className="dream-box-role">
                <span className="dream-role-dot is-archived" />
                {leftRoleLabel}
              </span>
              <span>
                {memoryKindLabel(change.before?.kind ?? "")} · {beforeStatus}
              </span>
            </div>
            <p className="dream-box-text">{change.before?.text ?? ""}</p>
          </div>
        )}

        {hasAfterText && (
          <div className="dream-box">
            <div className="dream-box-head">
              <span className="dream-box-role">
                <span className="dream-role-dot is-kept" />
                {rightRoleLabel}
              </span>
              <span>{memoryKindLabel(change.after.kind ?? change.before?.kind ?? "")}</span>
            </div>
            <p className="dream-box-text">{change.after.text}</p>
          </div>
        )}

        {hasRelated && (
          relatedForgotten ? (
            <div className="dream-box">
              <div className="dream-box-head">
                <span className="dream-box-role">
                  <span className="dream-role-dot is-forgotten" />
                  {rightRoleLabel}
                </span>
              </div>
              <div className="dream-box-hidden">
                <Lock size={13} />
                <span>{L("当时保留的记忆已遗忘，内容已隐藏", "The kept memory was forgotten and its content is hidden")}</span>
              </div>
            </div>
          ) : (
            <div className="dream-box">
              <div className="dream-box-head">
                <span className="dream-box-role">
                  <span className="dream-role-dot is-kept" />
                  {rightRoleLabel}
                </span>
                <span>{memoryKindLabel(change.related?.kind ?? "")}</span>
              </div>
              <p className="dream-box-text">{change.related?.text ?? ""}</p>
            </div>
          )
        )}
      </div>

      {!isInPlace && !hasRelated && !isForgotten && (
        <div className="dream-legacy-hint">
          <Info size={12} />
          <span>{L("早期日志未记录当时保留的对应记忆", "Earlier logs did not record the kept memory")}</span>
        </div>
      )}
    </div>
  );
}

function MemoryDreamRunCard({
  run,
  project,
  agent,
  expanded,
  detail,
  detailLoading,
  detailErr,
  confirmingRollback,
  rollingBack,
  onToggleExpand,
  onRetryDetail,
  onStartRollback,
  onCancelRollback,
  onConfirmRollback,
}: {
  run: MemoryDreamRun;
  project?: Project;
  agent?: Agent;
  expanded: boolean;
  detail: MemoryDreamDetail | null;
  detailLoading: boolean;
  detailErr: string | null;
  confirmingRollback: boolean;
  rollingBack: boolean;
  onToggleExpand: () => void;
  onRetryDetail: () => void;
  onStartRollback: () => void;
  onCancelRollback: () => void;
  onConfirmRollback: () => void;
}) {
  const { L } = useI18n();
  const changeCount = run.changeCount ?? 0;
  const hasChanges = changeCount > 0;
  const changes = detail?.changes ?? [];
  const restorableCount = detail
    ? changes.filter((c) => c.restorable).length
    : (typeof run.restorableCount === "number" ? run.restorableCount : null);
  const skippedCount = detail ? changes.length - restorableCount! : 0;
  const hasInPlaceChanges = changes.some((c) => (c.action === "update" || c.action === "merge") && !c.after.archived);
  const allUnavailable = hasChanges && !run.rolledBack && restorableCount === 0;
  const canRollback = hasChanges && !run.rolledBack && restorableCount !== null && restorableCount > 0;
  const ReasonIcon = run.reason === "correction" ? RefreshCw : Sparkles;

  return (
    <article className="mem-item">
      <div className="mem-item-head">
        <div className="mem-tags">
          <span className={`mem-tag ${dreamReasonClass(run.reason)}`}>
            <ReasonIcon size={11} />
            {memoryDreamReasonLabel(run.reason)}
          </span>
          {run.scope && <span className="mem-tag">{memoryScopeLabel(run.scope)}</span>}
          {project && <span className="mem-owner"><Folder size={11} /><span>{project.name}</span></span>}
          {agent && <span className="mem-owner"><AgentAvatar agent={agent} size={AVATAR_SIZE.chip} /><span>{agentName(agent)}</span></span>}
          {!project && !agent && run.owner && <span className="mem-owner"><Folder size={11} /><span>{run.owner}</span></span>}
          {run.rolledBack && <span className="mem-tag is-muted">{L("已回滚", "Rolled back")}</span>}
        </div>
        <time className="mem-time" dateTime={run.createdAt} title={run.createdAt}>
          {formatMemoryDateTime(run.createdAt)}
        </time>
      </div>

      <p className="mem-item-text" aria-label={L("变更摘要", "Change summary")}>
        {run.summary || L("本次整理未记录变更摘要", "No change summary recorded")}
      </p>

      {!expanded && (run.previewHidden || run.preview) && (
        <p className={`dream-preview${run.previewHidden ? " is-hidden" : ""}`}>
          {run.previewHidden
            ? L("原记忆已遗忘，内容已隐藏", "Original memory forgotten; content hidden")
            : run.preview}
        </p>
      )}

      {expanded && hasChanges && (
        <div className="dream-detail">
          {detailLoading ? (
            <div className="dream-detail-loading">
              <WorkingIndicator tone="inherit" size={14} />
              <span>{L("正在读取变更明细…", "Loading details…")}</span>
            </div>
          ) : detailErr ? (
            <div className="dream-detail-err" role="alert">
              <span>{detailErr}</span>
              <button type="button" className="btn btn-sm" onClick={onRetryDetail}>
                {L("重试", "Retry")}
              </button>
            </div>
          ) : detail && changes.length > 0 ? (
            changes.map((chg, idx) => (
              <DreamChangeItem
                key={`${run.id}-${idx}-${chg.before?.id ?? chg.action}`}
                change={chg}
                index={idx}
                total={changes.length}
                rolledBack={run.rolledBack}
              />
            ))
          ) : null}
        </div>
      )}

      {confirmingRollback ? (
        <div className="mem-confirm" role="alert">
          <span>
            {hasInPlaceChanges
              ? skippedCount > 0
                ? L(
                    `将恢复可恢复的 ${restorableCount ?? 0} 条记忆至变更前状态（另有 ${skippedCount} 条不可恢复将跳过）。`,
                    `This will restore ${restorableCount ?? 0} memor${(restorableCount ?? 0) === 1 ? "y" : "ies"} to their previous state (${skippedCount} unavailable will be skipped).`,
                  )
                : L(
                    `将恢复这 ${restorableCount ?? changeCount} 条记忆至变更前状态。`,
                    `This will restore ${restorableCount ?? changeCount} memor${(restorableCount ?? changeCount) === 1 ? "y" : "ies"} to their previous state.`,
                  )
              : skippedCount > 0
                ? L(
                    `将恢复可恢复的 ${restorableCount ?? 0} 条被归档旧记忆（另有 ${skippedCount} 条不可恢复将跳过），不会删除当前保留的新记忆。`,
                    `This will restore ${restorableCount ?? 0} archived memor${(restorableCount ?? 0) === 1 ? "y" : "ies"} (${skippedCount} unavailable will be skipped). Currently kept memories will not be deleted.`,
                  )
                : L(
                    `将恢复这 ${restorableCount ?? changeCount} 条被归档的旧记忆，不会删除当前保留的新记忆。`,
                    `This will restore ${restorableCount ?? changeCount} archived memor${(restorableCount ?? changeCount) === 1 ? "y" : "ies"}. Currently kept memories will not be deleted.`,
                  )}
          </span>
          <div className="mem-form-actions">
            <button type="button" className="btn btn-sm" disabled={rollingBack} onClick={onCancelRollback}>
              {L("取消", "Cancel")}
            </button>
            <button type="button" className="btn btn-sm danger" disabled={rollingBack} onClick={onConfirmRollback}>
              {rollingBack ? L("回滚中…", "Rolling back…") : L("确认回滚", "Confirm rollback")}
            </button>
          </div>
        </div>
      ) : hasChanges ? (
        <div className="mem-item-actions has-left">
          <div className="mem-actions-left">
            <button
              type="button"
              className="btn btn-sm ghost"
              aria-expanded={expanded}
              onClick={onToggleExpand}
            >
              {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              <span>
                {expanded
                  ? L("收起明细", "Hide details")
                  : L(`查看明细 (${changeCount})`, `View details (${changeCount})`)}
              </span>
            </button>
            {allUnavailable && (
              <span className="mem-note">{L("无可恢复条目", "Nothing to restore")}</span>
            )}
          </div>
          <div className="mem-actions-right">
            {canRollback && (
              <button
                type="button"
                className="btn btn-sm ghost danger-ghost"
                disabled={rollingBack}
                onClick={onStartRollback}
              >
                <RotateCcw size={12} />
                <span>{L("回滚", "Roll back")}</span>
              </button>
            )}
          </div>
        </div>
      ) : null}
    </article>
  );
}

function useDreamDetailState({
  dreams,
  dreamsVersion,
  onRollback,
  onNotice,
}: {
  dreams: MemoryDreamRun[];
  dreamsVersion: number;
  onRollback: (run: MemoryDreamRun) => Promise<MemoryDreamRollbackResult>;
  onNotice: (notice: { kind: "ok" | "err"; text: string }) => void;
}) {
  const { L } = useI18n();
  const [busyId, setBusyId] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<MemoryDreamDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailErr, setDetailErr] = useState<string | null>(null);
  const [confirmRollbackId, setConfirmRollbackId] = useState<string | null>(null);

  const detailSeq = useRef(0);
  const detailAbort = useRef<AbortController | null>(null);
  const rollbackSeq = useRef(0);
  const expandedIdRef = useRef<string | null>(null);
  const dreamsRef = useRef<MemoryDreamRun[]>(dreams);
  const prevVersionRef = useRef(dreamsVersion);

  expandedIdRef.current = expandedId;
  dreamsRef.current = dreams;

  const cancelDetail = () => {
    detailSeq.current += 1;
    detailAbort.current?.abort();
    detailAbort.current = null;
  };

  useEffect(() => () => cancelDetail(), []);

  const loadDetail = async (id: string, confirmAfterLoad = false) => {
    cancelDetail();
    const seq = ++detailSeq.current;
    const ctrl = new AbortController();
    detailAbort.current = ctrl;
    expandedIdRef.current = id;
    setExpandedId(id);
    setDetail(null);
    setDetailErr(null);
    setDetailLoading(true);
    try {
      const next = await api.getMemoryDreamDetail(id, ctrl.signal);
      if (seq !== detailSeq.current || expandedIdRef.current !== id) return;
      setDetail(next);
      setDetailErr(null);
      if (confirmAfterLoad) {
        const restorable = next.changes.filter((c) => c.restorable).length;
        setConfirmRollbackId(restorable > 0 && !next.rolledBack ? id : null);
      }
    } catch (e) {
      if (seq !== detailSeq.current || expandedIdRef.current !== id) return;
      setDetailErr(errorText(e));
      if (confirmAfterLoad) setConfirmRollbackId(null);
    } finally {
      if (seq === detailSeq.current) {
        detailAbort.current = null;
        setDetailLoading(false);
      }
    }
  };

  useEffect(() => {
    if (prevVersionRef.current === dreamsVersion) return;
    prevVersionRef.current = dreamsVersion;
    const activeId = expandedIdRef.current;
    cancelDetail();
    setDetail(null);
    setDetailErr(null);
    setDetailLoading(false);
    setConfirmRollbackId(null);
    if (!activeId) return;
    const stillPresent = dreamsRef.current.find((r) => r.id === activeId && (r.changeCount ?? 0) > 0);
    if (stillPresent) void loadDetail(activeId);
    else {
      expandedIdRef.current = null;
      setExpandedId(null);
    }
  }, [dreamsVersion]);

  const handleToggleExpand = (run: MemoryDreamRun) => {
    rollbackSeq.current += 1;
    setConfirmRollbackId(null);
    if (expandedId === run.id) {
      cancelDetail();
      expandedIdRef.current = null;
      setExpandedId(null);
      setDetail(null);
      setDetailErr(null);
      setDetailLoading(false);
      return;
    }
    void loadDetail(run.id);
  };

  const handleStartRollback = (run: MemoryDreamRun) => {
    rollbackSeq.current += 1;
    setConfirmRollbackId(null);
    if (expandedId === run.id && detail && detail.id === run.id && !detailLoading && !detailErr) {
      setConfirmRollbackId(run.id);
      return;
    }
    void loadDetail(run.id, true);
  };

  const handleConfirmRollback = async (run: MemoryDreamRun) => {
    const rbSeq = ++rollbackSeq.current;
    setBusyId(run.id);
    try {
      const res = await onRollback(run);
      if (rollbackSeq.current === rbSeq) setConfirmRollbackId((cur) => (cur === run.id ? null : cur));
      const msg = res.skipped > 0
        ? L(
            `已回滚：恢复 ${res.restored} 条记忆，跳过 ${res.skipped} 条不可恢复记忆`,
            `Rolled back: restored ${res.restored} memor${res.restored === 1 ? "y" : "ies"}, skipped ${res.skipped} unavailable`,
          )
        : L(
            `已回滚：恢复 ${res.restored} 条记忆`,
            `Rolled back: restored ${res.restored} memor${res.restored === 1 ? "y" : "ies"}`,
          );
      onNotice({ kind: "ok", text: msg });
    } catch (e) {
      onNotice({ kind: "err", text: L("回滚失败：", "Rollback failed: ") + errorText(e) });
    } finally {
      setBusyId("");
    }
  };

  return {
    busyId, expandedId, detail, detailLoading, detailErr, confirmRollbackId,
    setConfirmRollbackId, loadDetail, handleToggleExpand, handleStartRollback, handleConfirmRollback,
  };
}

export function MemoryDreamsPanel({
  dreams,
  dreamsVersion = 0,
  dreamsLoading,
  dreamsErr,
  readyAgent,
  readyAgents,
  agentMap,
  projectMap,
  onRetryDreams,
  onOpenSettings,
  onOpenMemberSettings,
  onRollback,
  onNotice,
}: MemoryDreamsPanelProps) {
  const { L } = useI18n();
  const s = useDreamDetailState({ dreams, dreamsVersion, onRollback, onNotice });

  return (
    <div id="data-panel-dreams" role="tabpanel" aria-labelledby="data-tab-dreams" className="mem-panel">
      {dreamsLoading && dreams.length === 0 ? (
        <MemoryStateBox>
          <WorkingIndicator tone="inherit" size={17} />
          <span>{L("正在读取做梦日志…", "Loading dream log…")}</span>
        </MemoryStateBox>
      ) : dreamsErr && dreams.length === 0 ? (
        <MemoryStateBox error>
          <AlertTriangle size={18} />
          <span>{dreamsErr}</span>
          <button type="button" className="btn btn-sm" onClick={onRetryDreams}>
            {L("重试", "Retry")}
          </button>
        </MemoryStateBox>
      ) : dreams.length === 0 ? (
        <MemoryDreamsEmptyState
          readyAgent={readyAgent}
          readyAgents={readyAgents}
          onOpenSettings={onOpenSettings}
          onOpenMemberSettings={onOpenMemberSettings}
        />
      ) : (
        <div className="mem-list">
          {dreams.map((run) => {
            const isExpanded = s.expandedId === run.id;
            const project = run.scope === "project" && run.owner ? projectMap.get(run.owner) : undefined;
            const agent = run.scope === "agent" && run.owner ? agentMap.get(run.owner) : undefined;
            return (
              <MemoryDreamRunCard
                key={run.id}
                run={run}
                project={project}
                agent={agent}
                expanded={isExpanded}
                detail={isExpanded ? s.detail : null}
                detailLoading={isExpanded && s.detailLoading}
                detailErr={isExpanded ? s.detailErr : null}
                confirmingRollback={s.confirmRollbackId === run.id}
                rollingBack={s.busyId === run.id}
                onToggleExpand={() => s.handleToggleExpand(run)}
                onRetryDetail={() => void s.loadDetail(run.id)}
                onStartRollback={() => s.handleStartRollback(run)}
                onCancelRollback={() => s.setConfirmRollbackId(null)}
                onConfirmRollback={() => void s.handleConfirmRollback(run)}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
