import { useState } from "react";
import { api, type StorageEntry } from "../lib/api";
import { relayClient } from "../lib/relayClient";
import { storageSize as size, isOpenPRWorktree } from "../lib/storage";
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

function WorktreeTargets({ targets, L }: { targets: StorageEntry[]; L: BilingualFn }) {
  const [error, setError] = useState("");
  const groups = [
    [L("工作区干净 · 保留本地分支", "Clean · Keep local branch"), targets.filter(e => e.cleanKind === "keep_branch_worktree")],
    [L("复核通过后尝试删除本地分支", "Try deleting local branches after verification"), targets.filter(e => e.cleanKind === "merged_worktree" && !e.detached)],
    [L("无本地分支", "No local branch"), targets.filter(e => e.cleanKind === "merged_worktree" && e.detached)],
    ["", targets.filter(e => e.cleanKind === "force_worktree")],
  ] as const;
  const [keep, remove, detached, review] = groups.map(([, entries]) => entries.length);
  const summary = [
    keep && L(`保留 ${keep} 个本地分支`, `Keep ${keep} local branches`),
    remove && L(`复核后尝试删除 ${remove} 个本地分支`, `Try deleting ${remove} local branches after verification`),
    detached && L(`无分支工作树 ${detached} 个`, `${detached} detached worktrees`),
  ].filter(Boolean).join(" · ");
  return <>
    {targets.length === 1 && isOpenPRWorktree(targets[0]) && <p><strong>{L("PR #" + targets[0].pr?.number + " 仍在进行中", "PR #" + targets[0].pr?.number + " is open")}</strong></p>}
    {targets.length > 1 && <p>{summary}</p>}
    {review > 0 && <p>{targets[0].detached ? L("分离 HEAD · 独有提交可能失去引用", "Detached HEAD · Unique commits may lose their reference") : L("保留本地分支", "Keep local branch")}</p>}
    <div className="storage-targets">
    {groups.map(([label, entries]) => entries.length > 0 && <section key={label}>
      {label && <strong>{label}</strong>}
      {entries.map(e => <div key={e.path}>
        <p>{targets.length > 1 && <strong>{e.name} · {size(e.bytes)}<br /></strong>}{e.path}</p>
        {!!e.worktreeStatus?.ignored?.length && <small>{L("以下 Git 忽略项随目录一起移除", "Ignored items below will be removed with the folder")}</small>}
        <WorktreePaths status={e.worktreeStatus} L={L} />
        {!relayClient.isRemoteMode() && (
          <button className="storage-link" onClick={() => void api.revealStorage(e.path, true).catch(err => setError(String(err)))}>{L("打开文件夹", "Open folder")}</button>
        )}
      </div>)}
    </section>)}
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
  const review = target?.cleanKind === "force_worktree";
  const isShell = target?.cleanKind === "untracked_shell";
  const title = target?.singleOnly ? L("核对移除", "Review removal") : isShell ? L("确认移除空壳", "Confirm remove shell") : L("确认清理", "Confirm cleanup");
  const action = review ? (target.worktreeStatus?.count ? L("丢弃改动并移除", "Discard and remove") : L("确认移除", "Remove")) : isShell ? L("移除空壳", "Remove shell") : L("确认清理", "Confirm cleanup");
  return (
    <dialog className="storage-confirm" ref={dialog} onClose={onClose}
      onKeyDown={e => e.stopPropagation()} aria-label={title}>
      {target && <>
        <h3>{title} · {targets.length === 1 ? target.name : L(targets.length + " 个工作树", targets.length + " worktrees")}</h3>
        <strong>{isShell ? L("空壳 / 链接（不保证释放空间）", "Empty shell / link") : size(targets.reduce((total, e) => total + e.bytes, 0))}</strong>
        {target.group === "worktrees" ? <WorktreeTargets targets={targets} L={L} /> : <>
        <div className="storage-targets">{targets.map(e => <p key={e.path}>{targets.length > 1 && <strong>{e.name} · {size(e.bytes)}<br /></strong>}{e.path}</p>)}</div>
        <p>{warnings[target.cleanKind]}</p>
        <b>{L("清理后无法撤销", "Cleanup cannot be undone")}</b>
        </>}
        {review && (
          <Checkbox tone="danger" align="top" checked={confirmed} onChange={setConfirmed}>
            {target.detached && target.worktreeStatus?.count
              ? L("确认丢弃未提交改动，并知晓独有提交可能失去引用", "Discard uncommitted changes and accept that unique commits may lose their reference")
              : target.worktreeStatus?.count
                ? L("已核对，确认丢弃这些改动", "I reviewed and accept discarding these changes")
                : L("已核对，确认移除分离的工作树", "I reviewed this detached worktree")}
          </Checkbox>
        )}
        <div className="storage-line">
          <button className="btn" onClick={() => dialog.current?.close()}>{L("取消", "Cancel")}</button>
          <button className="btn storage-clean" disabled={busy || (review && !confirmed)} onClick={() => onConfirm(confirmed)}>{action}</button>
        </div>
      </>}
    </dialog>
  );
}
