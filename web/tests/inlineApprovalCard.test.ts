import assert from "node:assert/strict";
import test from "node:test";
import type { ApprovalOption } from "../src/lib/api.ts";
import {
  DECISION_NOTE_MAX_RUNES,
  DECISION_NOTE_WARN_REMAINING,
  appendReplacementRequest,
  approvalWorks,
  profileRounds,
  buildDecisionSkipSubmission,
  classifyApprovalState, classifyApprovalRisk, partitionApprovalPreview, stripLegacyRecSuffix,
  clearApprovalDraft,
  getApprovalDraft,
  hasDecisionArchiveDetails,
  hasPinnedWork,
  resolveApprovalDraftKey,
  resolveDecisionForm,
  resolvePickedOptionId,
} from "../src/lib/approvalCard.ts";
import { relayClient } from "../src/lib/relayClient.ts";
import { makeApproval, makeMessage } from "./_helpers.ts";

test("profile rounds include only visible cards from the same topic, sender and turn", () => {
  const cards = ["old", "one", "two", "memory", "other", "hidden"].map(id => makeApproval({
    id, topicId: "t", kind: "action", actionType: "evolution.apply", agentId: "sender",
    sourceMessageId: id === "other" ? "other" : "turn", cardMessageId: id,
    status: id === "old" ? "approved" : "pending",
    payloadJson: JSON.stringify({ targetType: id === "memory" ? "memory" : "profile",
      targetId: id === "old" ? "one" : id, fields: ["summary", "strengths"], baseVersion: 2 }),
  }));
  const items = cards.slice(0, -1).map(a => ({
    kind: "message" as const, message: makeMessage({ id: a.id, topicId: a.topicId, senderType: "system", approvalId: a.id }),
  }));
  const rounds = profileRounds(items, id => cards.find(a => a.id === id));
  assert.deepEqual(rounds.get("two")?.map(r => r.approval.id), ["one", "two"]);
  assert.equal(rounds.has("memory"), false);
  assert.equal(rounds.get("other")?.length, 1);
});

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
  assert.equal(DECISION_NOTE_MAX_RUNES, 2000);
  assert.equal(DECISION_NOTE_WARN_REMAINING, 200);
  for (const id of ["", "opt-2"]) {
    const limit = "🐱".repeat(2000);
    const exact = form(id, ` ${limit} `);
    assert.equal(exact.submission?.reason, limit);
    assert.equal(exact.excess, 0);
    const over = form(id, `${limit}文`);
    assert.equal(over.submission, null);
    assert.equal(over.excess, 1);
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
  try {
    fn();
  } finally {
    if (prev) Object.defineProperty(globalThis, "localStorage", prev);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
}

test("approval draft storage isolates hosts, reads persisted drafts, clears cleanly, and survives storage errors", () => {
  const origRemote = relayClient.isRemoteMode;
  const origActive = relayClient.getActiveHostId;
  try {
    relayClient.isRemoteMode = () => false;
    relayClient.getActiveHostId = () => "";
    assert.equal(resolveApprovalDraftKey(""), "");
    assert.notEqual(resolveApprovalDraftKey("apr-1"), resolveApprovalDraftKey("apr-1", "host-A"));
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
    map.set(kA, JSON.stringify({ pickedOptId: "", customNote: "  keep  ", rejectOpen: true, rejectReason: "\n" }));
    map.set(kB, JSON.stringify({ customNote: "other" }));
    assert.deepEqual(getApprovalDraft(kA), { pickedOptId: "", customNote: "  keep  ", rejectOpen: true, rejectReason: "\n" });
    assert.deepEqual(getApprovalDraft(kB), { customNote: "other" });
    clearApprovalDraft(kA);
    assert.equal(getApprovalDraft(kA), undefined);
    assert.equal(map.has(kA), false);
    assert.equal(getApprovalDraft(kB)?.customNote, "other");
  });

  withLocalStorage(null, () => {
    const k = resolveApprovalDraftKey("mem");
    assert.equal(getApprovalDraft(k), undefined);
    assert.doesNotThrow(() => clearApprovalDraft(k));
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
  assert.equal(hasDecisionArchiveDetails({ summary: "  ", options: [], preview: [] }), false);
  assert.equal(hasDecisionArchiveDetails({ summary: "背景", options: [], preview: [] }), true);
  assert.equal(hasDecisionArchiveDetails({ summary: "", options: TEST_OPTIONS, preview: [] }), true);
  assert.equal(hasDecisionArchiveDetails({ summary: "", options: [], preview: [row] }), true);
});
