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
  classifyEvolutionUndoError,
  diffEvolutionText,
  formatEvolutionTargetFallback,
  formatEvolutionUndoBlockedReason,
  formatEvolutionVersionLabel,
  getEvolutionApprovalGate,
  getEvolutionApprovalStatusLabel,
  parseEvolutionPayloadDelete,
} from "../src/lib/evolutionDiff.ts";

const L = (zh: string, _en: string) => zh;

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
      moveId: "mem_123",
    }),
  };
  assert.equal(classifyApprovalState(failedApr), "approved");
  assert.equal(parseEvolutionExecResult(failedApr.execResultJson)?.moveId, "mem_123");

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

test("parseEvolutionPayloadDelete safely detects permanent deletion flags", () => {
  assert.equal(parseEvolutionPayloadDelete(undefined), false);
  assert.equal(parseEvolutionPayloadDelete(""), false);
  assert.equal(parseEvolutionPayloadDelete("{bad json"), false);
  assert.equal(parseEvolutionPayloadDelete(JSON.stringify({ delete: false })), false);
  assert.equal(parseEvolutionPayloadDelete(JSON.stringify({ delete: "true" })), false);
  assert.equal(parseEvolutionPayloadDelete(JSON.stringify({ targetType: "memory", delete: true })), true);
});

test("getEvolutionApprovalGate separates remote restrictions and prevents blind approval", () => {
  // Remote delete is independently flagged so ordinary remote approvals can be toggled separately later.
  const remoteDelete = getEvolutionApprovalGate({
    isRemote: true,
    isDelete: true,
    loading: false,
    loadError: "",
    hasDetail: true,
    expectedVersion: 5,
  });
  assert.equal(remoteDelete.canApprove, false);
  assert.equal(remoteDelete.remoteDeleteBlocked, true);
  assert.equal(remoteDelete.remoteBlocked, true);
  assert.equal(remoteDelete.blockReason, "remote_delete");

  const remoteEdit = getEvolutionApprovalGate({
    isRemote: true,
    isDelete: false,
    loading: false,
    loadError: "",
    hasDetail: false,
    expectedVersion: undefined,
  });
  assert.equal(remoteEdit.canApprove, false);
  assert.equal(remoteEdit.remoteDeleteBlocked, false);
  assert.equal(remoteEdit.remoteBlocked, true);
  assert.equal(remoteEdit.blockReason, "remote_readonly");

  const localLoading = getEvolutionApprovalGate({
    isRemote: false,
    isDelete: false,
    loading: true,
    loadError: "",
    hasDetail: false,
    expectedVersion: undefined,
  });
  assert.equal(localLoading.canApprove, false);
  assert.equal(localLoading.blockReason, "loading");

  const localErr = getEvolutionApprovalGate({
    isRemote: false,
    isDelete: false,
    loading: false,
    loadError: "403 forbidden",
    hasDetail: false,
    expectedVersion: undefined,
  });
  assert.equal(localErr.canApprove, false);
  assert.equal(localErr.blockReason, "load_error");

  const localMissingVer = getEvolutionApprovalGate({
    isRemote: false,
    isDelete: false,
    loading: false,
    loadError: "",
    hasDetail: true,
    expectedVersion: undefined,
  });
  assert.equal(localMissingVer.canApprove, false);
  assert.equal(localMissingVer.blockReason, "load_error");

  const localReady = getEvolutionApprovalGate({
    isRemote: false,
    isDelete: false,
    loading: false,
    loadError: "",
    hasDetail: true,
    expectedVersion: 7,
  });
  assert.equal(localReady.canApprove, true);
  assert.equal(localReady.blockReason, null);
});

test("getEvolutionApprovalStatusLabel maps auto_updated and undone consistently", () => {
  assert.equal(getEvolutionApprovalStatusLabel("auto_updated", "succeeded", L), "自动更新");
  assert.equal(getEvolutionApprovalStatusLabel("undone", "succeeded", L), "已撤回");
  assert.equal(getEvolutionApprovalStatusLabel("approved", "failed", L), "已批准 · 执行失败");
  assert.equal(getEvolutionApprovalStatusLabel("approved", "succeeded", L), "已批准");
  assert.equal(getEvolutionApprovalStatusLabel("rejected", undefined, L), "已拒绝");
  assert.equal(getEvolutionApprovalStatusLabel("canceled", undefined, L), "已撤回");
  assert.equal(getEvolutionApprovalStatusLabel("pending", undefined, L), "待审批");
});
