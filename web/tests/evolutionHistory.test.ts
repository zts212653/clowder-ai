import assert from "node:assert/strict";
import test from "node:test";
import {
  EVOLUTION_APPLY_ACTION,
  EVOLUTION_AUTO_DECIDER,
  classifyApprovalState,
  isAutoEvolutionApproval,
  isEvolutionUndone,
  parseEvolutionExecResult,
} from "../src/lib/approvalCard.ts";
import {
  classifyEvolutionLoadError,
  classifyEvolutionUndoError,
  diffEvolutionText,
  evolutionReviewVersion,
  formatEvolutionTargetFallback,
  formatEvolutionUndoBlockedReason,
  formatEvolutionVersionLabel,
  resolveEvolutionCurrentContentState,
} from "../src/lib/evolutionDiff.ts";

const L = (zh: string, _en: string) => zh;

test("memory review submits the displayed version, never a stale draft or an unread target", () => {
  const payload = { targetType: "memory", targetId: "sample", baseVersion: 3, afterText: "proposal" };
  const snapshot = { payload, currentText: "manual", currentVersion: 5 };
  assert.equal(evolutionReviewVersion(snapshot), 5);
  assert.equal(evolutionReviewVersion({ ...snapshot, currentVersion: 6, currentText: "" }), 6);
  assert.equal(evolutionReviewVersion({ ...snapshot, payload: { ...payload, delete: true } }), 5);
  assert.equal(evolutionReviewVersion({ payload: { targetType: "memory", targetId: "", baseVersion: 0, afterText: "", create: true, title: "工程实践" } }), 0);
  assert.equal(evolutionReviewVersion({ payload: { targetType: "memory", targetId: "", baseVersion: 0, afterText: "", create: true, title: "工程实践" }, targetMissing: true }), undefined);
  assert.match(formatEvolutionUndoBlockedReason("remote_delete_forbidden", L), /永久删除/);
  assert.equal(classifyEvolutionUndoError(403, "remote_delete_forbidden", "", undefined, L).blockedReason, "remote_delete_forbidden");
  assert.equal(evolutionReviewVersion({ ...snapshot, currentText: undefined }), undefined);
  assert.equal(evolutionReviewVersion({ ...snapshot, targetMissing: true }), undefined);
  const profile = { ...snapshot, payload: { ...payload, targetType: "profile" } };
  assert.equal(evolutionReviewVersion(profile), 3);
  assert.equal(evolutionReviewVersion({ ...profile, profileConflict: true }), 5);
});

test("diffEvolutionText handles Chinese char-level edits, clear, initial, and emoji", () => {
  const same = diffEvolutionText("你好世界", "你好世界");
  assert.equal(same.isUnchanged, true);
  assert.equal(same.addedChars, 0);
  assert.equal(same.removedChars, 0);

  const edit = diffEvolutionText("喜欢用 Go 写后端服务", "喜欢用 Go 和 TS 写全栈服务");
  assert.equal(edit.isUnchanged, false);
  assert.equal(edit.isCleared, false);
  assert.equal(edit.isInitial, false);
  assert.equal(edit.segments.filter((s) => s.kind !== "del").map((s) => s.text).join(""), "喜欢用 Go 和 TS 写全栈服务");
  assert.equal(edit.segments.filter((s) => s.kind !== "add").map((s) => s.text).join(""), "喜欢用 Go 写后端服务");

  const cleared = diffEvolutionText("旧记忆内容", "");
  assert.equal(cleared.isCleared, true);
  assert.equal(cleared.removedChars, 5);
  assert.equal(cleared.addedChars, 0);

  const initial = diffEvolutionText("", "新偏好：先看源码再下结论");
  assert.equal(initial.isInitial, true);
  assert.equal(initial.addedChars, 12);
  assert.equal(initial.removedChars, 0);

  const emoji = diffEvolutionText("猫咖🐱真香", "猫咖🐶真香");
  assert.equal(emoji.removedChars, 1);
  assert.equal(emoji.addedChars, 1);
  assert.equal(emoji.segments.find((s) => s.kind === "del")?.text, "🐱");
  assert.equal(emoji.segments.find((s) => s.kind === "add")?.text, "🐶");
});

test("diffEvolutionText falls back safely on very large inputs without O(N^2) blowup", () => {
  const a = "甲".repeat(500) + "乙";
  const b = "丙".repeat(500) + "丁";
  const res = diffEvolutionText(a, b);
  assert.equal(res.isUnchanged, false);
  assert.equal(res.removedChars, 501);
  assert.equal(res.addedChars, 501);
});

test("classifyApprovalState distinguishes auto_updated, undone, failed, and legacy approved", () => {
  const autoApr = {
    kind: "action" as const,
    status: "approved" as const,
    actionType: EVOLUTION_APPLY_ACTION,
    decidedBy: EVOLUTION_AUTO_DECIDER,
    execStatus: "succeeded" as const,
    execResultJson: JSON.stringify({ targetType: "memory", targetId: "m1", beforeSnapshotVersion: 1, afterVersion: 2 }),
  };
  assert.equal(isAutoEvolutionApproval(autoApr), true);
  assert.equal(isEvolutionUndone(autoApr), false);
  assert.equal(classifyApprovalState(autoApr), "auto_updated");

  const undoneApr = {
    ...autoApr,
    execResultJson: JSON.stringify({
      targetType: "memory",
      targetId: "m1",
      beforeSnapshotVersion: 1,
      afterVersion: 2,
      undone: true,
      undoVersion: 3,
    }),
  };
  assert.equal(isEvolutionUndone(undoneApr), true);
  assert.equal(classifyApprovalState(undoneApr), "undone");

  const failedApr = {
    ...autoApr,
    execStatus: "failed" as const,
    execResultJson: JSON.stringify({
      targetType: "memory",
      targetId: "m1",
      afterVersion: 2,
    }),
  };
  assert.equal(classifyApprovalState(failedApr), "approved");
  assert.equal(parseEvolutionExecResult(failedApr.execResultJson)?.afterVersion, 2);

  const legacyHumanApr = {
    kind: "action" as const,
    status: "approved" as const,
    actionType: EVOLUTION_APPLY_ACTION,
    decidedBy: "human",
    execStatus: "succeeded" as const,
  };
  assert.equal(isAutoEvolutionApproval(legacyHumanApr), false);
  assert.equal(classifyApprovalState(legacyHumanApr), "approved");
});

test("evolution fallback labels and blocked undo reasons use human Chinese text", () => {
  assert.equal(formatEvolutionTargetFallback("memory", L), "活记忆");
  assert.equal(formatEvolutionTargetFallback("profile", L), "成员画像");
  assert.match(formatEvolutionUndoBlockedReason("auto_rollback_not_latest", L), /管理页/);
  assert.match(formatEvolutionUndoBlockedReason("auto_rollback_manual_override", L), /手动编辑/);
  assert.match(formatEvolutionUndoBlockedReason("snapshot_missing", L), /快照/);
  assert.match(formatEvolutionUndoBlockedReason("delete_not_undoable", L), /永久删除/);
  assert.match(formatEvolutionUndoBlockedReason("already_undone", L), /已经撤回/);
});

test("formatEvolutionVersionLabel hides fake versions on failure and incomplete versions everywhere", () => {
  assert.equal(formatEvolutionVersionLabel({ baseVersion: 15, afterVersion: 0, failed: true }, L), "基于 v15（未生效）");
  assert.equal(formatEvolutionVersionLabel({ afterVersion: 0, failed: true }, L), "");
  assert.equal(formatEvolutionVersionLabel({ afterVersion: 16 }, L), "");
  assert.equal(formatEvolutionVersionLabel({ afterVersion: 16, remote: true }, L), "");
  assert.equal(formatEvolutionVersionLabel({ baseVersion: 15, afterVersion: 16, remote: true }, L), "v15 → v16");
  assert.equal(formatEvolutionVersionLabel({ baseVersion: 15, afterVersion: 16, undoVersion: 17 }, L), "v15 → v16 → v17");
});

test("classifyEvolutionUndoError routes 409/404 by ApiError.code and isolates conflict content", () => {
  const manual = classifyEvolutionUndoError(409, "auto_rollback_manual_override", "raw", { currentVersion: 18, currentContent: "手改内容" }, L);
  assert.equal(manual.blockedReason, "auto_rollback_manual_override");
  assert.equal(manual.conflict?.currentVersion, 18);
  assert.equal(manual.conflict?.currentContent, "手改内容");

  const already = classifyEvolutionUndoError(409, "already_undone", "raw", undefined, L);
  assert.equal(already.blockedReason, "already_undone");
  assert.equal(already.conflict, undefined);
  assert.match(already.message, /已经撤回/);

  const missingSnap = classifyEvolutionUndoError(409, "snapshot_missing", "raw", undefined, L);
  assert.equal(missingSnap.blockedReason, "snapshot_missing");
  assert.equal(missingSnap.conflict, undefined);

  const notFound = classifyEvolutionUndoError(404, "evolution_target_missing", "raw", undefined, L);
  assert.equal(notFound.blockedReason, "evolution_target_missing");
  assert.equal(notFound.conflict, undefined);
});

test("classifyEvolutionLoadError detects remote 403 legacy hosts and preserves raw message", () => {
  const blocked = classifyEvolutionLoadError(403, " endpoint blocked over remote tunnel ", true);
  assert.equal(blocked.isLegacyHost403, true);
  assert.equal(blocked.rawMessage, "endpoint blocked over remote tunnel");

  const empty403 = classifyEvolutionLoadError(403, "", true);
  assert.equal(empty403.isLegacyHost403, true);
  assert.equal(empty403.rawMessage, "HTTP 403");

  const local403 = classifyEvolutionLoadError(403, "Agent/CLI forbidden", false);
  assert.equal(local403.isLegacyHost403, false);

  const remote500 = classifyEvolutionLoadError(500, "boom", true);
  assert.equal(remote500.isLegacyHost403, false);

  const remoteNetErr = classifyEvolutionLoadError(undefined, "network error", true);
  assert.equal(remoteNetErr.isLegacyHost403, false);
});

test("auto_rollback_not_latest drops dead management link when canManage is false", () => {
  const desktop = formatEvolutionUndoBlockedReason("auto_rollback_not_latest", L, { canManage: true });
  assert.match(desktop, /管理页/);
  const remote = formatEvolutionUndoBlockedReason("auto_rollback_not_latest", L, { canManage: false });
  assert.doesNotMatch(remote, /管理页/);
  assert.match(remote, /无法跨版本撤回/);
  const errRemote = classifyEvolutionUndoError(409, "auto_rollback_not_latest", "raw", undefined, L, { canManage: false });
  assert.doesNotMatch(errRemote.message, /管理页/);
});

test("resolveEvolutionCurrentContentState prevents stale or overwritten content from showing as restored", () => {
  // Refresh pending/failed after undo clears currentContent -> hidden.
  assert.deepEqual(
    resolveEvolutionCurrentContentState({ isUndone: true, currentVersion: undefined, currentContent: undefined, undoVersion: 14 }, L),
    { show: false, label: "", isRestored: false },
  );
  // Version matches undoVersion -> restored label.
  assert.deepEqual(
    resolveEvolutionCurrentContentState({ isUndone: true, currentVersion: 14, currentContent: "改前正文", undoVersion: 14 }, L),
    { show: true, label: "恢复后的正文 · v14", isRestored: true },
  );
  // Manually edited after undo (version > undoVersion) -> current content label, not restored.
  assert.deepEqual(
    resolveEvolutionCurrentContentState({ isUndone: true, currentVersion: 15, currentContent: "手改正文", undoVersion: 14 }, L),
    { show: true, label: "当前正文 · v15", isRestored: false },
  );
  // Deleted target -> hidden.
  assert.deepEqual(
    resolveEvolutionCurrentContentState({ isUndone: true, targetMissing: true, currentVersion: 14, currentContent: "x", undoVersion: 14 }, L),
    { show: false, label: "", isRestored: false },
  );
});
