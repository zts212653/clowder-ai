import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw, X } from "lucide-react";
import {
  ApiError,
  api,
  isAgentReady,
  subscribeGlobalEvents,
  type Agent,
  type Project,
  type StorageEntry,
  type StorageScanScope,
  type StorageSnapshot,
} from "../lib/api";
import { formatLocaleTag, useI18n } from "../lib/i18n";
import {
  activeCleanableStorageCount,
  aggregateStorage,
  applyStorageScanEvent,
  buildCleanupReceipt,
  cleanupReason,
  groupSize,
  isCleanableEntry,
  isEntryCached,
  isReviewEntry,
  isStorageErrorVisible,
  selectionKey,
  shellCleanupCounts,
  sortStorageRows,
  storageCategoryKey,
  storageErrorKey,
  storageReviewTopic,
  storageRows,
  storageSelection,
  storageSize as size,
  storageUpdate,
  type StorageCategoryKey,
  type StorageSortKey,
} from "../lib/storage";
import { FolderPickerPopover } from "../ui/FolderPickerPopover";
import { SettingsHeader } from "../ui/SettingsHeader";
import { WorkingIndicator } from "../ui/WorkingIndicator";
import { StorageBrowser } from "./StorageBrowser";
import { CleanupBar, CleanupContext } from "./StorageCleanup";
import { StorageCleanupDialog } from "./StorageCleanupDialog";
import {
  ScanProgress,
  StorageDriveIcon,
  StorageHeaderScanStatus,
  StorageSummaryCard,
  scanScopeLabel,
  type BilingualFn,
  type StorageGroupInfo,
} from "./StorageSummary";
import "./StorageSettingsTab.css";
import "./StorageBrowser.css";
import "./StorageCleanup.css";

type StorageOperation = "running" | "cleaning" | undefined;

const CATEGORY_COLORS: Record<StorageCategoryKey, string> = {
  worktrees: "#36a28d",
  cli: "#6896e0",
  clowder: "#eb9857",
  build: "#9988c8",
};

function buildStorageCopy(L: BilingualFn) {
  const labels: Record<string, string> = {
    memory: L("长期记忆", "Long-term memory"),
    config: L("配置文件", "Configuration files"),
    desktop_webview: L("桌面浏览器缓存", "Desktop browser cache"),
    quick_browser: L("随手看网页数据", "Quick Browser data"),
    database: L("主数据库", "Main database"),
    commons: L("共享协作库", "Shared database"),
    attachments: L("话题附件", "Attachments"),
    visuals: L("交互页与媒体", "Interactive pages and media"),
    works: L("作品快照", "Work snapshots"),
    library: L("资源库", "Library"),
    backups: L("资源库备份", "Library backups"),
    accounts: L("账号与隔离配置", "Accounts and profiles"),
    companion: L("伙伴与活记忆", "Companion and memory"),
    plugins: L("外部插件", "Plugins"),
    log: L("运行日志", "Current log"),
    logs: L("轮转旧日志", "Rotated logs"),
    sessions: L("Pi 会话", "Pi sessions"),
    browser: L("浏览器扩展", "Browser extension"),
    bridge: L("DSH 桥接缓存", "DSH bridge cache"),
    other: L("其他数据", "Other data"),
    empty_dir: L("空目录", "Empty folder"),
    link_shell: L("链接空壳", "Link shell"),
    deps_residue: L("依赖残留", "Dependency residue"),
    untracked: L("未登记目录", "Unregistered"),
  };
  const lifecycle: Record<string, string> = {
    locked: L("Git 已锁定", "Locked by Git"),
    check_failed: L("无法核实状态", "Could not verify status"),
    working: L("使用中", "Active"),
    main: L("主仓库", "Main"),
    pending: L("有改动或未合并", "Changed or unmerged"),
    merged: L("已合并", "Merged"),
    no_commits: L("无提交", "No commits"),
  };
  const reasons: Record<string, string> = {
    ...lifecycle,
    cleaning_busy: L("已有清理任务在进行。", "Cleanup already running."),
    scanning_busy: L("正在扫描，请稍后再清理。", "Scan in progress."),
    stale_target: L("此项已变化，请重新扫描。", "Item changed. Rescan to check."),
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
  const [cleanup, setCleanup] = useState<StorageSnapshot["cleanup"]>();
  const revision = useRef(0);

  const refresh = useCallback(async (reportError = true) => {
    const request = ++revision.current;
    try {
      const next = await api.storageSnapshot();
      if (request === revision.current) {
        setCleanup(next.cleanup);
        setSnapshot(prev => storageUpdate(prev, next));
      }
    } catch (err) {
      if (request === revision.current) {
        setCleanup(undefined);
        if (reportError) setError(String(err));
      }
    }
  }, [setError]);

  useEffect(() => {
    const unsubscribe = subscribeGlobalEvents({
      onReconnect: () => void refresh(),
      onStorageScanUpdated: next => {
        setCleanup(next.cleanup);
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
      if (request === revision.current) {
        setCleanup(next.cleanup);
        setSnapshot(prev => storageUpdate(prev, next));
      }
    }).catch(err => {
      if (request === revision.current) setError(String(err));
    });
    return () => {
      revision.current++;
      unsubscribe();
    };
  }, [refresh, setError]);

  return { snapshot, progress, refresh, cleanup };
}

function useStorageActions(
  reasons: Record<string, string>,
  refresh: (reportError?: boolean) => Promise<void>,
  setError: (err: string | null) => void,
) {
  const [operation, setOperation] = useState<StorageOperation>();
  const [targets, setTargets] = useState<StorageEntry[]>([]);
  const [receipt, setReceipt] = useState<ReturnType<typeof buildCleanupReceipt>>();
  const dialog = useRef<HTMLDialogElement>(null);
  const target = targets[0];
  const failures = new Map(receipt?.skipped.filter(r => !r.dismissed).map(r => [r.path, r]));

  useEffect(() => {
    if (target) dialog.current?.showModal();
  }, [target]);

  async function run(fn: () => Promise<unknown>, action: "running" | "cleaning" = "running") {
    setOperation(action);
    setError("");
    try {
      await fn();
    } catch (err) {
      setError(String(err));
    } finally {
      setOperation(undefined);
    }
  }

  function scan(priorityPath?: string, scope?: StorageScanScope, full?: boolean) {
    void run(async () => {
      await api.scanStorage(priorityPath, undefined, scope, full);
      setReceipt(undefined);
      await refresh();
    });
  }

  function clean(confirmed: boolean) {
    if (!target || operation) return;
    setReceipt(undefined);
    dialog.current?.close();
    void run(async () => {
      try {
        const result = await api.cleanWorktrees(targets, confirmed);
        setReceipt(buildCleanupReceipt(targets, result.results ?? [], result.freeDelta));
      } catch (err) {
        setError(err instanceof ApiError && err.status ? reasons[cleanupReason(err.code)] : null);
      } finally {
        await refresh(false);
      }
    }, "cleaning");
  }

  function dismiss(path?: string) {
    setReceipt(path && receipt
      ? { ...receipt, skipped: receipt.skipped.map(r => r.path === path ? { ...r, dismissed: true } : r) }
      : undefined);
  }

  return { operation, targets, setTargets, receipt, dialog, failures, dismiss, run, scan, clean };
}

function StorageNotices({
  snapshot,
  hasSummary,
  scanning,
  busy,
  showErrorBanner,
  progress,
  L,
  onScan,
  onCancelScan,
  onDismissError,
}: {
  snapshot: StorageSnapshot | undefined;
  hasSummary: boolean;
  scanning: boolean;
  busy: boolean;
  showErrorBanner: boolean;
  progress: React.RefObject<((next: StorageSnapshot) => void) | null>;
  L: BilingualFn;
  onScan: () => void;
  onCancelScan: () => void;
  onDismissError: () => void;
}) {
  return (
    <>
      {snapshot?.error && !hasSummary && (
        <div className="storage-alert-card" role="alert">
          <span>{L("操作失败", "Operation failed")} · {snapshot.error}</span>
        </div>
      )}
      {snapshot?.status === "canceled" && !hasSummary && (
        <small className="storage-muted-note">{L("已取消扫描", "Scan canceled")}</small>
      )}
      {scanning && snapshot && !hasSummary && (
        <div className="storage-initial-scan" role="status">
          <WorkingIndicator size={15} />
          <strong>{scanScopeLabel(snapshot.scan?.scope, snapshot.scan?.current, snapshot.scan?.full, L)}</strong>
          <ScanProgress snapshot={snapshot} update={progress} />
          <button type="button" className="btn btn-sm" disabled={busy} onClick={onCancelScan}>
            {L("取消扫描", "Cancel scan")}
          </button>
        </div>
      )}
      {snapshot?.cached && !scanning && snapshot.status === "canceled" && (
        <div className="storage-notice-card" role="status">
          <span>{L("当前展示上次扫描的本地缓存，清理与打开文件夹前需重新扫描核验", "Showing local cache from the last scan. Rescan to verify before cleaning or opening folders.")}</span>
          <button type="button" className="btn primary btn-sm" disabled={busy} onClick={onScan}>
            {L("立即扫描核验", "Rescan to verify")}
          </button>
        </div>
      )}
      {showErrorBanner && snapshot && (
        <div className="storage-error-inline" role="alert">
          <span>{L("后台刷新失败，当前保留上次扫描结果", "Refresh failed. Showing the previous scan result.")}{snapshot.error ? ` · ${snapshot.error}` : ""}</span>
          <div className="storage-error-actions">
            <button type="button" className="storage-link" disabled={busy} onClick={onScan}>{L("重试", "Retry")}</button>
            <button type="button" className="icon-btn" aria-label={L("关闭提示", "Dismiss")} onClick={onDismissError}><X size={14} /></button>
          </div>
        </div>
      )}
      {snapshot?.worktreeCheckFailed && (
        <div className="storage-alert-card" role="alert">
          <span>{L("部分项目或 Git 仓库无法读取，工作树清单可能不完整。", "Some projects or Git repositories could not be read. The worktree list may be incomplete.")}</span>
          <button type="button" className="storage-link" disabled={busy} onClick={onScan}>{L("重新扫描", "Rescan")}</button>
        </div>
      )}
      {!!snapshot?.unreadableCount && (
        <div className="storage-alert-card" role="alert">
          <span>{L("无法读取的项目", "Unreadable items")} · {snapshot.unreadableCount}</span>
        </div>
      )}
    </>
  );
}

function buildStorageViewModel({
  snapshot,
  failures,
  labels,
  selected,
  group,
  query,
  only,
  sortOrder,
  sortDesc,
  L,
}: {
  snapshot: StorageSnapshot | undefined;
  failures: Map<string, unknown>;
  labels: Record<string, string>;
  selected: Set<string>;
  group: string;
  query: string;
  only: boolean | "review";
  sortOrder: StorageSortKey;
  sortDesc: boolean;
  L: BilingualFn;
}) {
  const entries = aggregateStorage(snapshot?.entries ?? []).map(e => ({
    ...e,
    cleanKind: failures.has(e.path) ? "" : e.cleanKind,
    name: e.orphan || e.cleanKind === "orphan_topic_dir"
      ? (e.category === "works" ? L("已删除作品的遗留目录", "Deleted work files") : L("已删除话题的遗留目录", "Deleted topic files"))
      : e.group === "clowder" && e.name
        ? `${labels[e.category] || e.category} · ${e.name}`
        : e.name || labels[e.category] || e.category,
  }));

  const groups: StorageGroupInfo[] = ([
    { value: "worktrees" as const, label: L("项目工位", "Worktrees"), color: CATEGORY_COLORS.worktrees },
    { value: "cli" as const, label: L("CLI 目录", "CLI folders"), color: CATEGORY_COLORS.cli },
    { value: "clowder" as const, label: L("猫咖数据", "Clowder"), color: CATEGORY_COLORS.clowder },
    { value: "build" as const, label: L("构建缓存", "Build caches"), color: CATEGORY_COLORS.build },
  ]).map(g => {
    const items = entries.filter(e => storageCategoryKey(e) === g.value);
    const bytes = items.reduce((sum, e) => sum + e.bytes, 0);
    return {
      ...g,
      bytes,
      count: items.length,
      display: snapshot?.status === "scanning" && !items.length && !snapshot.groups?.[g.value]?.scannedAt
        ? L("待统计", "Pending")
        : groupSize(items, bytes, L("未统计", "Unknown")),
    };
  });

  const sumBytes = (items: StorageEntry[]) => items.reduce((total, e) => total + e.bytes, 0);
  const recommended = entries.filter(e => isCleanableEntry(e, snapshot));
  const review = entries.filter(e => isReviewEntry(e, snapshot));
  const picked = entries.filter(e => selected.has(selectionKey(e)) && e.cleanKind && !isEntryCached(e, snapshot));
  const sortedRows = sortStorageRows(storageRows(entries, group, query, only, snapshot), sortOrder, sortDesc, formatLocaleTag());
  const visibleRecommended = sortedRows.filter(e => isCleanableEntry(e, snapshot));
  const cliEntries = entries.filter(e => e.group === "cli");

  return {
    entries,
    groups,
    groupByKey: new Map(groups.map(g => [g.value, g])),
    activeCleanableCount: activeCleanableStorageCount(entries, snapshot),
    recommended,
    recommendedBytes: sumBytes(recommended),
    review,
    reviewCount: review.length,
    reviewBytes: sumBytes(review),
    shellCounts: shellCleanupCounts(entries, snapshot),
    cleanBytes: entries.reduce((total, e) => total + (e.cleanKind && !isEntryCached(e, snapshot) ? e.bytes : 0), 0),
    picked,
    pickedBytes: sumBytes(picked),
    outside: storageSelection(picked, sortedRows),
    pickedReviewCount: picked.filter(e => isReviewEntry(e, snapshot)).length,
    sortedRows,
    visibleRecommended,
    allVisibleRecSelected: visibleRecommended.length > 0 && visibleRecommended.every(e => selected.has(selectionKey(e))),
    allCliUnmeasured: cliEntries.length > 0 && cliEntries.every(e => e.sizeState === "unmeasured"),
  };
}

function StorageCart({ vm, showPicked, busy, scanning, toggle, clearSelection, review }: {
  vm: ReturnType<typeof buildStorageViewModel>;
  showPicked: boolean;
  busy: boolean;
  scanning: boolean;
  toggle: () => void;
  clearSelection: () => void;
  review: () => void;
}) {
  const { L } = useI18n();
  if (!vm.picked.length) return null;
  return (
    <footer className="storage-cart">
      <span className="storage-cart-summary">
        <b>{L(`已选 ${vm.picked.length} 项 · ${size(vm.pickedBytes)}`, `${vm.picked.length} selected · ${size(vm.pickedBytes)}`)}</b>
        {vm.pickedReviewCount > 0 && <em>{L(`含 ${vm.pickedReviewCount} 项需确认`, `${vm.pickedReviewCount} need review`)}</em>}
        {!showPicked && vm.outside.hidden.length > 0 && (
          <em>{L(`筛选外还有 ${vm.outside.hidden.length} 项 · ${size(vm.outside.bytes)}`, `${vm.outside.hidden.length} hidden · ${size(vm.outside.bytes)}`)}</em>
        )}
      </span>
      <button type="button" className="btn btn-sm" aria-pressed={showPicked} onClick={toggle}>
        {showPicked ? L("返回筛选", "Back to filters") : L("仅看已选", "Show selected")}
      </button>
      <button type="button" className="btn btn-sm ghost" onClick={clearSelection}>{L("清空", "Clear")}</button>
      <button type="button" className="btn btn-sm primary" disabled={busy} onClick={review}>
        {scanning ? L("停止扫描并保留选择", "Stop scan & keep") : L("核对清单", "Review & clean")}
      </button>
    </footer>
  );
}

interface Props {
  projects: Project[];
  onAnalyze: (input: { agentId: string; title: string; prompt: string; projectIds: string[] }) => Promise<{ id: string }>;
  onMembers: () => void;
  agents: Agent[];
  onRegisterProject: (path: string) => Promise<unknown>;
  onClose: () => void;
  onWorks: () => void;
  onPlugins: () => void;
  onTopic: (id: string) => void;
}

export function StorageSettingsTab({
  projects,
  onAnalyze,
  onMembers,
  agents,
  onRegisterProject,
  onClose,
  onWorks,
  onPlugins,
  onTopic,
}: Props) {
  const { L, t } = useI18n();
  const [pickedOnly, setPickedOnly] = useState(false);
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("");
  const [only, setOnly] = useState<boolean | "review">(false);
  const [sortOrder, setSortOrder] = useState<StorageSortKey>("bytes");
  const [sortDesc, setSortDesc] = useState(true);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState(new Set<string>());
  const [error, setError] = useState<string | null>("");
  const [dismissedError, setDismissedError] = useState("");
  const [picking, setPicking] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  const { labels, reasons, warnings } = buildStorageCopy(L);
  const { snapshot, progress, refresh, cleanup } = useStorageSnapshot(setError);
  const { operation, targets, setTargets, receipt, dialog, failures, dismiss, run, scan, clean } =
    useStorageActions(reasons, refresh, setError);
  const busy = !!operation || !!cleanup;
  const scanning = snapshot?.status === "scanning";
  const cached = Boolean(snapshot?.cached);

  const vm = buildStorageViewModel({ snapshot, failures, labels, selected, group, query, only, sortOrder, sortDesc, L });
  const showPicked = pickedOnly && vm.picked.length > 0;
  useEffect(() => {
    if (!vm.picked.length) setPickedOnly(false);
  }, [vm.picked.length]);
  const agent = agents.find(a => isAgentReady(a));

  const select = (items: StorageEntry[], checked: boolean) => setSelected(prev => {
    const next = new Set(prev);
    for (const e of items) {
      if (checked) next.add(selectionKey(e));
      else next.delete(selectionKey(e));
    }
    return next;
  });
  const clearSelection = () => { setPickedOnly(false); setSelected(new Set()); setSelecting(false); };

  const hasResults = Boolean(snapshot && (snapshot.status === "done" || snapshot.scannedAt || vm.entries.length > 0));
  const hasSummary = Boolean(snapshot && (snapshot.status === "done" || snapshot.scannedAt || (!scanning && vm.entries.length > 0)));
  const errKey = storageErrorKey(snapshot);
  const showErrorBanner = isStorageErrorVisible(hasSummary, snapshot, dismissedError);
  const showRescan = !(cached && snapshot?.status === "canceled");
  const canAnalyze = Boolean(agent && vm.reviewCount > 0 && snapshot?.status === "done" && snapshot.scannedAt && !snapshot.cached);

  const scrollTop = () => bodyRef.current?.scrollTo(0, 0);
  const triggerScan = (priorityPath?: string, scope?: StorageScanScope, full?: boolean) => {
    clearSelection(); setDismissedError(""); scan(priorityPath, scope, full);
  };
  const scanUntracked = () => { setQuery(""); setGroup("worktrees"); setOnly(false); triggerScan(undefined, "untracked", true); scrollTop(); };
  const handleSelectFilter = (next: boolean | "review") => { setPickedOnly(false); setGroup(""); setOnly(next); setQuery(""); scrollTop(); };
  const handleSelectGroup = (next: string) => { setPickedOnly(false); setOnly(false); setGroup(next); setQuery(""); scrollTop(); };
  const handleToggleSort = (key: StorageSortKey) => {
    if (sortOrder === key) setSortDesc(d => !d);
    else { setSortOrder(key); setSortDesc(key !== "name"); }
    scrollTop();
  };
  const handleQuickSelectRecommended = () => {
    setPickedOnly(false); setGroup(""); setOnly(true); setQuery(""); setSelecting(true);
    setSelected(new Set(vm.recommended.map(selectionKey))); scrollTop();
  };
  const locate = (path: string) => {
    setPickedOnly(false); setOnly(false); setGroup(""); setQuery("");
    requestAnimationFrame(() => document.querySelector('[data-storage-path="' + CSS.escape(path) + '"]')?.scrollIntoView({ block: "center" }));
  };
  const toggleExpand = (path: string) => setExpanded(prev => prev.includes(path) ? prev.filter(p => p !== path) : [...prev, path]);
  const analyze = () => void run(async () => {
    if (!agent || !snapshot?.scannedAt) return;
    const topic = await onAnalyze({ agentId: agent.id, ...storageReviewTopic(snapshot.scannedAt, vm.review, projects, L) });
    onTopic(topic.id);
  });
  const cancelScan = () => void run(async () => { await api.cancelStorage(); await refresh(); });

  return (
    <div className="storage-pane">
      <SettingsHeader
        title={t("settings.tab.storage")}
        onClose={onClose}
        actions={
          <StorageHeaderScanStatus
            snapshot={snapshot} hasSummary={hasSummary} scanning={scanning} busy={busy}
            showRescan={showRescan && !snapshot?.worktreeCheckFailed && !showErrorBanner}
            progress={progress} L={L} onScan={() => triggerScan()} onCancelScan={cancelScan}
          />
        }
      />

      {error !== "" && (
        <div className="storage-error" role="alert">
          {error === null ? (
            <>
              <span>{L("未收到清理结果，请重新扫描确认", "Cleanup result not received; rescan to verify")}</span>
              <button type="button" className="storage-link" disabled={busy} onClick={() => triggerScan()}>{L("重新扫描", "Rescan")}</button>
            </>
          ) : <span>{L("操作失败", "Operation failed")} · {error}</span>}
          <button type="button" className="icon-btn" aria-label={t("common.close")} onClick={() => setError("")}><X size={14} /></button>
        </div>
      )}

      {picking && (
        <div className="storage-picker">
          <FolderPickerPopover
            projects={[]} selectedPaths={[]} onSelectProject={() => setPicking(false)}
            onSelectPath={async path => { await onRegisterProject(path); triggerScan(); }} onClose={() => setPicking(false)}
          />
        </div>
      )}

      <StorageCleanupDialog
        key={targets[0]?.path} dialog={dialog} targets={targets} warnings={warnings} busy={busy} L={L}
        onClose={() => setTargets([])} onConfirm={confirmed => { clearSelection(); clean(confirmed); }}
      />

      <CleanupContext.Provider value={{ selected, select, progress: cleanup, failures, dismiss, scan: () => triggerScan(), scanUntracked, error: setError }}>
        <div className="settings-body storage-body" ref={bodyRef}>
          <CleanupBar receipt={receipt} busy={busy || scanning} onLocate={locate} />
          <StorageNotices
            snapshot={snapshot} hasSummary={hasSummary} scanning={scanning} busy={busy}
            showErrorBanner={showErrorBanner} progress={progress} L={L}
            onScan={() => triggerScan()} onCancelScan={cancelScan} onDismissError={() => setDismissedError(errKey)}
          />

          {!hasResults ? (
            scanning ? null : (
              <div className="storage-empty">
                <StorageDriveIcon />
                <strong>{L("查看本机存储占用", "Check local storage")}</strong>
                <small>{L("扫描构建缓存、项目工位、猫咖数据和 CLI 本地目录。扫描不会删除文件。", "Scan build caches, worktrees, Clowder and CLI folders. Scanning never deletes files.")}</small>
                <button type="button" className="btn primary" disabled={busy} onClick={() => triggerScan()}>
                  <RefreshCw size={14} />{L("扫描占用", "Scan storage")}
                </button>
              </div>
            )
          ) : (
            <>
              {!showPicked && hasSummary && snapshot && (
                <StorageSummaryCard
                  snapshot={{ ...snapshot, cleanBytes: vm.cleanBytes }} groups={vm.groups} group={group} only={only}
                  scanning={scanning} busy={busy} recommendedCount={vm.activeCleanableCount}
                  recommendedBytes={vm.recommendedBytes} shellCounts={vm.shellCounts}
                  reviewCount={vm.reviewCount} reviewBytes={vm.reviewBytes}
                  hasReadyAgent={Boolean(agent)} canAnalyze={canAnalyze} L={L}
                  onSelectGroup={handleSelectGroup}
                  onToggleFilter={target => handleSelectFilter(only === target ? false : target)}
                  onSelectRecommended={handleQuickSelectRecommended} onAnalyze={analyze} onMembers={onMembers}
                />
              )}

              <StorageBrowser
                snapshot={snapshot} groups={vm.groups} groupByKey={vm.groupByKey}
                totalCount={vm.entries.length} recommendedCount={vm.activeCleanableCount} reviewCount={vm.reviewCount}
                worktreeCount={vm.groupByKey.get("worktrees")?.count ?? 0} allCliUnmeasured={vm.allCliUnmeasured}
                hasProjects={projects.length > 0} group={group} only={only} query={query}
                sortOrder={sortOrder} sortDesc={sortDesc} selecting={selecting} selected={selected}
                expanded={expanded}
                selectionView={showPicked ? {
                  hidden: new Set(vm.outside.hidden.map(selectionKey)),
                  uncheckHidden: () => select(vm.outside.hidden, false),
                } : undefined}
                sortedRows={showPicked ? sortStorageRows(vm.picked, sortOrder, sortDesc, formatLocaleTag()) : vm.sortedRows}
                visibleRecommended={vm.visibleRecommended}
                allVisibleRecSelected={vm.allVisibleRecSelected} agents={agents} scanning={scanning} busy={busy}
                reasons={reasons} labels={labels} warnings={warnings} defaultColor={CATEGORY_COLORS.worktrees} L={L}
                onSelectFilter={handleSelectFilter} onSelectGroup={handleSelectGroup}
                onChangeQuery={val => { setQuery(val); scrollTop(); }} onToggleSort={handleToggleSort}
                onToggleSelecting={() => (selecting ? clearSelection() : setSelecting(true))}
                onToggleVisibleRecommended={() => { setSelecting(true); select(vm.visibleRecommended, !vm.allVisibleRecSelected); }}
                onToggleExpand={toggleExpand} onToggleSelect={(entry, checked) => {
                  if (!checked && showPicked && vm.picked.length === 1) { setPickedOnly(false); scrollTop(); }
                  select([entry], checked);
                }}
                onScanGroup={scope => triggerScan(undefined, scope, true)} onScanUntracked={scanUntracked}
                onPrioritize={path => triggerScan(path)} onReveal={path => void run(() => api.revealStorage(path))}
                onClean={entry => setTargets([entry])} onPickProject={() => setPicking(true)}
                onTopic={onTopic} onWorks={onWorks} onPlugins={onPlugins}
              />
            </>
          )}
        </div>
      </CleanupContext.Provider>

      <StorageCart vm={vm} busy={busy} scanning={scanning} showPicked={showPicked} clearSelection={clearSelection}
        toggle={() => { setPickedOnly(!showPicked); scrollTop(); }} review={scanning ? cancelScan : () => setTargets(vm.picked)} />
    </div>
  );
}
