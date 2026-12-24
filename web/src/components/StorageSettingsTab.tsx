import { CleanupBar, CleanupContext, CleanupFailure, useCleanupRow } from "./StorageCleanup";
import { WorktreePRHint } from "../ui/WorktreePRHint";
import { useSyncExternalStore, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { GitBranch, ChevronRight, FolderOpen, HardDrive, RefreshCw, X } from "lucide-react";
import { ApiError, api, subscribeGlobalEvents, type Agent, type StorageEntry, type StorageScanScope, type WorktreeCleanupResult, type StorageSnapshot } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { StorageCleanupDialog, WorktreePaths } from "./StorageCleanupDialog";
import { worktreeLabel, activeCleanableStorageCount, applyStorageScanEvent, createCleanupStore, cleanupReason, reviewStorageCount, isCleanableEntry, isEntryCached, isGroupCached, isStorageErrorVisible, shellCleanupCounts, storageErrorKey, storageUpdate, groupSize, aggregateStorage, canRevealStorage, storageRepos, canPrioritize, mergedWorktrees, storageRows, storageSize as size } from "../lib/storage";
import { AgentAvatar, AVATAR_SIZE } from "../ui/AgentAvatar";
import { FolderPickerPopover } from "../ui/FolderPickerPopover";
import { SearchField } from "../ui/SearchField";
import { SelectField } from "../ui/SelectField";
import { SettingsHeader } from "../ui/SettingsHeader";
import "./StorageSettingsTab.css";

type BilingualFn = (zh: string, en: string) => string;
type StorageGroupInfo = { value: "worktrees" | "untracked" | "clowder" | "cli"; label: string; color: string; bytes: number; display: string };
type StorageOperation = "running" | "cleaning" | undefined;

function formatScannedAgo(scannedAt: string | undefined, L: BilingualFn): string {
  if (!scannedAt) return "";
  const ms = Date.parse(scannedAt);
  if (!Number.isFinite(ms)) return "";
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return L("刚刚", "just now");
  const min = Math.floor(sec / 60);
  if (min < 60) return L(`${min} 分钟前`, `${min}m ago`);
  const hr = Math.floor(min / 60);
  if (hr < 24) return L(`${hr} 小时前`, `${hr}h ago`);
  const day = Math.floor(hr / 24);
  return L(`${day} 天前`, `${day}d ago`);
}

function scanScopeLabel(scope: StorageScanScope | undefined, current: string | undefined, full: boolean | undefined, L: BilingualFn): string {
  const target = scope || current || "";
  if (target === "all") return L("完整扫描全部", "Full scan");
  if (target === "worktrees") return full ? L("完整扫描工作树", "Full worktree scan") : L("扫描工作树", "Scanning worktrees");
  if (target === "untracked") return L("扫描未登记目录", "Scanning unregistered");
  if (target === "clowder") return L("扫描猫咖数据", "Scanning Clowder data");
  if (target === "cli") return L("扫描 CLI 目录", "Scanning CLI folders");
  return L("正在后台更新", "Updating in background");
}

function truncatedReasonText(reason: string | undefined, L: BilingualFn): string {
  if (reason === "timeout") return L("已用满 30 秒", "Reached the 30s time limit");
  if (reason === "file_limit") return L("达到 500,000 个文件上限", "Reached the 500,000 file limit");
  return L("达到 500,000 个文件或 30 秒上限", "Reached 500,000 files or 30 seconds");
}

function ScanProgress({ snapshot, update }: {
  snapshot: StorageSnapshot;
  update: React.Ref<(next: StorageSnapshot) => void>;
}) {
  const { L } = useI18n();
  const [progress, setProgress] = useState(snapshot);
  useImperativeHandle(update, () => setProgress, []);
  const files = progress.scan ? progress.scan.files : progress.files;
  const bytes = progress.scan ? progress.scan.bytes : progress.bytes;
  return <span>{files.toLocaleString()} {L("个文件", "files")} · {size(bytes)}</span>;
}

function buildStorageCopy(L: BilingualFn) {
  const labels: Record<string, string> = {
    memory: L("长期记忆", "Long-term memory"), config: L("配置文件", "Configuration files"),
    desktop_webview: L("桌面浏览器缓存", "Desktop browser cache"), quick_browser: L("随手看网页数据", "Quick Browser data"),
    database: L("主数据库", "Main database"), commons: L("共享协作库", "Shared database"),
    attachments: L("话题附件", "Attachments"), visuals: L("交互页与媒体", "Interactive pages and media"),
    works: L("作品快照", "Work snapshots"), library: L("资源库", "Library"),
    backups: L("资源库备份", "Library backups"), accounts: L("账号与隔离配置", "Accounts and profiles"),
    companion: L("伙伴与活记忆", "Companion and memory"), plugins: L("外部插件", "Plugins"),
    log: L("运行日志", "Current log"), logs: L("轮转旧日志", "Rotated logs"),
    sessions: L("Pi 会话", "Pi sessions"), browser: L("浏览器扩展", "Browser extension"),
    bridge: L("DSH 桥接缓存", "DSH bridge cache"), other: L("其他数据", "Other data"),
    empty_dir: L("空目录", "Empty folder"),
    link_shell: L("链接空壳", "Link shell"),
    deps_residue: L("依赖残留", "Dependency residue"),
    untracked: L("未登记目录", "Unregistered"),
  };
  const lifecycle: Record<string, string> = {
    locked: L("Git 已锁定", "Locked by Git"), check_failed: L("无法核实状态", "Could not verify status"),
    working: L("使用中", "Active"), main: L("主仓库", "Main"),
    pending: L("有改动或未合并", "Changed or unmerged"), merged: L("已合并", "Merged"),
  };
  const reasons: Record<string, string> = {
    ...lifecycle,
    cleaning_busy: L("已有清理任务在进行。", "Cleanup already running."),
    scanning_busy: L("正在扫描，请稍后再清理。", "Scan in progress."),
    stale_target: L("此项已变化，请重新扫描。", "Item changed. Rescan to check."),
    unknown_result: L("未收到清理回执，请重新扫描确认结果。", "No receipt. Rescan to confirm."),
    dirty: L("有未提交改动", "Uncommitted or untracked files"),
    unmerged: L("未合并", "Not merged into the main worktree"),
    in_use: L("文件被占用，目录可能已部分移除。关闭相关程序后重新扫描", "File in use. Folder may be partially removed. Close the program and rescan"),
    changed: L("工作树已变化，请重新扫描", "Worktree changed. Rescan to continue."),
    junction_blocked: L("发现无法安全解除的链接，已停止清理。", "Cleanup stopped at an unsafe link."),
    remove_timeout: L("移除超时，请重新扫描确认结果。", "Removal timed out. Rescan to confirm."),
    partial_removed: L("Git 工位登记已移除，目录仍有残留，未删除任何本地分支。", "Git registration removed. Files remain. No local branch was deleted."),
    remove_failed: L("移除失败，未能确定占用者。目录可能已部分移除，请重新扫描。", "Removal failed. Owner unknown. The folder may be partially removed. Rescan to check."),
  };
  const warnings: Record<string, string> = {
    rotated_log: L("保留正在写入的日志。", "The current log will be kept."),
    library_backup: L("删除后无法再用这些备份恢复资源库。", "These backups will no longer be available for recovery."),
    dsh_cache: L("下次使用时会重新生成缓存。", "The cache will be recreated on next use."),
    orphan_topic_dir: L("此目录中的遗留文件将永久删除。", "All remaining files here will be permanently deleted."),
    untracked_shell: L("仅移除已核验的空目录或解除链接本体，绝不会删除链接指向的目标目录，也不保证释放磁盘空间。", "Only removes verified empty folders or unlinks the junction/symlink itself. Target folders are never deleted, and disk space may not be freed."),
  };
  return { labels, reasons, warnings };
}

function useStorageSnapshot(setError: (err: string) => void) {
  const [snapshot, setSnapshot] = useState<StorageSnapshot>();
  const progress = useRef<((next: StorageSnapshot) => void) | null>(null);
  const [store] = useState(createCleanupStore);
  const revision = useRef(0);

  const refresh = useCallback(async (reportError = true) => {
    const request = ++revision.current;
    try {
      const next = await api.storageSnapshot();
      if (request === revision.current) { store.update(next); setSnapshot(prev => storageUpdate(prev, next)); }
    } catch (err) {
      if (reportError && request === revision.current) setError(String(err));
    }
  }, [setError, store]);

  useEffect(() => {
    const unsubscribe = subscribeGlobalEvents({
      onReconnect: () => refresh(),
      onStorageScanUpdated: next => {
        store.update(next);
        const current = revision.current;
        const result = applyStorageScanEvent({ revision: current }, next, p => progress.current?.(p));
        if (result.revision !== current) {
          revision.current = result.revision;
          setSnapshot(prev => storageUpdate(prev, next));
        }
      },
    });
    const request = ++revision.current;
    void api.scanStorage(undefined, true).then(next => {
      if (request === revision.current) { store.update(next); setSnapshot(prev => storageUpdate(prev, next)); }
    }).catch(err => {
      if (request === revision.current) setError(String(err));
    });
    return () => { revision.current++; unsubscribe(); };
  }, [refresh, setError, store]);

  return { snapshot, progress, refresh, store };
}

function useStorageActions(
  reasons: Record<string, string>,
  refresh: (reportError?: boolean) => Promise<void>,
  setError: (err: string) => void,
  store: ReturnType<typeof createCleanupStore>,
) {
  const [operation, setOperation] = useState<StorageOperation>();
  const [targets, setTargets] = useState<StorageEntry[]>([]);
  const receipt = useSyncExternalStore(store.subscribe, store.receipt);
  const dialog = useRef<HTMLDialogElement>(null);
  const target = targets[0];
  const submitting = useRef(false);
  const failures = useSyncExternalStore(store.subscribe, store.failures);

  useEffect(() => {
    if (target) dialog.current?.showModal();
  }, [target]);

  async function run(fn: () => Promise<unknown>, action: "running" | "cleaning" = "running") {
    setOperation(action);
    setError("");
    try { await fn(); } catch (err) { setError(String(err)); } finally { setOperation(undefined); }
  }

  function scan(priorityPath?: string, scope?: StorageScanScope, full?: boolean) {
    void run(async () => {
      await api.scanStorage(priorityPath, undefined, scope, full);
      if (!receipt?.uncertain) store.reset();
      await refresh(!receipt?.uncertain);
    });
  }

  function clean(confirmed: boolean) {
    if (!target || receipt?.uncertain || submitting.current || store.busy()) return;
    submitting.current = true;
    store.begin(targets);
    dialog.current?.close();
    void run(async () => {
      try {
        let results: WorktreeCleanupResult[];
        if (target.group === "worktrees") {
          results = (await api.cleanWorktrees(targets, confirmed)).results ?? [];
        } else {
          await api.cleanStorage(target);
          results = [{ targetId: target.cleanTargetId, removed: true }];
        }
        store.settle(results);
        await refresh();
      } catch (err) {
        if (!(err instanceof ApiError) || err.status === 0) {
          // Only a new scan can verify the inventory after losing the receipt.
          await refresh(false);
          store.disconnected();
          return;
        }
        const reason = cleanupReason(err.code);
        if (targets.length === 1) store.settle([{ targetId: target.cleanTargetId, removed: false, reason }]);
        else {
          store.dismiss();
          setError(reasons[reason] || err.message);
        }
        await refresh();
      } finally {
        submitting.current = false;
      }
    }, "cleaning");
  }

  const dismiss = store.dismiss;
  return { operation, targets, setTargets, receipt, dialog, failures, dismiss, run, scan, clean };
}

function StorageStatusFeedback({
  snapshot, hasResults, scanning, busy, progress, L, onCancelScan,
}: {
  snapshot: StorageSnapshot | undefined;
  hasResults: boolean;
  scanning: boolean;
  busy: boolean;
  progress: React.RefObject<((next: StorageSnapshot) => void) | null>;
  L: BilingualFn;
  onCancelScan: () => void;
}) {
  return <>
    {snapshot?.error && !hasResults && <div role="alert">{L("操作失败", "Operation failed")} · {snapshot.error}</div>}
    {snapshot?.status === "canceled" && !hasResults && <small>{L("已取消扫描", "Scan canceled")}</small>}
    {scanning && snapshot && !hasResults && <div className="storage-line" role="status">
      <progress aria-label={L("正在扫描", "Scanning")} />
      <strong>{scanScopeLabel(snapshot.scan?.scope, snapshot.scan?.current, snapshot.scan?.full, L)}</strong>
      <ScanProgress snapshot={snapshot} update={progress} />
      <button className="btn" disabled={busy} onClick={onCancelScan}>{L("取消扫描", "Cancel scan")}</button>
    </div>}
  </>;
}

function StorageSummaryCard({
  snapshot, groups, group, scanning, busy, progress, unverified, showRescan, showErrorBanner, scanButton, incompleteWorktrees, cleanableCount, shellCounts, L, onScan, onFullScan, onFullWorktrees, onCancelScan, onDismissError, onSelectGroup,
}: {
  snapshot: StorageSnapshot;
  groups: StorageGroupInfo[];
  group: string;
  scanning: boolean;
  busy: boolean;
  progress: React.RefObject<((next: StorageSnapshot) => void) | null>;
  unverified: boolean;
  showRescan: boolean;
  showErrorBanner: boolean;
  scanButton: React.ReactNode;
  incompleteWorktrees: number;
  cleanableCount: number;
  shellCounts: { removable: number; cached: number };
  L: BilingualFn;
  onScan: () => void;
  onFullScan: () => void;
  onFullWorktrees: () => void;
  onCancelScan: () => void;
  onDismissError: () => void;
  onSelectGroup: (next: string) => void;
}) {
  const ago = formatScannedAgo(snapshot.scannedAt, L);
  return <>
    <div className="storage-meta-bar">
      <div className="storage-meta-left" role={scanning ? "status" : undefined}>
        {scanning ? <>
          <span className="is-live"><RefreshCw size={13} />{scanScopeLabel(snapshot.scan?.scope, snapshot.scan?.current, snapshot.scan?.full, L)}</span>
          <span>·</span>
          <ScanProgress snapshot={snapshot} update={progress} />
          {ago && <><span>·</span><span>{L("上次扫描 ", "Last scanned ")}{ago}</span></>}
        </> : ago ? (
          <span>{L("上次扫描 ", "Last scanned ")}{ago} · {L("按文件大小统计，实际占用以磁盘为准", "File sizes may differ from disk usage")}</span>
        ) : (
          <span>{L("按文件大小统计，实际占用以磁盘为准", "File sizes may differ from disk usage")}</span>
        )}
      </div>
      <div className="storage-meta-actions">
        {scanning ? (
          <button className="btn btn-sm" disabled={busy} onClick={onCancelScan}>{L("取消", "Cancel")}</button>
        ) : (showRescan && !snapshot.worktreeCheckFailed && !showErrorBanner) ? <>
          {scanButton}
          <button className="btn btn-sm" disabled={busy} onClick={onFullScan}>{L("完整扫描全部", "Full scan all")}</button>
        </> : null}
      </div>
    </div>
    {!unverified && snapshot.cached && !scanning && snapshot.status === "canceled" && (
      <div className="storage-cache-notice" role="status">
        <span>{L("当前展示上次扫描的本地缓存，清理与打开文件夹前需重新扫描核验", "Showing local cache from the last scan. Rescan to verify before cleaning or opening folders.")}</span>
        <button className="btn primary btn-sm" disabled={busy} onClick={onScan}>{L("立即扫描核验", "Rescan to verify")}</button>
      </div>
    )}
    {!unverified && showErrorBanner && (
      <div className="storage-error-inline" role="alert">
        <span>{L("后台刷新失败，当前保留上次扫描结果", "Refresh failed. Showing the previous scan result.")}{snapshot.error ? ` · ${snapshot.error}` : ""}</span>
        <div className="storage-error-actions">
          <button className="storage-link" disabled={busy} onClick={onScan}>{L("重试", "Retry")}</button>
          <button className="icon-btn" aria-label={L("关闭提示", "Dismiss")} onClick={onDismissError}><X size={14} /></button>
        </div>
      </div>
    )}
    {!unverified && snapshot.worktreeCheckFailed && <div className="storage-line" role="alert">
      <span>{L("部分项目或 Git 仓库无法读取，工作树清单可能不完整。", "Some projects or Git repositories could not be read. The worktree list may be incomplete.")}</span>
      <button className="storage-link" disabled={busy} onClick={onScan}>{L("重新扫描", "Rescan")}</button>
    </div>}
    {!unverified && snapshot.truncated && !scanning && (
      <div className="storage-truncated-bar" role="alert">
        <span>
          {L("快速扫描未完成：", "Quick scan incomplete: ")}
          {truncatedReasonText(snapshot.truncatedReason, L)}
          {incompleteWorktrees > 0 && L(`，仍有 ${incompleteWorktrees} 个工作树未统计完成`, ` (${incompleteWorktrees} worktrees incomplete)`)}
        </span>
        <div className="storage-error-actions">
          {incompleteWorktrees > 0 && <button className="storage-link" disabled={busy} onClick={onFullWorktrees}>{L("完整扫描工作树", "Full scan worktrees")}</button>}
          <button className="storage-link" disabled={busy} onClick={onFullScan}>{L("完整扫描全部", "Full scan all")}</button>
        </div>
      </div>
    )}
    {!!snapshot.unreadableCount && <div role="alert">{L("无法读取的项目", "Unreadable items")} · {snapshot.unreadableCount}</div>}
    <div className="storage-card">
      {scanning && <div className="storage-card-progress" aria-hidden="true"><div className="storage-card-progress-fill" /></div>}
      <div className="storage-line">
        <div><small>{L("已统计文件大小", "Total file size")}</small><strong className="storage-total">{size(snapshot.bytes)}</strong></div>
        {unverified ? <small className="storage-cleanable-sum">{L("可清理容量待核验", "Cleanable size unverified")}</small> : snapshot.cleanBytes ? <small className="storage-cleanable-sum">{L("可清理 ", "Cleanable ") + size(snapshot.cleanBytes)}</small>
          : shellCounts.removable > 0 ? <small className="storage-cleanable-sum">{L(`可移除 ${shellCounts.removable} 个空壳`, `${shellCounts.removable} shell(s) removable`)}</small>
          : shellCounts.cached > 0 ? <small className="storage-cleanable-sum">{L(`${shellCounts.cached} 个空壳待核验`, `${shellCounts.cached} shell(s) need verification`)}</small>
          : cleanableCount > 0 ? <small className="storage-cleanable-sum">{L(`${cleanableCount} 项可清理`, `${cleanableCount} cleanable`)}</small>
          : <small className="storage-cleanable-sum">{L("暂无可清理项", "Nothing to clean")}</small>}
      </div>
      <div className="storage-meter">{groups.map(g => <span key={g.value} style={{ flex: g.bytes, background: g.color }} />)}</div>
      <div className="storage-line storage-legend">{groups.map(g => <button key={g.value} aria-pressed={group === g.value}
        onClick={() => onSelectGroup(group === g.value ? "" : g.value)}><i style={{ background: g.color }} />{g.label} {g.display}</button>)}</div>
      <div className="storage-volumes"><span><HardDrive size={13} /> {L("磁盘可用 / 总容量", "Free / total")}</span>
        {snapshot.volumes?.map(v => <span key={v.name}>{v.name} {size(v.free)} / {size(v.total)}</span>)}
      </div>
    </div>
  </>;
}

function StorageEntryRow({
  entry: e, open, agents, scanning, cached, busy, reveal, reasons, labels, L, onToggle, onReveal, onPrioritize, onClean, onTopic, onWorks, onPlugins,
}: {
  entry: StorageEntry;
  open: boolean;
  agents: Agent[];
  scanning: boolean;
  cached: boolean;
  busy: boolean;
  reveal: string;
  reasons: Record<string, string>;
  labels: Record<string, string>;
  L: BilingualFn;
  onToggle: () => void;
  onReveal: () => void;
  onPrioritize: () => void;
  onClean: () => void;
  onTopic: (id: string) => void;
  onWorks: () => void;
  onPlugins: () => void;
}) {
  const { failure, label } = useCleanupRow(e.path);
  const active = open ? agents.filter(a => e.agentIds?.includes(a.id)) : [];
  const unmeasuredCLI = e.group === "cli" && e.sizeState === "unmeasured";
  const revealDisabled = busy || cached || unmeasuredCLI || !!label || failure?.pathExists === false || !canRevealStorage(e, cached);
  const revealTitle = unmeasuredCLI
    ? L("CLI 目录尚未统计，请先扫描此类", "CLI folder not measured yet")
    : cached ? L("重启后需重新扫描核验才能打开文件夹", "Rescan to verify before opening folder") : reveal;
  const canClean = Boolean(e.cleanTargetId) && !cached && !scanning;
  const showLockedClean = Boolean(e.cleanKind) && (cached || scanning);
  const isShell = e.cleanKind === "untracked_shell";
  const cleanLabel = e.singleOnly ? L("核对移除", "Review") : isShell ? L("移除空壳", "Remove shell") : L("清理", "Clean");
  const status = e.worktreeStatus;
  const separateStatus = !e.prNumber && (e.pr || e.cleanKind === "force_worktree" || e.cleanKind === "keep_branch_worktree");
  const untrackedTag = e.group === "untracked" ? labels[e.category] || labels.untracked : "";
  return (
    <div className="storage-item" data-storage-path={e.path}>
      <div className="storage-line storage-main">
        <button className="storage-row" aria-expanded={open} onClick={onToggle}>
          <ChevronRight size={14} />
          <span>
            <b className={e.prNumber ? "storage-pr" : untrackedTag ? "storage-untracked-title" : undefined}>
              {e.prNumber || untrackedTag ? <strong title={e.name}>{e.name}</strong> : e.name}
              {!failure && !separateStatus && e.lifecycle && <span className={"is-" + e.lifecycle}> · {worktreeLabel(e, reasons[e.lifecycle], L)}</span>}
              {untrackedTag && <span className={isShell ? "is-shell-tag" : "is-untracked-tag"}> · {untrackedTag}</span>}
            </b>
            <small title={e.path}>{e.path}</small>
            {!failure && separateStatus && <small className="storage-fact">{worktreeLabel(e, reasons[e.lifecycle], L)}</small>}
          </span>
          <b>{e.sizeState === "unmeasured" ? scanning ? "…" : L("未统计", "Unknown") : (e.sizeState === "partial" ? "≥ " : "") + size(e.bytes)}</b>
        </button>
        <button className="icon-btn" title={revealTitle} aria-label={revealTitle} disabled={revealDisabled}
          onClick={onReveal}><FolderOpen size={15} /></button>
        {label ? <small role="status">{label}</small> : failure ? null : showLockedClean ? (
          <button className="storage-clean" disabled title={L("需完成扫描核验", "Scan to verify")}>{scanning ? L("核验中", "Checking") : L("待核验", "Pending")}</button>
        ) : scanning ? null : canPrioritize(e) ? <button className="storage-link" disabled={busy} onClick={onPrioritize}>{L("优先统计", "Prioritize")}</button> : canClean && <button className="storage-clean" disabled={busy} onClick={onClean}>{cleanLabel}</button>}
      </div>
      {failure && <CleanupFailure failure={failure} entry={e} reasons={reasons} agents={agents} busy={busy || scanning} onTopic={onTopic} onReveal={onReveal} />}
      {!!e.unreadableCount && <small>{L("无权限或无法读取", "Access denied or unreadable")} · {e.unreadableCount}</small>}
      {open && <div className="storage-detail">
        <WorktreePaths status={status} L={L} />
        {(active.length > 0 || e.topicId) && <div className="storage-line">
          {active.map(a => <AgentAvatar key={a.id} agent={a} size={AVATAR_SIZE.compact} />)}
          {e.topicId && <button className="storage-link" onClick={() => onTopic(e.topicId)}>{L("前往话题", "Open topic")}</button>}
        </div>}
        <small>{e.files} {L("个文件", "files")} · {L("跳过", "Skipped")} {e.skippedCount}</small>
        {e.topChildren?.map(c => <div className="storage-line" key={c.name}><span>{c.name || L("其他", "Other")}</span>{c.sizeState === "unmeasured" ? L("未统计", "Not measured") : (c.sizeState === "partial" ? "≥ " : "") + size(c.bytes)}</div>)}
        {(e.category === "works" || e.category === "plugins") && <div className="storage-line">
          {e.category === "works" && <button onClick={onWorks}>{L("前往作品库", "Open works")}</button>}
          {e.category === "plugins" && <button onClick={onPlugins}>{L("前往插件设置", "Plugin settings")}</button>}
        </div>}
      </div>}
    </div>
  );
}

function StorageGroupSection({
  groupInfo: g, items, snapshot, unverified, hasProjects, query, only, scanning, busy, expanded, agents, reveal, reasons, labels, L,
  onPickProject, onSetTargets, onScan, onScanGroup, onToggleExpand, onReveal, onTopic, onWorks, onPlugins,
}: {
  groupInfo: StorageGroupInfo;
  items: StorageEntry[];
  snapshot: StorageSnapshot;
  hasProjects: boolean;
  query: string;
  unverified: boolean;
  only: boolean;
  scanning: boolean;
  busy: boolean;
  expanded: string[];
  agents: Agent[];
  reveal: string;
  reasons: Record<string, string>;
  labels: Record<string, string>;
  L: BilingualFn;
  onPickProject: () => void;
  onSetTargets: (entries: StorageEntry[]) => void;
  onScan: (priorityPath?: string) => void;
  onScanGroup: (scope: StorageScanScope) => void;
  onToggleExpand: (path: string) => void;
  onReveal: (path: string) => void;
  onTopic: (id: string) => void;
  onWorks: () => void;
  onPlugins: () => void;
}) {
  if (!items.length) {
    return g.value === "worktrees" && !query && !only && !scanning && !snapshot.worktreeCheckFailed
      ? <div className="storage-line" id="storage-group-worktrees">
          <small>{hasProjects ? L("关联目录及其一级子目录中未发现 Git 仓库", "No Git repositories in linked folders or their immediate children") : L("暂无关联的 Git 项目", "No linked Git projects")}</small>
          <button className="storage-link" onClick={onPickProject}>{hasProjects ? L("重新选择目录", "Choose another folder") : L("关联项目", "Link project")}</button>
        </div> : null;
  }
  const groupMeta = snapshot.groups?.[g.value];
  const groupCached = isGroupCached(g.value, items, snapshot);
  const completeCount = items.filter(e => e.sizeState === "complete").length;
  const allUnmeasured = items.every(e => e.sizeState === "unmeasured");
  const groupAgo = formatScannedAgo(groupMeta?.scannedAt, L);
  const merged = (unverified || scanning || groupCached) ? [] : mergedWorktrees(items, snapshot);
  const scanBtnLabel = groupCached
    ? L("扫描核验", "Rescan to verify")
    : g.value === "cli" && allUnmeasured
      ? L("扫描 CLI 占用", "Scan CLI")
      : L("扫描此类", "Scan group");
  const metaText = allUnmeasured && g.value === "cli"
    ? L("未统计", "Not measured")
    : `${L("已统计 " + completeCount + " 项" + (completeCount === items.length ? "" : "，共 " + items.length + " 项"), completeCount + " measured of " + items.length)}${groupAgo ? " · " + groupAgo : ""}${groupCached ? " · " + L("缓存", "Cached") : ""}`;
  return (
    <section id={"storage-group-" + g.value}>
      <div className="storage-line storage-group-head">
        <div className="storage-group-title">
          <h4>{g.label} · {items.length}</h4>
          <small className="storage-group-meta">{metaText}</small>
        </div>
        <div className="storage-group-actions">
          {!!merged.length && <button className="storage-clean" disabled={busy} onClick={() => onSetTargets(merged)}>
            {L("清理闲置工作树（" + merged.length + "）", "Clean idle (" + merged.length + ")")}
          </button>}
          <button className="storage-link" disabled={busy || scanning} onClick={() => onScanGroup(g.value)}>
            {scanBtnLabel}
          </button>
        </div>
      </div>
      {g.value === "worktrees" && <WorktreePRHint hint={snapshot} retry={() => onScanGroup("worktrees")} />}
      {g.value === "untracked" && <small>{L("未在 Git 登记的目录。仅已核验的空目录和链接空壳可确认移除，其余仅支持查看。", "Folders not registered with Git. Only verified empty folders and link shells can be removed.")}</small>}
      {g.value === "cli" && <small>{L("CLI 目录可能包含历史记录和凭证，默认快扫跳过，按需只读统计。", "CLI folders may contain history and credentials. Skipped in quick scan; read-only on demand.")}</small>}
      <div className="storage-list">{Array.from(storageRepos(items), ([path, list]) => <div key={path}>
        {path && <h4 title={path}><GitBranch size={14} /> {list[0].repoName} · {list.length}</h4>}
        {list.map(e => (
          <StorageEntryRow
            key={e.path}
            entry={e}
            open={expanded.includes(e.path)}
            agents={agents}
            scanning={scanning}
            cached={unverified || isEntryCached(e, snapshot)}
            busy={busy}
            reveal={reveal}
            reasons={reasons}
            labels={labels}
            L={L}
            onToggle={() => onToggleExpand(e.path)}
            onReveal={() => onReveal(e.path)}
            onPrioritize={() => onScan(e.path)}
            onClean={() => onSetTargets([e])}
            onTopic={onTopic}
            onWorks={onWorks}
            onPlugins={onPlugins}
          />
        ))}
      </div>)}</div>
    </section>
  );
}

interface Props {
  hasProjects: boolean;
  agents: Agent[];
  onRegisterProject: (path: string) => Promise<unknown>;
  onClose: () => void;
  onWorks: () => void;
  onPlugins: () => void;
  onTopic: (id: string) => void;
}

export function StorageSettingsTab({ hasProjects, agents, onRegisterProject, onClose, onWorks, onPlugins, onTopic }: Props) {
  const { L, t } = useI18n();
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("");
  const [only, setOnly] = useState<boolean | "review">(false);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [dismissedError, setDismissedError] = useState("");
  const [picking, setPicking] = useState(false);
  const { labels, reasons, warnings } = buildStorageCopy(L);
  const { snapshot: latest, progress, refresh, store } = useStorageSnapshot(setError);
  const { operation, targets, setTargets, receipt, dialog, failures, dismiss, run, scan, clean } =
    useStorageActions(reasons, refresh, setError, store);
  const snapshot = latest;
  const cleaning = useSyncExternalStore(store.subscribe, store.busy);
  const unverified = Boolean(receipt?.uncertain);
  const busy = !!operation || cleaning;
  const locate = (path: string) => {
    setOnly(false); setGroup(""); setQuery("");
    requestAnimationFrame(() => document.querySelector('[data-storage-path="' + CSS.escape(path) + '"]')?.scrollIntoView({ block: "center" }));
  };

  const entries = aggregateStorage(snapshot?.entries ?? []).map(e => ({
    ...e, cleanTargetId: failures.has(e.path) ? "" : e.cleanTargetId, name: e.orphan || e.cleanKind === "orphan_topic_dir"
      ? (e.category === "works" ? L("已删除作品的遗留目录", "Deleted work files") : L("已删除话题的遗留目录", "Deleted topic files"))
      : e.group === "clowder" && e.name ? labels[e.category] + " · " + e.name : e.name || labels[e.category] || e.category,
  }));
  const groups: StorageGroupInfo[] = [
    { value: "worktrees" as const, label: L("项目工作树", "Worktrees"), color: "var(--green)" },
    { value: "untracked" as const, label: L("未登记目录", "Unregistered directories"), color: "var(--hairline-strong)" },
    { value: "clowder" as const, label: L("猫咖数据", "Clowder"), color: "var(--blue)" },
    { value: "cli" as const, label: L("CLI 本地目录", "CLI folders"), color: "var(--ink-3)" },
  ].map(g => {
    const items = entries.filter(e => e.group === g.value);
    const bytes = items.reduce((sum, e) => sum + e.bytes, 0);
    return { ...g, bytes, display: groupSize(items, bytes, L("未统计", "Unknown")) };
  });
  const incompleteWorktrees = entries.filter(e => e.group === "worktrees" && e.sizeState !== "complete").length;
  const activeCleanableCount = activeCleanableStorageCount(entries, snapshot);
  const reviewCount = reviewStorageCount(entries, snapshot);
  const cleanBytes = entries.reduce((sum, e) => sum + (isCleanableEntry(e, snapshot) ? e.bytes : 0), 0);
  const shellCounts = shellCleanupCounts(entries, snapshot);
  const rows = storageRows(entries, group, query, only, snapshot);
  const scanning = snapshot?.status === "scanning";
  const cached = Boolean(snapshot?.cached);
  const hasResults = Boolean(snapshot && (snapshot.status === "done" || snapshot.scannedAt || entries.length > 0));
  const hasSummary = Boolean(snapshot && (snapshot.status === "done" || snapshot.scannedAt || (!scanning && entries.length > 0)));
  const errKey = storageErrorKey(snapshot);
  const showErrorBanner = isStorageErrorVisible(hasSummary, snapshot, dismissedError);
  const showRescan = !unverified && !(cached && snapshot?.status === "canceled");
  const triggerScan = (priorityPath?: string, scope?: StorageScanScope, full?: boolean) => {
    setDismissedError("");
    scan(priorityPath, scope, full);
  };
  const scanUntracked = () => {
    setQuery("");
    setGroup("untracked");
    setOnly(false);
    triggerScan(undefined, "untracked", true);
    requestAnimationFrame(() => document.getElementById("storage-group-untracked")?.scrollIntoView({ block: "start" }));
  };
  const scanButton = <button className={hasSummary ? "btn btn-sm" : "btn primary"} disabled={busy} onClick={() => triggerScan()}>
    <RefreshCw size={14} />{hasSummary ? L("重新扫描", "Rescan") : L("扫描占用", "Scan storage")}
  </button>;
  const reveal = L("在文件夹中显示", "Show in folder");
  const toggleExpand = (path: string) => setExpanded(prev => prev.includes(path) ? prev.filter(p => p !== path) : [...prev, path]);
  const cancelScan = () => void run(async () => { await api.cancelStorage(); await refresh(); });

  return <>
    <SettingsHeader title={t("settings.tab.storage")} onClose={onClose} />
    {error && <div className="storage-error" role="alert">
      <span>{L("操作失败", "Operation failed")} · {error}</span>
      <button className="icon-btn" aria-label={t("common.close")} onClick={() => setError("")}><X size={14} /></button>
    </div>}
    {picking && <div className="storage-picker">
      <FolderPickerPopover projects={[]} selectedPaths={[]} onSelectProject={() => setPicking(false)}
        onSelectPath={async path => { await onRegisterProject(path); triggerScan(); }} onClose={() => setPicking(false)} />
    </div>}
    <StorageCleanupDialog key={targets[0]?.cleanTargetId} dialog={dialog} targets={targets} warnings={warnings} busy={busy} L={L}
      onClose={() => setTargets([])} onConfirm={clean} />
    <CleanupContext.Provider value={{ store, failures, dismiss, scan: () => triggerScan(), scanUntracked, error: setError }}>
    <div className="settings-body storage-body">
      <CleanupBar receipt={receipt} busy={busy || scanning} onLocate={locate} />
      <StorageStatusFeedback
        snapshot={snapshot} hasResults={hasSummary} scanning={scanning} busy={busy} progress={progress} L={L}
        onCancelScan={cancelScan}
      />
      {!hasResults ? scanning ? null : <div className="storage-empty">
        <HardDrive size={32} />
        <strong>{L("查看本机存储占用", "Check local storage")}</strong>
        <small>{L("按需扫描猫咖数据、项目工作树和 CLI 本地目录。扫描不会删除文件。", "Scan Clowder, worktrees and CLI folders on demand. Scanning never deletes files.")}</small>
        {scanButton}
      </div> : <>
        {hasSummary && snapshot && <StorageSummaryCard
          snapshot={{ ...snapshot, cleanBytes }} groups={groups} group={group} scanning={scanning} busy={busy} progress={progress}
          unverified={unverified} showRescan={showRescan} showErrorBanner={showErrorBanner} scanButton={scanButton}
          incompleteWorktrees={incompleteWorktrees} cleanableCount={activeCleanableCount} shellCounts={shellCounts} L={L}
          onScan={() => triggerScan()}
          onFullScan={() => triggerScan(undefined, "all", true)}
          onFullWorktrees={() => triggerScan(undefined, "worktrees", true)}
          onCancelScan={cancelScan}
          onDismissError={() => setDismissedError(errKey)} onSelectGroup={setGroup}
        />}
        <div className="storage-filter-bar">
          <SearchField variant="card" size="md" fullWidth className="storage-search"
            value={query} onChange={setQuery} placeholder={L("搜索名称或路径", "Search name or path")} />
          <div className="storage-segment">
            <button aria-pressed={!only} onClick={() => setOnly(false)}>{L("全部", "All")} ({entries.length})</button>
            <button disabled={unverified} aria-pressed={only === true} onClick={() => setOnly(true)}>{L("仅可清理", "Cleanable")} ({unverified ? "—" : activeCleanableCount})</button>
            <button disabled={unverified} aria-pressed={only === "review"} onClick={() => { setGroup(""); setOnly("review"); }}>{L("需确认", "Review")} ({unverified ? "—" : reviewCount})</button>
          </div>
          <SelectField variant="filter" defaultValue="" align="right" ariaLabel={L("按分类筛选", "Filter by category")}
            className="storage-filter-select" value={group} onChange={setGroup}
            options={[{ value: "", label: L("全部分类", "All categories") }, ...groups]} />
        </div>
        {groups.map(g => (group && group !== g.value) ? null : (
          <StorageGroupSection
            key={g.value} groupInfo={g} items={rows.filter(e => e.group === g.value)} snapshot={snapshot!} unverified={unverified}
            hasProjects={hasProjects} query={query} only={Boolean(only)} scanning={scanning} busy={busy || unverified} expanded={expanded}
            agents={agents} reveal={reveal} reasons={reasons} labels={labels} L={L}
            onPickProject={() => setPicking(true)} onSetTargets={setTargets}
            onScan={path => triggerScan(path)}
            onScanGroup={scope => triggerScan(undefined, scope, true)}
            onToggleExpand={toggleExpand} onReveal={path => void run(() => api.revealStorage(path))}
            onTopic={onTopic} onWorks={onWorks} onPlugins={onPlugins}
          />
        ))}
        {!rows.length && (query || only || (group && group !== "worktrees")) && <div className="storage-line"><small>{L("没有匹配的项目", "No matches")}</small>
          <button className="storage-link" onClick={() => { if (query) setQuery(""); else { setGroup(""); setOnly(!unverified && only === true && reviewCount ? "review" : false); } }}>
            {query ? L("清除搜索", "Clear search") : !unverified && only === true && reviewCount ? L("查看需确认的 " + reviewCount + " 项", "Review " + reviewCount) : L("查看全部", "View all")}
          </button></div>}
      </>}
    </div>
    </CleanupContext.Provider>
  </>;
}
