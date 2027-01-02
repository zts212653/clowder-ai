import { useState } from "react";
import { X } from "lucide-react";
import { api, type StorageEntry } from "../lib/api";
import { relayClient } from "../lib/relayClient";
import { needsConfirmation, storageDisplayParts, storageSize as size } from "../lib/storage";
import { Checkbox } from "../ui/Checkbox";

type BilingualFn = (zh: string, en: string) => string;

function changeLabel(kind: string, L: BilingualFn) {
  const labels: Record<string, string> = {
    conflict: L("未解决冲突", "Conflict"),
    U: L("未跟踪", "Untracked"),
    M: L("修改", "Modified"),
    D: L("删除", "Deleted"),
    A: L("新增", "Added"),
    R: L("重命名", "Renamed"),
    C: L("复制", "Copied"),
  };
  return labels[kind] ?? kind;
}

export function WorktreePaths({
  status,
  L,
  hideIgnored = false,
}: {
  status: StorageEntry["worktreeStatus"];
  L: BilingualFn;
  hideIgnored?: boolean;
}) {
  return (
    <>
      {!!status?.count && (
        <div className="storage-paths">
          <div className="storage-paths-head">
            {L("未提交改动", "Changes")} · {status.count} {L("项", "items")}
            {status.noDiff && L(" · 未发现内容差异", " · No content differences found")}
          </div>
          {status.changes?.map(c => (
            <div className="storage-paths-row" key={c.path}>
              <span>{changeLabel(c.kind, L)}</span>
              <code>{c.path}</code>
            </div>
          ))}
          {status.count > 8 && <small>{L("仅展示前 8 项", "Showing the first 8 items")}</small>}
        </div>
      )}
      {!hideIgnored && !!status?.ignored?.length && (
        <div className="storage-ignored">
          <span>{L("将一并删除 Git 忽略项", "Will also delete Git-ignored items")}</span>
          {status.ignored.map(path => <code key={path}>{path}</code>)}
        </div>
      )}
    </>
  );
}

function targetRiskSummary(e: StorageEntry, warnings: Record<string, string>, L: BilingualFn): string {
  if (e.cleanKind === "untracked_directory") {
    return L("永久移除未登记目录及全部内容", "Permanently delete unregistered folder and all contents");
  }
  if (e.group === "build") {
    return e.cleanKind === "go_cache"
      ? L("闲置 Go 构建缓存", "Idle Go build cache")
      : L("共享或近期使用的 Go 缓存，清理后首次编译会变慢", "Shared or recently used Go cache; next build will be slower");
  }
  if (e.worktreeStatus?.count && e.detached) {
    return L("永久删除未提交改动，独有提交可能失去引用", "Discard uncommitted changes; unique commits may lose their reference");
  }
  if (e.worktreeStatus?.count) {
    return L("永久删除未提交改动，保留本地分支", "Discard uncommitted changes and keep the local branch");
  }
  if (e.detached) {
    return L("分离 HEAD · 独有提交可能失去引用", "Detached HEAD · Unique commits may lose their reference");
  }
  if (e.cleanKind === "merged_worktree") {
    return L("复核后尝试删除本地分支", "Try deleting the local branch after checks");
  }
  if (e.group === "worktrees") {
    return L("移除工作树，保留本地分支", "Remove worktree and keep local branch");
  }
  return warnings[e.cleanKind] || L("清理后无法撤销", "Cannot be undone");
}

function riskAckCopy(highRiskTargets: StorageEntry[], L: BilingualFn): string {
  const count = highRiskTargets.length;
  const hasDetached = highRiskTargets.some(e => e.detached);
  const hasChanges = highRiskTargets.some(e => Boolean(e.worktreeStatus?.count));
  const hasIgnored = highRiskTargets.some(e => Boolean(e.worktreeStatus?.ignored?.length));
  const hasUntrackedDir = highRiskTargets.some(e => e.cleanKind === "untracked_directory");
  const hasContentLoss = hasChanges || hasUntrackedDir;
  const base = hasContentLoss && hasIgnored
    ? L(
      `已核对 ${count} 项高风险目录，确认永久删除其中的目录内容、未提交改动与 Git 忽略项。`,
      `Reviewed ${count} high-risk folder(s); permanently delete folder contents, uncommitted changes, and Git-ignored items.`,
    )
    : hasContentLoss
      ? L(
        `已核对 ${count} 项高风险目录，确认永久删除其中的目录内容与未提交改动。`,
        `Reviewed ${count} high-risk folder(s); permanently delete folder contents and uncommitted changes.`,
      )
      : hasIgnored
        ? L(
          `已核对 ${count} 项高风险目录，确认永久删除其中的 Git 忽略项。`,
          `Reviewed ${count} high-risk folder(s); permanently delete Git-ignored items.`,
        )
        : L(
          `已核对 ${count} 项高风险目录，确认永久移除上述内容。`,
          `Reviewed ${count} high-risk folder(s); permanently remove the selected items.`,
        );
  const detachedSuffix = hasDetached
    ? L("分离提交可能失去引用。", " Detached commits may lose their references.")
    : "";
  return base + detachedSuffix;
}

export function StorageCleanupDialog({
  dialog,
  targets,
  warnings,
  busy,
  L,
  onClose,
  onConfirm,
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
  const [error, setError] = useState("");
  const highRiskTargets = targets.filter(needsConfirmation);
  const review = highRiskTargets.length;
  const lost = targets.reduce((n, e) => n + Number(e.unreferenced ?? 0), 0);
  const sortedTargets = [...targets].sort(
    (a, b) => Number(needsConfirmation(b)) - Number(needsConfirmation(a)) || b.bytes - a.bytes,
  );
  const totalBytes = targets.reduce((total, e) => total + e.bytes, 0);
  const title = L("确认清理", "Confirm cleanup");

  return (
    <dialog
      className="storage-confirm"
      ref={dialog}
      onClose={onClose}
      onCancel={onClose}
      onKeyDown={e => e.stopPropagation()}
      onClick={e => {
        if (e.target === e.currentTarget) dialog.current?.close();
      }}
      aria-label={title}
    >
      {target && (
        <div className="storage-sheet">
          <header className="storage-sheet-head">
            <h2>{title}</h2>
            <button
              type="button"
              className="icon-btn"
              aria-label={L("关闭", "Close")}
              onClick={() => dialog.current?.close()}
            >
              <X size={16} />
            </button>
          </header>

          <div className="storage-sheet-body">
            <h3 className="storage-sheet-lead">
              {L(`所选 ${targets.length} 项 · ${size(totalBytes)}`, `${targets.length} selected · ${size(totalBytes)}`)}
            </h3>
            {lost > 0 && (
              <p className="storage-sheet-warn">
                {L("所选工位中无命名引用的提交数（按工位累加）", "Unreferenced commits summed across selected worktrees")} · {lost}
              </p>
            )}

            <div className="storage-target-list">
              {sortedTargets.map(e => {
                const { fullTitle } = storageDisplayParts(e);
                const risky = needsConfirmation(e);
                return (
                  <div className="storage-target" key={e.path}>
                    <div className="storage-target-head">
                      <b>{fullTitle}</b>
                      <strong>{size(e.bytes)}</strong>
                    </div>
                    <small className="storage-target-path">{e.path}</small>
                    <div className={`storage-risk-text${risky ? " is-warn" : ""}`}>
                      {targetRiskSummary(e, warnings, L)}
                    </div>
                    {e.detached && (
                      <small>{L("无引用提交", "Unreferenced commits")} · {e.unreferenced ?? "?"}</small>
                    )}
                    {e.pr?.state === "OPEN" && (
                      <small className="storage-target-warn-note">{L("仍在进行的 PR", "Open PR")} #{e.pr.number}</small>
                    )}
                    <WorktreePaths status={e.worktreeStatus} L={L} />
                    {!relayClient.isRemoteMode() && (
                      <button
                        type="button"
                        className="storage-link storage-target-open"
                        onClick={() => void api.revealStorage(e.path, true).catch(err => setError(String(err)))}
                      >
                        {L("打开文件夹", "Open folder")}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            {error && <p className="storage-dialog-err" role="alert">{error}</p>}
          </div>

          <div className="storage-sheet-ack">
            {review > 0 && (
              <Checkbox tone="danger" align="top" checked={confirmed} onChange={setConfirmed}>
                {riskAckCopy(highRiskTargets, L)}
              </Checkbox>
            )}
            <small>{L("清理后无法撤销。", "Cleanup cannot be undone.")}</small>
          </div>

          <footer className="storage-sheet-foot">
            <button type="button" className="btn" onClick={() => dialog.current?.close()}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn danger-fill"
              disabled={busy || (review > 0 && !confirmed)}
              onClick={() => onConfirm(confirmed)}
            >
              {targets.length === 1
                ? L("确认清理", "Clean item")
                : L(`确认清理 ${targets.length} 项`, `Clean ${targets.length} items`)}
            </button>
          </footer>
        </div>
      )}
    </dialog>
  );
}
