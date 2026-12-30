import { useState } from "react";
import type { BranchResult, PRHint } from "../lib/api";
import { tr, useI18n } from "../lib/i18n";
import { openExternalLink } from "../lib/openRouter";

export function branchReceipt(result: BranchResult) {
  if (result.branchStatus !== "kept") return "";
  if (result.branchReason === "keep_branch") return tr("工位已移除，本地分支已保留", "Worktree removed, local branch kept");
  const reason = result.branchReason === "in_use" ? tr("其他工位正在使用", "In use by another worktree")
    : result.branchReason === "protected" ? tr("未通过分支安全检查", "Branch safety check failed")
    : tr("分支已变化或无法删除", "Branch changed or deletion failed");
  return tr("工位已移除，本地分支已保留", "Worktree removed, local branch kept") + " · " + reason;
}

export function WorktreePRHint({ hint, retry }: { hint: PRHint; retry?: () => void }) {
  const { L } = useI18n();
  const [copy, setCopy] = useState("");
  const { prVerifyHint: kind, prUnverifiedCount: n } = hint;
  if (!kind || !n) return null;
  const missing = kind === "gh_missing";
  const login = kind === "auth_required";
  const style = retry ? "storage-link" : "wt-filter-btn";
  return <small role="status">
    {L(n + " 个工位查不到 PR 状态", "PR status unknown for " + n)} · {missing ? L("缺少 GitHub CLI", "GitHub CLI missing") : login ? L("请登录 GitHub CLI", "Sign in to GitHub CLI") : L("GitHub 暂不可用", "GitHub unavailable")}{" "}
    {missing && <button className={style} onClick={() => void openExternalLink("https://cli.github.com/")}>{L("安装", "Install")}</button>}
    {login && <button className={style} onClick={async () => {
      try { await navigator.clipboard.writeText("gh auth login"); setCopy(L("已复制", "Copied")); }
      catch { setCopy("gh auth login"); }
    }}>{copy || L("复制登录命令", "Copy login command")}</button>}
    {" "}{retry && !missing && !login && <button className={style} onClick={retry}>{L("重新扫描", "Rescan")}</button>}
  </small>;
}
