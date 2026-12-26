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

function pushSegment(out: EvolutionDiffSegment[], kind: EvolutionDiffSegment["kind"], text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
    return;
  }
  out.push({ kind, text });
}

/**
 * Computes a stable Unicode codepoint diff suitable for Chinese and mixed-script
 * text without external dependencies.
 */
export function diffEvolutionText(beforeText: string, afterText: string): EvolutionDiffResult {
  const before = beforeText ?? "";
  const after = afterText ?? "";

  if (before === after) {
    return {
      segments: before ? [{ kind: "same", text: before }] : [],
      addedChars: 0,
      removedChars: 0,
      isCleared: false,
      isInitial: false,
      isUnchanged: true,
    };
  }

  const a = Array.from(before);
  const b = Array.from(after);

  if (a.length === 0) {
    return {
      segments: [{ kind: "add", text: after }],
      addedChars: b.length,
      removedChars: 0,
      isCleared: false,
      isInitial: true,
      isUnchanged: false,
    };
  }

  if (b.length === 0) {
    return {
      segments: [{ kind: "del", text: before }],
      addedChars: 0,
      removedChars: a.length,
      isCleared: true,
      isInitial: false,
      isUnchanged: false,
    };
  }

  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start++;

  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const prefix = start > 0 ? a.slice(0, start).join("") : "";
  const suffix = endA < a.length ? a.slice(endA).join("") : "";
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  const segments: EvolutionDiffSegment[] = [];
  pushSegment(segments, "same", prefix);

  let addedChars = 0;
  let removedChars = 0;

  if (midA.length === 0) {
    const added = midB.join("");
    pushSegment(segments, "add", added);
    addedChars = midB.length;
  } else if (midB.length === 0) {
    const removed = midA.join("");
    pushSegment(segments, "del", removed);
    removedChars = midA.length;
  } else if (midA.length * midB.length > MAX_LCS_CELLS) {
    pushSegment(segments, "del", midA.join(""));
    pushSegment(segments, "add", midB.join(""));
    removedChars = midA.length;
    addedChars = midB.length;
  } else {
    const m = midA.length;
    const n = midB.length;
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);

    for (let i = m - 1; i >= 0; i--) {
      const rowOff = i * cols;
      const nextRowOff = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) {
          dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
        } else {
          const down = dp[nextRowOff + j];
          const right = dp[rowOff + j + 1];
          dp[rowOff + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        pushSegment(segments, "same", midA[i]);
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        pushSegment(segments, "del", midA[i]);
        removedChars++;
        i++;
      } else {
        pushSegment(segments, "add", midB[j]);
        addedChars++;
        j++;
      }
    }
    while (i < m) {
      pushSegment(segments, "del", midA[i]);
      removedChars++;
      i++;
    }
    while (j < n) {
      pushSegment(segments, "add", midB[j]);
      addedChars++;
      j++;
    }
  }

  pushSegment(segments, "same", suffix);

  return {
    segments,
    addedChars,
    removedChars,
    isCleared: false,
    isInitial: false,
    isUnchanged: addedChars === 0 && removedChars === 0,
  };
}

export type EvolutionLFn = (zh: string, en: string) => string;

export function formatEvolutionTargetFallback(
  targetType: string | undefined,
  L: EvolutionLFn,
): string {
  if (targetType === "profile") return L("成员画像", "Member profile");
  if (targetType === "memory") return L("活记忆", "Working memory");
  return L("自动更新", "Auto-update");
}

export function formatEvolutionUndoBlockedReason(
  reason: string | undefined,
  L: EvolutionLFn,
): string {
  switch (reason) {
    case "already_undone":
      return L("这次更新已经撤回过了。", "This update has already been undone.");
    case "auto_rollback_not_latest":
      return L(
        "后续已有新的自动更新，无法直接跳版本撤回；请前往管理页查看历史版本。",
        "A newer auto-update exists, so this one cannot be rolled back directly. Open history in management to restore.",
      );
    case "auto_rollback_manual_override":
      return L(
        "内容在你手动编辑后已发生变化，为免覆盖你的修改，暂不支持一键撤回。",
        "Content changed after a manual edit. One-click undo is disabled to protect your changes.",
      );
    case "undo_version_conflict":
      return L(
        "目标版本已变化，请核对最新内容后再决定。",
        "The target version has changed. Review the latest content first.",
      );
    case "snapshot_missing":
      return L(
        "改前快照已不在保留窗口内，无法自动恢复。",
        "The previous snapshot is no longer available for safe rollback.",
      );
    case "evolution_target_missing":
      return L(
        "目标条目已被删除或不存在，无法撤回。",
        "The target entry no longer exists.",
      );
    case "delete_not_undoable":
      return L(
        "永久删除活记忆无法一键撤回。",
        "Permanent deletion of working memory cannot be undone.",
      );
    case "approval_not_undoable":
    default:
      return L(
        "当前状态不支持撤回。",
        "This record cannot be undone in its current state.",
      );
  }
}
