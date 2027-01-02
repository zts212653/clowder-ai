import { useState } from "react";
import { Boxes, ChevronRight, Database, FolderGit2, FolderOpen, Terminal } from "lucide-react";
import type { Agent, StorageEntry } from "../lib/api";
import { formatLocaleTag } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";
import {
  canPrioritize,
  canRevealStorage,
  needsConfirmation,
  storageCategoryKey,
  storageDisplayParts,
  storageEntryTier,
  storageSize as size,
  worktreeLabel,
  type StorageCategoryKey,
} from "../lib/storage";
import { AgentAvatar, AVATAR_SIZE } from "../ui/AgentAvatar";
import { Checkbox } from "../ui/Checkbox";
import { CleanupFailure, useCleanupRow, type Failure } from "./StorageCleanup";
import { WorktreePaths } from "./StorageCleanupDialog";
import { formatRelativeTime, type BilingualFn } from "./StorageSummary";

const CATEGORY_ICON_CLASS: Record<StorageCategoryKey, string> = {
  worktrees: "is-cat-worktrees",
  clowder: "is-cat-clowder",
  cli: "is-cat-cli",
  build: "is-cat-build",
};

const GROUP_ICONS = {
  worktrees: FolderGit2,
  untracked: FolderOpen,
  clowder: Database,
  cli: Terminal,
  build: Boxes,
} as const;

function shortStatusFact(
  e: StorageEntry,
  reasons: Record<string, string>,
  labels: Record<string, string>,
  L: BilingualFn,
): string {
  if (e.detached) return L("分离 HEAD", "Detached HEAD");
  if (e.pr?.state === "OPEN") {
    return e.lifecycle === "dirty" && e.worktreeStatus?.count
      ? L(`${e.worktreeStatus.count} 项改动 · 进行中 #${e.pr.number}`, `${e.worktreeStatus.count} changes · Open #${e.pr.number}`)
      : L(`进行中 #${e.pr.number}`, `Open #${e.pr.number}`);
  }
  if (e.lifecycle === "dirty") {
    return e.worktreeStatus?.count
      ? L(`${e.worktreeStatus.count} 项改动`, `${e.worktreeStatus.count} changes`)
      : L("有未提交改动", "Uncommitted changes");
  }
  if (e.lifecycle === "unmerged") {
    return e.pr?.state === "MERGED"
      ? L(`已合入 #${e.pr.number} · 主线未核实`, `Merged #${e.pr.number} · Unverified`)
      : L("未合并", "Unmerged");
  }
  if (e.lifecycle === "merged") {
    if (e.worktreeStatus?.ignored?.length) return L("含忽略文件", "Has ignored files");
    return worktreeLabel(e, reasons.merged, L);
  }
  if (e.group === "build") {
    if (e.cleanKind === "go_cache") return L("闲置缓存", "Idle cache");
    if (e.cleanKind) return L("近期使用", "Recently used");
    return L("只读", "Read only");
  }
  if (e.group === "untracked") return labels[e.category] || labels.untracked;
  if (e.lifecycle && reasons[e.lifecycle]) return reasons[e.lifecycle];
  return L("只读", "Read only");
}

function detailExplanation(
  e: StorageEntry,
  warnings: Record<string, string>,
  reasons: Record<string, string>,
  L: BilingualFn,
): string {
  if (e.detached) {
    const count = e.unreferenced ? L(`（无引用提交 ${e.unreferenced}）`, ` (${e.unreferenced} unreferenced commits)`) : "";
    return L("工位处于分离 HEAD 状态，移除后独有提交可能失去引用", "Detached HEAD worktree; unique commits may lose references after removal") + count + L("。", ".");
  }
  if (e.lifecycle === "dirty") {
    const prPrefix = e.pr?.state === "OPEN" ? L(`PR #${e.pr.number} 仍在进行中。`, `PR #${e.pr.number} is still open. `) : "";
    const count = e.worktreeStatus?.count;
    return prPrefix + (count
      ? L(`移除工位会永久删除 ${count} 项未提交改动，并保留本地分支。`, `Removing this worktree permanently deletes ${count} uncommitted change(s) and keeps the local branch.`)
      : L("移除工位会永久删除未提交改动，并保留本地分支。", "Removing this worktree permanently deletes uncommitted changes and keeps the local branch."));
  }
  if (e.lifecycle === "unmerged") {
    const prPrefix = e.pr?.state === "OPEN" ? L(`PR #${e.pr.number} 仍在进行中。`, `PR #${e.pr.number} is still open. `) : "";
    return prPrefix + L("分支尚未合并，移除工位会保留本地分支。", "Branch is not merged; removing the worktree keeps the local branch.");
  }
  if (e.lifecycle === "no_commits") {
    return L("工位没有提交过，清理时将复核后尝试删除对应本地分支。", "Worktree has no commits; cleanup will verify and try to remove its local branch.");
  }
  if (e.lifecycle === "merged" || e.cleanKind === "merged_worktree") {
    return L("工位已合并，清理时将复核后尝试删除对应本地分支。", "Worktree is merged; cleanup will verify and try to remove the merged local branch.");
  }
  if (e.group === "build") {
    if (e.cleanKind === "go_cache") return L("闲置超过一天的构建缓存，清理后下次编译会按需重建。", "Build cache idle for over 24h; rebuilt automatically on next compile.");
    if (e.cleanKind) return L("多个项目可能共用此缓存，清理后首次编译会变慢。", "Shared or recently used cache; the next build will take longer.");
  }
  if (e.cleanKind && warnings[e.cleanKind]) return warnings[e.cleanKind];
  if (e.cleanKind === "untracked_directory") {
    return L("未登记为 Git 工位，清理会永久删除整个目录及其全部内容。", "Unregistered directory; cleanup permanently deletes the folder and all contents.");
  }
  if (e.lifecycle === "main") return L("主仓库受保护，无法在这里移除。", "Main repository is protected and cannot be removed here.");
  if (e.lifecycle === "working") return L("工位正在使用中，暂时无法清理。", "Worktree is currently active and cannot be cleaned.");
  if (e.lifecycle && reasons[e.lifecycle]) return reasons[e.lifecycle];
  if (e.group === "cli") return L("可能包含会话历史和凭证，仅统计占用。", "May contain session history and credentials; read only.");
  return L("此目录仅展示占用情况。", "Read-only entry shown for storage accounting.");
}

function StorageEntryDetail({
  entry: e,
  fullTitle,
  groupColor,
  groupLabel,
  agents,
  scanning,
  cached,
  busy,
  activeLabel,
  failure,
  showRiskTone,
  revealLabel,
  reasons,
  warnings,
  L,
  onReveal,
  onPrioritize,
  onClean,
  onTopic,
  onWorks,
  onPlugins,
}: {
  entry: StorageEntry;
  fullTitle: string;
  groupColor: string;
  groupLabel: string;
  agents: Agent[];
  scanning: boolean;
  cached: boolean;
  busy: boolean;
  activeLabel: string;
  failure?: Failure;
  showRiskTone: boolean;
  revealLabel: string;
  reasons: Record<string, string>;
  warnings: Record<string, string>;
  L: BilingualFn;
  onReveal: () => void;
  onPrioritize: () => void;
  onClean: () => void;
  onTopic: (id: string) => void;
  onWorks: () => void;
  onPlugins: () => void;
}) {
  const localeTag = formatLocaleTag();
  const modFull = e.modTime ? new Date(e.modTime).toLocaleString(localeTag, { hour12: false }) : "";
  const activeAgents = agents.filter(a => e.agentIds?.includes(a.id));
  const unmeasuredCLI = e.group === "cli" && e.sizeState === "unmeasured";
  const revealDisabled = busy || cached || unmeasuredCLI || !!activeLabel || failure?.pathExists === false || !canRevealStorage(e, cached);
  const revealTitle = unmeasuredCLI
    ? L("CLI 目录尚未统计，请先扫描此类", "CLI folder not measured yet")
    : cached
      ? L("重启后需重新扫描核验才能打开文件夹", "Rescan to verify before opening folder")
      : revealLabel;
  const canClean = Boolean(e.cleanKind) && !cached;
  const showLockedClean = Boolean(e.cleanKind) && (cached || scanning);
  const isShell = e.cleanKind === "untracked_shell";
  const cleanBtnLabel = needsConfirmation(e)
    ? L("核对并清理", "Review & clean")
    : isShell
      ? L("移除空壳", "Remove shell")
      : L("清理此项", "Clean item");
  const [showAllChildren, setShowAllChildren] = useState(false);
  const children = e.topChildren ?? [];
  const visibleChildren = showAllChildren || children.length <= 5 ? children : children.slice(0, 5);
  const hiddenChildrenCount = children.length - visibleChildren.length;
  const ignored = e.worktreeStatus?.ignored ?? [];

  return (
    <div className="storage-details">
      <b className="storage-full-title">{fullTitle}</b>

      <div className="storage-location">
        <FolderOpen size={15} className="storage-location-ico" />
        <span className="storage-path-text">{e.path}</span>
        <span className="storage-location-actions">
          {!relayClient.isRemoteMode() && (
            <button type="button" className="storage-link" title={revealTitle} disabled={revealDisabled} onClick={onReveal}>
              {revealLabel}
            </button>
          )}
          {!scanning && !cached && canPrioritize(e) && (
            <button type="button" className="storage-link" disabled={busy} onClick={onPrioritize}>
              {L("优先统计", "Prioritize")}
            </button>
          )}
        </span>
      </div>

      <div className="storage-detail-meta">
        <span>{groupLabel}</span>
        <span>{e.files.toLocaleString(localeTag)} {L("个文件", "files")}</span>
        {!!e.skippedCount && <span>{L("跳过", "Skipped")} {e.skippedCount}</span>}
        {!!e.unreadableCount && <span>{L("无法读取", "Unreadable")} {e.unreadableCount}</span>}
        {modFull && <span>{modFull} {L("修改", "modified")}</span>}
        {activeAgents.length === 0 && e.topicId && (
          <button type="button" className="storage-link" onClick={() => onTopic(e.topicId)}>
            {L("前往话题", "Open topic")}
          </button>
        )}
      </div>

      {activeAgents.length > 0 && (
        <div className="storage-detail-agents">
          {activeAgents.map(a => <AgentAvatar key={a.id} agent={a} size={AVATAR_SIZE.compact} />)}
          {e.topicId && (
            <button type="button" className="storage-link" onClick={() => onTopic(e.topicId)}>
              {L("前往话题", "Open topic")}
            </button>
          )}
        </div>
      )}

      {children.length > 0 && (
        <div className="storage-pieces">
          {visibleChildren.map(c => {
            const ratio = e.bytes > 0 && c.sizeState !== "unmeasured"
              ? Math.max(0, Math.min(100, (c.bytes / e.bytes) * 100))
              : 0;
            const childSize = c.sizeState === "unmeasured"
              ? L("未统计", "Unknown")
              : (c.sizeState === "partial" ? "≥ " : "") + size(c.bytes);
            return (
              <div className="storage-piece" key={c.name || "__other"}>
                <span className="storage-piece-name" title={c.name || L("其他", "Other")}>
                  {c.name || L("其他", "Other")}
                </span>
                <div className="storage-piece-track" aria-hidden="true">
                  <i style={{ width: `${ratio}%`, background: groupColor }} />
                </div>
                <span className="storage-piece-size">{childSize}</span>
              </div>
            );
          })}
          {hiddenChildrenCount > 0 && (
            <button
              type="button"
              className="storage-link storage-pieces-more"
              onClick={() => setShowAllChildren(true)}
            >
              {L(`展开其余 ${hiddenChildrenCount} 项`, `Show ${hiddenChildrenCount} more`)}
            </button>
          )}
        </div>
      )}

      {!!e.worktreeStatus?.count && <WorktreePaths status={e.worktreeStatus} L={L} hideIgnored />}

      <div className="storage-detail-bottom">
        <div className={`storage-risk-text${showRiskTone ? " is-warn" : ""}`}>
          <span>{detailExplanation(e, warnings, reasons, L)}</span>
          {ignored.length > 0 && (
            <span className="storage-ignored">
              {L("将一并删除 Git 忽略项", "Will also delete Git-ignored items")}{" "}
              {ignored.map(item => <code key={item}>{item}</code>)}
            </span>
          )}
        </div>

        <div className="storage-detail-actions">
          {e.category === "works" && (
            <button type="button" className="btn btn-sm" onClick={onWorks}>{L("前往作品库", "Open works")}</button>
          )}
          {e.category === "plugins" && (
            <button type="button" className="btn btn-sm" onClick={onPlugins}>{L("前往插件设置", "Plugin settings")}</button>
          )}
          {activeLabel ? (
            <small role="status">{activeLabel}</small>
          ) : failure ? null : showLockedClean ? (
            <button type="button" className="btn btn-sm" disabled title={L("需完成扫描核验", "Scan to verify")}>
              {scanning ? L("核验中", "Checking") : L("待核验", "Pending")}
            </button>
          ) : canClean && (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={onClean}>{cleanBtnLabel}</button>
          )}
        </div>
      </div>
    </div>
  );
}

export function StorageEntryRow({
  entry: e,
  open,
  selecting,
  selected,
  outsideFilter,
  groupColor,
  groupLabel,
  agents,
  scanning,
  cached,
  busy,
  revealLabel,
  reasons,
  labels,
  warnings,
  L,
  onToggleExpand,
  onToggleSelect,
  onReveal,
  onPrioritize,
  onClean,
  onTopic,
  onWorks,
  onPlugins,
}: {
  entry: StorageEntry;
  open: boolean;
  selecting: boolean;
  selected: boolean;
  outsideFilter?: boolean;
  groupColor: string;
  groupLabel: string;
  agents: Agent[];
  scanning: boolean;
  cached: boolean;
  busy: boolean;
  revealLabel: string;
  reasons: Record<string, string>;
  labels: Record<string, string>;
  warnings: Record<string, string>;
  L: BilingualFn;
  onToggleExpand: () => void;
  onToggleSelect: (checked: boolean) => void;
  onReveal: () => void;
  onPrioritize: () => void;
  onClean: () => void;
  onTopic: (id: string) => void;
  onWorks: () => void;
  onPlugins: () => void;
}) {
  const { failure, label: activeLabel } = useCleanupRow(e.path);
  const tier = cached ? "fixed" : storageEntryTier({ ...e, cached: false });
  const catKey = storageCategoryKey(e);
  const Icon = GROUP_ICONS[e.group];
  const { prefix, title, fullTitle } = storageDisplayParts(e);
  const canClean = Boolean(e.cleanKind) && !cached;
  const isShell = e.cleanKind === "untracked_shell";
  const fact = shortStatusFact(e, reasons, labels, L);
  const modRelative = formatRelativeTime(e.modTime, L);
  const modFull = e.modTime ? new Date(e.modTime).toLocaleString(formatLocaleTag(), { hour12: false }) : "";
  const sizeText = e.sizeState === "unmeasured"
    ? scanning ? "…" : L("未统计", "Unknown")
    : (e.sizeState === "partial" ? "≥ " : "") + size(e.bytes);
  const toneClass = activeLabel ? "is-live" : cached && e.cleanKind ? "" : tier === "review" ? "is-review" : tier === "rec" ? "is-rec" : "";

  return (
    <div
      className={`storage-record${selected ? " is-chosen" : ""}${open ? " is-expanded" : ""}`}
      data-storage-path={e.path}
    >
      <div className="storage-entry">
        {selecting && (
          <div className="storage-pick">
            {canClean && (
              <Checkbox
                ariaLabel={L(`选择 ${fullTitle}`, `Select ${fullTitle}`)}
                disabled={busy}
                checked={selected}
                onChange={onToggleSelect}
              />
            )}
          </div>
        )}
        <button
          type="button"
          className="storage-grid-row storage-row"
          aria-expanded={open}
          onClick={onToggleExpand}
        >
          <span className="storage-main-cell">
            <span className={`storage-file-icon ${CATEGORY_ICON_CLASS[catKey]}`} title={groupLabel}>
              <Icon size={17} strokeWidth={1.8} />
            </span>
            <span className="storage-name-wrap">
              <span className="storage-name" title={fullTitle}>
                {outsideFilter && <span className="storage-prefix">{L("筛选外", "Filtered out")} · </span>}
                {prefix && <span className="storage-prefix">{prefix} / </span>}
                {title}
              </span>
              <span className="storage-mobile-info">
                <span className={toneClass}>
                  {activeLabel
                    ? activeLabel
                    : cached && e.cleanKind
                      ? scanning ? L("核验中", "Checking") : L("待核验", "Pending")
                      : tier === "review"
                        ? L(`需确认 · ${fact}`, `Review · ${fact}`)
                        : tier === "rec"
                          ? isShell ? fact : L("推荐清理", "Recommended")
                          : fact}
                </span>
                {modRelative && <span className="storage-age"> · {modRelative}</span>}
              </span>
            </span>
          </span>

          <span className={`storage-state${toneClass ? " " + toneClass : ""}`}>
            {activeLabel ? activeLabel : cached && e.cleanKind ? (
              scanning ? L("核验中", "Checking") : L("待核验", "Pending")
            ) : tier === "review" ? (
              <><i />{L("需确认", "Review")}<span className="storage-state-fact"> · {fact}</span></>
            ) : tier === "rec" ? (
              <><i />{L("推荐清理", "Recommended")}{isShell && <span className="storage-state-fact"> · {fact}</span>}</>
            ) : fact}
          </span>

          <span className="storage-modified" title={modFull || undefined}>{modRelative || "—"}</span>
          <span className="storage-weight">{sizeText}</span>
          <ChevronRight size={15} className="storage-carat" />
        </button>
      </div>

      {failure && (
        <CleanupFailure
          failure={failure}
          entry={e}
          reasons={reasons}
          agents={agents}
          busy={busy || scanning}
          onTopic={onTopic}
          onReveal={onReveal}
        />
      )}

      {open && (
        <StorageEntryDetail
          entry={e}
          fullTitle={fullTitle}
          groupColor={groupColor}
          groupLabel={groupLabel}
          agents={agents}
          scanning={scanning}
          cached={cached}
          busy={busy}
          activeLabel={activeLabel}
          failure={failure}
          showRiskTone={tier === "review" || needsConfirmation(e)}
          revealLabel={revealLabel}
          reasons={reasons}
          warnings={warnings}
          L={L}
          onReveal={onReveal}
          onPrioritize={onPrioritize}
          onClean={onClean}
          onTopic={onTopic}
          onWorks={onWorks}
          onPlugins={onPlugins}
        />
      )}
    </div>
  );
}
