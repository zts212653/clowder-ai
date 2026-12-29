import { useState } from "react";
import { api, type StorageEntry } from "../lib/api";
import { relayClient } from "../lib/relayClient";
import { storageSize as size, needsConfirmation } from "../lib/storage";
import { Checkbox } from "../ui/Checkbox";

type BilingualFn = (zh: string, en: string) => string;

function changeLabel(kind: string, L: BilingualFn) {
  const labels: Record<string, string> = {
    conflict: L("未解决冲突", "Conflict"), U: L("未跟踪", "Untracked"), M: L("修改", "Modified"),
    D: L("删除", "Deleted"), A: L("新增", "Added"), R: L("重命名", "Renamed"), C: L("复制", "Copied"),
  };
  return labels[kind] ?? kind;
}

export function WorktreePaths({ status, L }: { status: StorageEntry["worktreeStatus"]; L: BilingualFn }) {
  return <>
    {!!status?.count && <div className="storage-paths">
      {L("未提交改动", "Changes")} · {status.count} {L("项", "items")}
      {status.noDiff && L(" · 未发现内容差异", " · No content differences found")}
      {status.changes?.map(c => <div key={c.path}>{changeLabel(c.kind, L)} · {c.path}</div>)}
      {status.count > 8 && L("仅展示前 8 项", "Showing the first 8 items")}
    </div>}
    {!!status?.ignored?.length && <details className="storage-paths">
      <summary>{L("Git 忽略项", "Ignored by Git")} · {status.ignored.length} {L("项", "items")}</summary>
      {status.ignored.map(path => <div key={path}>{path}</div>)}
    </details>}
  </>;
}

function CleanupTargets({ targets, L, warnings }: { targets: StorageEntry[]; L: BilingualFn; warnings: Record<string, string> }) {
  const [error, setError] = useState("");
  const groups = new Map<string, StorageEntry[]>();
  for (const e of [...targets].sort((a, b) => Number(needsConfirmation(b)) - Number(needsConfirmation(a)))) {
    const label = e.cleanKind === "untracked_directory" ? L("永久移除未登记目录及全部内容", "Permanently delete unregistered folders and contents")
      : e.group === "build" ? (e.cleanKind === "go_cache" ? L("闲置 Go 缓存", "Idle Go caches") : L("共享或近期使用的 Go 缓存", "Shared or recently used Go caches"))
      : e.worktreeStatus?.count && e.detached ? L("永久删除未提交改动，独有提交可能失去引用", "Discard changes, unique commits may lose their reference")
      : e.worktreeStatus?.count ? L("永久删除未提交改动，保留本地分支", "Discard uncommitted changes and keep the local branch")
      : e.detached ? L("分离 HEAD · 独有提交可能失去引用", "Detached HEAD · Unique commits may lose their reference")
      : e.cleanKind === "merged_worktree" ? L("复核后尝试删除已合并分支", "Try deleting verified merged branches")
      : e.group === "worktrees" ? L("移除工作树，保留本地分支", "Remove worktree and keep branch")
      : warnings[e.cleanKind] || e.name;
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label)!.push(e);
  }
  return <>
    <div className="storage-targets">
    {Array.from(groups, ([label, entries]) => <details key={label} open={targets.length === 1 || entries.some(needsConfirmation)}>
      <summary><strong>{label} · {entries.length} · <span>{size(entries.reduce((n, e) => n + e.bytes, 0))}</span></strong></summary>
      {entries.map(e => <div key={e.path}>
        <p>{targets.length > 1 && <strong>{e.name} · <span>{size(e.bytes)}</span><br /></strong>}{e.path}</p>
        {!!e.worktreeStatus?.ignored?.length && <small>{L("以下 Git 忽略项随目录一起移除", "Ignored items below will be removed with the folder")}</small>}
        {e.detached && <small>{L("无引用提交", "Unreferenced commits")} · {e.unreferenced ?? "?"}</small>}
        {e.pr?.state === "OPEN" && <small>{L("仍在进行的 PR", "Open PR")} #{e.pr.number}</small>}
        <WorktreePaths status={e.worktreeStatus} L={L} />
        {!relayClient.isRemoteMode() && (
          <button className="storage-link" onClick={() => void api.revealStorage(e.path, true).catch(err => setError(String(err)))}>{L("打开文件夹", "Open folder")}</button>
        )}
      </div>)}
    </details>)}
    {error && <p role="alert">{error}</p>}
    </div>
  </>;
}

export function StorageCleanupDialog({
  dialog, targets, warnings, busy, L, onClose, onConfirm,
}: {
  dialog: React.RefObject<HTMLDialogElement | null>;
  targets: StorageEntry[];
  warnings: Record<string, string>;
  busy: boolean;
  L: BilingualFn;
  onClose: () => void;
  onConfirm: (confirmed: boolean) => void;
}) {
  const target = targets[0];
  const [confirmed, setConfirmed] = useState(false);
  const review = targets.filter(needsConfirmation).length;
  const lost = targets.reduce((n, e) => n + Number(e.unreferenced ?? 0), 0);
  const title = L("确认清理", "Confirm cleanup");
  return (
    <dialog className="storage-confirm" ref={dialog} onClose={onClose}
      onKeyDown={e => e.stopPropagation()} aria-label={title}>
      {target && <>
        <h3>{title} · {targets.length === 1 ? target.name : L(targets.length + " 项", targets.length + " items")}</h3>
        <strong>{L("所选文件大小", "Selected file size")} · <span>{size(targets.reduce((total, e) => total + e.bytes, 0))}</span></strong>
        {lost > 0 && <p>{L("所选工位中无命名引用的提交数（按工位累加）", "Unreferenced commits summed across selected worktrees")} · {lost}</p>}
        <CleanupTargets targets={targets} L={L} warnings={warnings} />
        <b>{L("清理后无法撤销", "Cleanup cannot be undone")}</b>
        {review > 0 && (
          <Checkbox tone="danger" align="top" checked={confirmed} onChange={setConfirmed}>
            {L("含 " + review + " 项高风险目录。确认永久删除其中的改动和忽略项，分离提交可能失去引用。", review + " high-risk folders. Permanently delete changes and ignored items. Detached commits may lose their references.")}
          </Checkbox>
        )}
        <div className="storage-line">
          <button className="btn" onClick={() => dialog.current?.close()}>{L("取消", "Cancel")}</button>
          <button className="btn storage-clean" disabled={busy || (review > 0 && !confirmed)} onClick={() => onConfirm(confirmed)}>{title}</button>
        </div>
      </>}
    </dialog>
  );
}
