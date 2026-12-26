import assert from "node:assert/strict";
import test from "node:test";
import type { ApprovalOption } from "../src/lib/api.ts";
import {
  appendReplacementRequest,
  approvalWorks,
  buildDecisionSkipSubmission,
  classifyApprovalState,
  hasPinnedWork,
  resolveDecisionForm,
} from "../src/lib/approvalCard.ts";
import { makeApproval } from "./_helpers.ts";

const TEST_OPTIONS: ApprovalOption[] = [
  { id: "opt-1", label: "方案 A（推荐）", recommended: true },
  { id: "opt-2", label: "方案 B" },
];

const makeDecision = (overrides: Parameters<typeof makeApproval>[0] = {}) =>
  makeApproval({
    id: "apr-dec-1",
    kind: "decision",
    actionType: "decision.choice",
    options: TEST_OPTIONS,
    ...overrides,
  });

test("decision drafts follow the choice, clear selection, or skip independently", () => {
  const form = (pickedOptId: string, customNote: string, allowNote = true) =>
    resolveDecisionForm({ options: TEST_OPTIONS, pickedOptId, customNote, allowNote });
  assert.equal(form("", "  ").canSubmit, false);
  const choice = { decision: "choose", option: "opt-1" };
  assert.deepEqual(form("opt-1", " ").submission, choice);
  assert.deepEqual(form("opt-1", "draft", false).submission, choice);
  assert.deepEqual(form("opt-1", " draft ").submission, { ...choice, reason: "draft" });
  assert.deepEqual(form("", " draft ").submission, { decision: "reject", reason: "draft" });
  assert.deepEqual(buildDecisionSkipSubmission(), { decision: "reject", reason: "" });
  for (const id of ["", "opt-2"]) {
    const limit = "🐱".repeat(500);
    assert.equal(form(id, ` ${limit} `).submission?.reason, limit);
    assert.equal(form(id, `${limit}文`).submission, null);
  }
});

test("classifyApprovalState distinguishes all 6 approval and decision states", () => {
  assert.equal(classifyApprovalState(makeDecision({ status: "pending" })), "pending");
  assert.equal(classifyApprovalState(makeDecision({ status: "approved" })), "approved");
  assert.equal(classifyApprovalState(makeDecision({ status: "canceled" })), "canceled");
  assert.equal(classifyApprovalState(makeDecision({ status: "rejected", decisionReason: " 改方案 C " })), "custom_reply");
  assert.equal(classifyApprovalState(makeDecision({ status: "rejected", decisionReason: "   " })), "skipped");
  assert.equal(classifyApprovalState(makeApproval({ status: "rejected", decisionReason: "暂不需要" })), "rejected");
});

test("decision materials preserve pinned order, tolerate malformed payloads, and never select newer versions", () => {
  const workRefs = ["b", "a"].map((workId) => ({ workId, title: workId, kind: "html", version: 2 }));
  const payloadJson = JSON.stringify({ workRefs });
  assert.deepEqual(approvalWorks(makeDecision({ payloadJson })), workRefs);
  assert.deepEqual(approvalWorks(makeApproval({ payloadJson })), []);
  for (const bad of ["", "{}", "{", '{"workRefs":[null,{}]}']) {
    assert.deepEqual(approvalWorks(makeDecision({ payloadJson: bad })), []);
  }

  const ref = { workId: "wk_1", version: 1 };
  const versions = [{ version: 2 }, { version: 1 }];
  assert.ok(hasPinnedWork({ id: "wk_1", versions }, ref));
  assert.ok(!hasPinnedWork({ id: "wk_1", versions: versions.slice(0, 1) }, ref));
  assert.ok(!hasPinnedWork({ id: "wk_2", versions }, ref));

  const draft = appendReplacementRequest("draft", "UX v1");
  assert.equal(draft, "draft\nUX v1");
  assert.equal(appendReplacementRequest(draft, "UX v1"), draft);
});

test("evolution approval footer opens details with host options in both pending and settled states", () => {
  const pending = makeApproval({ actionType: "evolution.apply", status: "pending" });
  const settled = makeApproval({
    actionType: "evolution.apply",
    status: "approved",
    execStatus: "succeeded",
    decidedBy: "system:evolution-auto",
  });
  assert.equal(classifyApprovalState(pending), "pending");
  assert.equal(classifyApprovalState(settled), "auto_updated");
});
