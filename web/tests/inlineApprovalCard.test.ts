import assert from "node:assert/strict";
import test from "node:test";
import type { ApprovalOption } from "../src/lib/api.ts";
import {
  appendReplacementRequest,
  approvalWorks,
  buildDecisionSkipSubmission,
  classifyApprovalState, classifyApprovalRisk, partitionApprovalPreview, stripLegacyRecSuffix,
  clearApprovalDraft,
  getApprovalDraft,
  hasPinnedWork,
  resetApprovalDraftStoreForTest,
  resolveApprovalDraftKey,
  resolveDecisionForm,
  resolvePickedOptionId,
  subscribeApprovalDraft,
  updateApprovalDraft,
} from "../src/lib/approvalCard.ts";
import { relayClient } from "../src/lib/relayClient.ts";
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
  assert.deepEqual(form("", " draft ").submission, { decision: "steer", reason: "draft" });
  assert.deepEqual(buildDecisionSkipSubmission(), { decision: "skip" });
  for (const id of ["", "opt-2"]) {
    const limit = "🐱".repeat(500);
    assert.equal(form(id, ` ${limit} `).submission?.reason, limit);
    assert.equal(form(id, `${limit}文`).submission, null);
  }
});

test("classifyApprovalState distinguishes all 6 approval and decision states", () => {
  assert.equal(classifyApprovalState(makeDecision({ status: "steered", decisionReason: "意见" })), "custom_reply");
  assert.equal(classifyApprovalState(makeDecision({ status: "skipped" })), "skipped");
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

test("resolvePickedOptionId handles default, explicit choice, cleared choice, and stale option ids", () => {
  const withNote = { options: TEST_OPTIONS, allowNote: true };
  const noNote = { options: TEST_OPTIONS, allowNote: false };
  const noRec = { options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], allowNote: false };

  // allowNote defaults to empty; explicit cleared "" stays "".
  assert.equal(resolvePickedOptionId(withNote, undefined), "");
  assert.equal(resolvePickedOptionId(withNote, ""), "");
  assert.equal(resolvePickedOptionId(withNote, "opt-2"), "opt-2");
  // Stale id falls back to default ("" when allowNote, recommended/first otherwise).
  assert.equal(resolvePickedOptionId(withNote, "deleted-opt"), "");
  assert.equal(resolvePickedOptionId(noNote, undefined), "");
  assert.equal(resolvePickedOptionId(noNote, ""), "");
  assert.equal(resolvePickedOptionId(noNote, "opt-2"), "opt-2");
  assert.equal(resolvePickedOptionId(noNote, "deleted-opt"), "");
  assert.equal(resolvePickedOptionId(noRec, undefined), "");
  assert.equal(resolvePickedOptionId({ options: [], allowNote: false }, undefined), "");

  // Restored cleared choice with note submits as custom reply instead of picking default.
  const picked = resolvePickedOptionId(withNote, "");
  assert.deepEqual(
    resolveDecisionForm({ options: TEST_OPTIONS, allowNote: true, pickedOptId: picked, customNote: "改方案 C" }).submission,
    { decision: "steer", reason: "改方案 C" },
  );
});

function withLocalStorage(storage: Storage | null, fn: () => void) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      if (!storage) throw new Error("SecurityError");
      return storage;
    },
  });
  resetApprovalDraftStoreForTest();
  try {
    fn();
  } finally {
    resetApprovalDraftStoreForTest();
    if (prev) Object.defineProperty(globalThis, "localStorage", prev);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
}

test("approval draft per-key store persists, isolates hosts, syncs subscribers, and survives storage errors", () => {
  const origRemote = relayClient.isRemoteMode;
  const origActive = relayClient.getActiveHostId;
  try {
    relayClient.isRemoteMode = () => false;
    relayClient.getActiveHostId = () => "";
    assert.equal(resolveApprovalDraftKey(""), "");
    const kLocal = resolveApprovalDraftKey("apr-1");
    const kHostA = resolveApprovalDraftKey("apr-1", "host-A");
    assert.notEqual(kLocal, kHostA);
    relayClient.isRemoteMode = () => true;
    relayClient.getActiveHostId = () => "";
    assert.equal(resolveApprovalDraftKey("apr-1"), "");
    relayClient.getActiveHostId = () => "host-C";
    assert.equal(resolveApprovalDraftKey("apr-1"), "clowder-approval-draft:v1:host-C:apr-1");
  } finally {
    relayClient.isRemoteMode = origRemote;
    relayClient.getActiveHostId = origActive;
  }

  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  } as Storage;

  withLocalStorage(storage, () => {
    const kA = resolveApprovalDraftKey("a", "h1");
    const kB = resolveApprovalDraftKey("b", "h1");
    let hitsA = 0;
    const unsub = subscribeApprovalDraft(kA, () => { hitsA += 1; });

    // Persist explicit cleared choice + whitespace text across reload; A/B keys stay isolated.
    updateApprovalDraft(kA, () => ({ pickedOptId: "", customNote: "  keep  ", rejectOpen: true, rejectReason: "\n" }));
    updateApprovalDraft(kB, () => ({ customNote: "other" }));
    assert.equal(hitsA, 1);
    resetApprovalDraftStoreForTest();
    assert.deepEqual(getApprovalDraft(kA), { pickedOptId: "", customNote: "  keep  ", rejectOpen: true, rejectReason: "\n" });
    assert.deepEqual(getApprovalDraft(kB), { customNote: "other" });

    // Clear even when uncached removes persisted key so reload never resurrects it.
    clearApprovalDraft(kA);
    assert.equal(getApprovalDraft(kA), undefined);
    assert.equal(map.has(kA), false);
    assert.equal(getApprovalDraft(kB)?.customNote, "other");
    unsub();
  });

  // Storage throwing keeps active in-memory edits without crashing.
  withLocalStorage(null, () => {
    const k = resolveApprovalDraftKey("mem");
    updateApprovalDraft(k, () => ({ customNote: "still-here" }));
    assert.equal(getApprovalDraft(k)?.customNote, "still-here");
    clearApprovalDraft(k);
    assert.equal(getApprovalDraft(k), undefined);
  });
});

test("risk rows lead without changing legacy option identity or ordinary action previews", () => {
  const row = { label: "Cost", value: "Irreversible", tone: "risk" as const };
  const detail = { label: "Target", value: "Memory" };
  const preview = [detail, row];
  assert.deepEqual(partitionApprovalPreview(preview), { risks: [row], rest: [detail] });
  assert.equal(classifyApprovalRisk({ actionType: "evolution.apply", preview }), true);
  assert.equal(classifyApprovalRisk({ actionType: "evolution.apply", preview: [detail] }), false);
  assert.equal(classifyApprovalRisk({ actionType: "friend.send" }), true);
  assert.equal(classifyApprovalRisk({ actionType: "decision.choice" }), false);
  assert.equal(stripLegacyRecSuffix("方案 A（推荐）"), "方案 A");
  assert.equal(stripLegacyRecSuffix("A (Recommended)"), "A");
  assert.equal(stripLegacyRecSuffix("推荐算法"), "推荐算法");
});
