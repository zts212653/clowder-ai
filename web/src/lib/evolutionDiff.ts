export interface EvolutionDiffSegment {
  kind: "same" | "add" | "del";
  text: string;
}

export interface EvolutionDiffResult {
  segments: EvolutionDiffSegment[];
  addedChars: number;
  removedChars: number;
  isCleared: boolean;
  isInitial: boolean;
  isUnchanged: boolean;
}

// Guard against quadratic DP allocation on very large memory entries.
const MAX_LCS_CELLS = 160_000;

function pushSeg(out: EvolutionDiffSegment[], kind: EvolutionDiffSegment["kind"], text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === kind) last.text += text;
  else out.push({ kind, text });
}

/** Stable Unicode codepoint diff for Chinese and mixed-script text, zero deps. */
export function diffEvolutionText(beforeText: string, afterText: string): EvolutionDiffResult {
  const before = beforeText ?? "";
  const after = afterText ?? "";
  if (before === after) {
    return { segments: before ? [{ kind: "same", text: before }] : [], addedChars: 0, removedChars: 0, isCleared: false, isInitial: false, isUnchanged: true };
  }
  const a = Array.from(before);
  const b = Array.from(after);
  if (a.length === 0) return { segments: [{ kind: "add", text: after }], addedChars: b.length, removedChars: 0, isCleared: false, isInitial: true, isUnchanged: false };
  if (b.length === 0) return { segments: [{ kind: "del", text: before }], addedChars: 0, removedChars: a.length, isCleared: true, isInitial: false, isUnchanged: false };

  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const segments: EvolutionDiffSegment[] = [];
  pushSeg(segments, "same", start > 0 ? a.slice(0, start).join("") : "");

  let addedChars = 0;
  let removedChars = 0;
  if (midA.length === 0) {
    pushSeg(segments, "add", midB.join(""));
    addedChars = midB.length;
  } else if (midB.length === 0) {
    pushSeg(segments, "del", midA.join(""));
    removedChars = midA.length;
  } else if (midA.length * midB.length > MAX_LCS_CELLS) {
    pushSeg(segments, "del", midA.join(""));
    pushSeg(segments, "add", midB.join(""));
    removedChars = midA.length;
    addedChars = midB.length;
  } else {
    const m = midA.length, n = midB.length, cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i * cols + j] = midA[i] === midB[j] ? dp[(i + 1) * cols + j + 1] + 1 : Math.max(dp[(i + 1) * cols + j], dp[i * cols + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) { pushSeg(segments, "same", midA[i++]); j++; }
      else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) { pushSeg(segments, "del", midA[i++]); removedChars++; }
      else { pushSeg(segments, "add", midB[j++]); addedChars++; }
    }
    while (i < m) { pushSeg(segments, "del", midA[i++]); removedChars++; }
    while (j < n) { pushSeg(segments, "add", midB[j++]); addedChars++; }
  }
  pushSeg(segments, "same", endA < a.length ? a.slice(endA).join("") : "");
  return { segments, addedChars, removedChars, isCleared: false, isInitial: false, isUnchanged: addedChars === 0 && removedChars === 0 };
}

export type EvolutionLFn = (zh: string, en: string) => string;

export function formatEvolutionTargetFallback(targetType: string | undefined, L: EvolutionLFn): string {
  if (targetType === "profile") return L("成员画像", "Member profile");
  if (targetType === "memory") return L("活记忆", "Working memory");
  return L("自动更新", "Auto-update");
}

export function formatEvolutionUndoBlockedReason(reason: string | undefined, L: EvolutionLFn): string {
  switch (reason) {
    case "already_undone": return L("这次更新已经撤回过了。", "This update has already been undone.");
    case "auto_rollback_not_latest": return L("后续已有新的自动更新，无法直接跳版本撤回；请前往管理页查看历史版本。", "A newer auto-update exists, so this one cannot be rolled back directly. Open history in management to restore.");
    case "auto_rollback_manual_override": return L("内容在你手动编辑后已发生变化，为免覆盖你的修改，暂不支持一键撤回。", "Content changed after a manual edit. One-click undo is disabled to protect your changes.");
    case "undo_version_conflict": return L("目标版本已变化，请核对最新内容后再决定。", "The target version has changed. Review the latest content first.");
    case "snapshot_missing": return L("改前快照已不在保留窗口内，无法自动恢复。", "The previous snapshot is no longer available for safe rollback.");
    case "evolution_target_missing": return L("目标条目已被删除或不存在，无法撤回。", "The target entry no longer exists.");
    case "delete_not_undoable": return L("永久删除活记忆无法一键撤回。", "Permanent deletion of working memory cannot be undone.");
    case "approval_changed": return L("记录状态已变化，请刷新后重试。", "Record state changed. Refresh and try again.");
    default: return L("当前状态不支持撤回。", "This record cannot be undone in its current state.");
  }
}

export function formatEvolutionVersionLabel(
  opts: { baseVersion?: number; afterVersion?: number; undoVersion?: number; failed?: boolean; remote?: boolean },
  L: EvolutionLFn,
): string {
  if (opts.failed) {
    return opts.baseVersion != null ? L(`基于 v${opts.baseVersion}（未生效）`, `Based on v${opts.baseVersion} (not applied)`) : "";
  }
  if (opts.baseVersion == null || opts.afterVersion == null || opts.afterVersion <= 0) return "";
  const undo = opts.undoVersion != null && opts.undoVersion > 0 ? ` → v${opts.undoVersion}` : "";
  return `v${opts.baseVersion} → v${opts.afterVersion}${undo}`;
}

export interface EvolutionUndoErrorResult {
  blockedReason?: string;
  conflict?: { currentVersion?: number; currentContent?: string };
  message: string;
}

export function classifyEvolutionUndoError(
  status: number,
  code: string | undefined,
  rawMessage: string,
  data: Record<string, unknown> | undefined,
  L: EvolutionLFn,
): EvolutionUndoErrorResult {
  if (status === 404 || code === "evolution_target_missing") {
    return { blockedReason: "evolution_target_missing", message: formatEvolutionUndoBlockedReason("evolution_target_missing", L) };
  }
  if (status === 409) {
    if (code === "auto_rollback_manual_override" || code === "undo_version_conflict") {
      return {
        blockedReason: code,
        conflict: {
          currentVersion: typeof data?.currentVersion === "number" ? data.currentVersion : undefined,
          currentContent: typeof data?.currentContent === "string" ? data.currentContent : undefined,
        },
        message: formatEvolutionUndoBlockedReason(code, L),
      };
    }
    const known = code === "already_undone" || code === "snapshot_missing" || code === "auto_rollback_not_latest" || code === "approval_changed" || code === "delete_not_undoable";
    if (known) {
      return { blockedReason: code, message: formatEvolutionUndoBlockedReason(code, L) };
    }
    return { blockedReason: code || "approval_not_undoable", message: rawMessage || formatEvolutionUndoBlockedReason("approval_not_undoable", L) };
  }
  return { message: rawMessage || L("撤回失败，请稍后重试。", "Undo failed. Please try again.") };
}

export function parseEvolutionPayloadDelete(payloadJson?: string): boolean {
  if (!payloadJson || !payloadJson.trim()) return false;
  try {
    const parsed = JSON.parse(payloadJson) as { delete?: unknown };
    return Boolean(parsed && typeof parsed === "object" && parsed.delete === true);
  } catch {
    return false;
  }
}

export type EvolutionApprovalBlockReason = "remote_delete" | "remote_readonly" | "loading" | "load_error" | null;

export function getEvolutionApprovalGate(opts: {
  isRemote: boolean;
  isDelete: boolean;
  loading: boolean;
  loadError: string;
  hasDetail: boolean;
  expectedVersion?: number;
}): {
  canApprove: boolean;
  remoteBlocked: boolean;
  remoteDeleteBlocked: boolean;
  blockReason: EvolutionApprovalBlockReason;
} {
  // Keep permanent-delete restriction independent so ordinary remote approvals can be toggled separately later.
  const remoteDeleteBlocked = opts.isRemote && opts.isDelete;
  const remoteBlocked = opts.isRemote;
  if (remoteDeleteBlocked) {
    return { canApprove: false, remoteBlocked, remoteDeleteBlocked, blockReason: "remote_delete" };
  }
  if (remoteBlocked) {
    return { canApprove: false, remoteBlocked, remoteDeleteBlocked, blockReason: "remote_readonly" };
  }
  if (opts.loading && !opts.hasDetail) {
    return { canApprove: false, remoteBlocked, remoteDeleteBlocked, blockReason: "loading" };
  }
  if (opts.loadError || !opts.hasDetail || opts.expectedVersion == null) {
    return { canApprove: false, remoteBlocked, remoteDeleteBlocked, blockReason: "load_error" };
  }
  return { canApprove: true, remoteBlocked, remoteDeleteBlocked, blockReason: null };
}

export function getEvolutionApprovalStatusLabel(
  approvalState: string,
  execStatus: string | undefined,
  L: EvolutionLFn,
): string {
  if (approvalState === "auto_updated") return L("自动更新", "Auto-updated");
  if (approvalState === "undone") return L("已撤回", "Undone");
  if (approvalState === "approved") {
    return execStatus === "failed" ? L("已批准 · 执行失败", "Approved · Failed") : L("已批准", "Approved");
  }
  if (approvalState === "rejected") return L("已拒绝", "Rejected");
  if (approvalState === "canceled") return L("已撤回", "Canceled");
  return L("待审批", "Pending");
}
