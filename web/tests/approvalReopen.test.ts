import assert from "node:assert/strict";
import test from "node:test";
import {
  EVOLUTION_APPLY_ACTION,
  classifyApprovalState,
  isReopenableApproval,
} from "../src/lib/approvalCard.ts";
import {
  approvalBelongsToPending, buildInboxPendingEntries, countUnreadBadgeTopics,
  resolveTopicAttentionTargets, resolveTopicPrimaryAttentionMessageId,
} from "../src/lib/inbox.ts";
import { makeApproval, makeTopic } from "./_helpers.ts";

const legacyFailedEvolution = () =>
  makeApproval({
    id: "apr-legacy",
    topicId: "t-legacy",
    kind: "action",
    actionType: EVOLUTION_APPLY_ACTION,
    status: "approved",
    execStatus: "failed",
    reopenable: true,
    execError: "起草基线已过期（期望 v3，当前 v5），请基于最新正文重新确认",
    title: "更新成员画像：宪宪 · 分工摘要",
  });

test("isReopenableApproval requires the server reopenable flag on an approved action card", () => {
  assert.equal(isReopenableApproval(legacyFailedEvolution()), true);
  // Same shape without the server flag is not actionable.
  assert.equal(isReopenableApproval({ ...legacyFailedEvolution(), reopenable: undefined }), false);

  // Not approved, or not failed.
  assert.equal(isReopenableApproval(makeApproval({ kind: "action", actionType: EVOLUTION_APPLY_ACTION, status: "pending" })), false);
  assert.equal(isReopenableApproval(makeApproval({ kind: "action", actionType: EVOLUTION_APPLY_ACTION, status: "approved", execStatus: "succeeded" })), false);
  assert.equal(isReopenableApproval(makeApproval({ kind: "action", actionType: EVOLUTION_APPLY_ACTION, status: "approved", execStatus: "none" })), false);
  assert.equal(isReopenableApproval(makeApproval({ kind: "action", actionType: EVOLUTION_APPLY_ACTION, status: "rejected" })), false);
  assert.equal(isReopenableApproval(makeApproval({ kind: "action", actionType: EVOLUTION_APPLY_ACTION, status: "canceled" })), false);

  // Other action types keep the terminal "execution failed" presentation.
  assert.equal(isReopenableApproval(makeApproval({ kind: "action", actionType: "schedule.create", status: "approved", execStatus: "failed" })), false);
  // Decision cards are never reopenable.
  assert.equal(isReopenableApproval(makeApproval({ kind: "decision", actionType: EVOLUTION_APPLY_ACTION, status: "approved", execStatus: "failed" })), false);

  // The state classifier must still report "approved" (the card is approved; reopen is a UI affordance).
  assert.equal(classifyApprovalState(legacyFailedEvolution()), "approved");
});

test("buildInboxPendingEntries surfaces approved+failed evolution cards as needs re-confirm", () => {
  const legacy = legacyFailedEvolution();
  const topics = [makeTopic({ id: "t-legacy", status: "idle" })];

  const entries = buildInboxPendingEntries([legacy], topics);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].approval, legacy);
  assert.equal(entries[0].kind, "action");
  assert.match(entries[0].title, /待重新确认/);
  assert.equal(entries[0].badgeLabel, "待重新确认");
  assert.equal(entries[0].focusMessageId, legacy.cardMessageId || legacy.sourceMessageId || undefined);
  // Inbox badge counts it as attention-worthy.
  assert.equal(countUnreadBadgeTopics([legacy], topics), 1);

  // Other approved+failed action cards stay out of the pending list (history only).
  const other = makeApproval({ id: "apr-other", topicId: "t-other", actionType: "schedule.create", status: "approved", execStatus: "failed" });
  assert.deepEqual(buildInboxPendingEntries([other], [makeTopic({ id: "t-other" })]), []);
  assert.equal(countUnreadBadgeTopics([other], [makeTopic({ id: "t-other" })]), 0);

  // Once reopened (pending), it is a normal pending card again with its original title.
  const reopened = { ...legacy, status: "pending" as const, execStatus: "none" as const, execError: "" };
  const pendingEntries = buildInboxPendingEntries([reopened], topics);
  assert.equal(pendingEntries.length, 1);
  assert.equal(pendingEntries[0].title, legacy.title);
  assert.equal(pendingEntries[0].badgeLabel, reopened.actionLabel);
});

test("a topic with a needs-re-confirm card is not duplicated as a generic ping row", () => {
  const legacy = legacyFailedEvolution();
  const topics = [makeTopic({ id: "t-legacy", status: "needs_reply", needsReplyNote: "@了你" })];
  const entries = buildInboxPendingEntries([legacy], topics);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, "action");
});

test("notification clicks focus the recoverable card until it settles, then fall back to the ping", () => {
  const card = { ...legacyFailedEvolution(), cardMessageId: "review", sourceMessageId: "draft" };
  const topic = makeTopic({ id: card.topicId, status: "needs_reply", attentionMessageId: "ping" });
  const unrelated = { ...card, id: "other", topicId: "other-topic", cardMessageId: "elsewhere" };
  assert.equal(resolveTopicPrimaryAttentionMessageId(topic, [unrelated, card]), "review");
  assert.deepEqual(resolveTopicAttentionTargets(topic, [card]), ["review", "ping"]);
  assert.equal(resolveTopicPrimaryAttentionMessageId(topic, [{ ...card, cardMessageId: "" }]), "draft");
  assert.equal(resolveTopicPrimaryAttentionMessageId(topic, [{ ...card, execStatus: "succeeded", reopenable: false }]), "ping");
  // The server never marks a non-evolution card reopenable; a stale flag is not trusted either.
  assert.equal(resolveTopicPrimaryAttentionMessageId(topic, [{ ...card, actionType: "schedule.create" }]), "ping");
});
test("approvalBelongsToPending keeps the live SSE merge in sync with the server inbox", () => {
  // Pending cards and reopenable evolution cards go to the pending list; everything else to history.
  assert.equal(approvalBelongsToPending(makeApproval({ status: "pending" })), true);
  assert.equal(approvalBelongsToPending(legacyFailedEvolution()), true);
  // Non-evolution failed cards stay in history (not reopenable, may have side effects).
  assert.equal(approvalBelongsToPending(makeApproval({ actionType: "schedule.create", status: "approved", execStatus: "failed" })), false);
  // Applied / rejected / canceled / undone evolution cards stay in history.
  assert.equal(approvalBelongsToPending(makeApproval({ actionType: EVOLUTION_APPLY_ACTION, status: "approved", execStatus: "succeeded" })), false);
  assert.equal(approvalBelongsToPending(makeApproval({ actionType: EVOLUTION_APPLY_ACTION, status: "rejected" })), false);
  assert.equal(approvalBelongsToPending(makeApproval({ actionType: EVOLUTION_APPLY_ACTION, status: "canceled" })), false);
  assert.equal(approvalBelongsToPending(makeApproval({ kind: "decision", status: "approved" })), false);
});

test("the server reopenable flag is authoritative over the shape heuristic", () => {
  // Server says a card is not reopenable (ordinary failure / already applied / target gone):
  // the client must not offer re-confirmation even though the shape looks like a stale card.
  const notActionable = { ...legacyFailedEvolution(), reopenable: false };
  assert.equal(isReopenableApproval(notActionable), false);
  assert.equal(approvalBelongsToPending(notActionable), false);
  assert.deepEqual(buildInboxPendingEntries([notActionable], [makeTopic({ id: notActionable.topicId })]), []);
  // Server says it is reopenable: trust it regardless of the heuristic.
  const actionable = makeApproval({ kind: "action", actionType: EVOLUTION_APPLY_ACTION, status: "approved", execStatus: "failed", reopenable: true });
  assert.equal(isReopenableApproval(actionable), true);
  assert.equal(approvalBelongsToPending(actionable), true);
  // No flag at all: the client must NOT infer reopenability from the shape alone.
  const { reopenable: _omit, ...noFlag } = legacyFailedEvolution();
  assert.equal(isReopenableApproval(noFlag), false);
  assert.equal(approvalBelongsToPending(noFlag), false);
});
