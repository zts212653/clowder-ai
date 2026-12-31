import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { ApiError } from "../src/lib/api/client.ts";
import { friendsApi } from "../src/lib/api/friends.ts";
import { topicsApi } from "../src/lib/api/topics.ts";
import {
  parseDesktopBridgeHash,
  setDesktopBadgeCount,
  setDesktopBridgeForTest,
} from "../src/lib/desktopBridge.ts";
import {
  applyApprovalUpdate,
  buildInboxPendingEntries,
  countUnreadBadgeTopics,
  formatDocumentTitleWithBadge,
  isApprovalSnapshotStale,
  reconcileInboxApprovals,
  resolveTopicAttentionTargets,
  resolveTopicPrimaryAttentionMessageId,
  topicNeedsReadSync,
} from "../src/lib/inbox.ts";
import { computeTopicStatusCounts, filterTopics, EMPTY_TOPIC_FILTER, selectionAfterDelete } from "../src/lib/topicFilter.ts";
import { sidebarAnchorId } from "../src/lib/topicTree.ts";
import { detectTopicAlert, summarizeBrowserAttention } from "../src/lib/notifications.ts";
import { makeApproval, makeMessage, makeTopic } from "./_helpers.ts";

test("quiet descendants are searchable, keep approval cards and anchor to the main topic", () => {
  const root = makeTopic({ id: "root", sourceTopicId: "daily" });
  const sub = makeTopic({ id: "sub", sourceTopicId: root.id, isSubtopic: true, title: "build", status: "error", unreadCount: 1 });
  const list = [sub, root];
  assert.deepEqual(filterTopics(list, [], "", EMPTY_TOPIC_FILTER).pool, [root]);
  assert.deepEqual(filterTopics(list, [], "", EMPTY_TOPIC_FILTER, "", undefined, true).pool, list);
  assert.deepEqual(filterTopics(list, [], "build", EMPTY_TOPIC_FILTER).items, [sub]);
  assert.equal(computeTopicStatusCounts(list, []).unread, 0);
  assert.equal(computeTopicStatusCounts(list, [], undefined, undefined, true).unread, 1);
  assert.equal(sidebarAnchorId(sub.id, list), root.id);
  assert.equal(selectionAfterDelete(list, sub.id), root.id);
  assert.equal(countUnreadBadgeTopics([], list), 0);
  assert.equal(detectTopicAlert(undefined, sub), null);
  assert.equal(summarizeBrowserAttention(list).urgentCount, 0);
  const pending = makeApproval({ topicId: sub.id, status: "pending" });
  assert.deepEqual(buildInboxPendingEntries([pending], list).map((e) => e.approval), [pending]);
  assert.equal(countUnreadBadgeTopics([pending], list), 1);
  assert.equal(computeTopicStatusCounts(list, [], 0, new Map([[sub.id, 1]])).needsReply, 1);
  assert.deepEqual(filterTopics(list, [], "", EMPTY_TOPIC_FILTER, "", new Map([[sub.id, 1]])).pool, list);
  const pinned = { ...sub, pinned: true };
  assert.equal(countUnreadBadgeTopics([], [pinned]), 1);
  assert.equal(summarizeBrowserAttention([pinned]).urgentCount, 1);
});

test("buildInboxPendingEntries deduplicates approvals, propagates attention IDs, and isolates cat-group ping/error", () => {
  const pending = [
    makeApproval({ id: "apr-1", topicId: "t-1", kind: "action", createdAt: "2026-12-17T06:10:00Z" }),
    makeApproval({ id: "apr-2", topicId: "t-2", kind: "decision", createdAt: "2026-12-17T06:15:00Z" }),
    makeApproval({ id: "apr-grp", topicId: "t-grp-ping", kind: "decision", createdAt: "2026-12-17T06:22:00Z" }),
  ];
  const topics = [
    makeTopic({ id: "t-1", status: "needs_reply", needsReplyNote: "待审批", updatedAt: "2026-12-17T06:10:00Z" }),
    makeTopic({ id: "t-2", status: "error", statusNote: "额度耗尽", attentionMessageId: "msg-err-99", attentionAgentId: "claude", attentionAt: "2026-12-17T06:18:00Z", updatedAt: "2026-12-17T06:20:00Z" }),
    makeTopic({ id: "t-err-dm", status: "error", statusNote: "私聊出错", leadAgentId: "antigravity", attentionAt: "2026-12-17T06:11:00Z", updatedAt: "2026-12-17T06:24:00Z" }),
    makeTopic({ id: "t-3", status: "needs_reply", needsReplyNote: "@了你", attentionMessageId: "msg-ping-42", attentionAgentId: "codex", updatedAt: "2026-12-17T06:12:00Z" }),
    makeTopic({ id: "t-4", status: "needs_reply", archived: true, updatedAt: "2026-12-17T06:25:00Z" }),
    makeTopic({ id: "t-grp-ping", externalKey: "clowder:group:rg_1", status: "needs_reply", needsReplyNote: "群 ping", updatedAt: "2026-12-17T06:21:00Z" }),
    makeTopic({ id: "t-grp-err", externalKey: "clowder:group:rg_2", status: "error", statusNote: "群报错", updatedAt: "2026-12-17T06:21:30Z" }),
  ];

  const entries = buildInboxPendingEntries(pending, topics);
  assert.deepEqual(
    entries.map((e) => e.key),
    ["apr:apr-grp", "err:t-2", "apr:apr-2", "ping:t-3", "err:t-err-dm", "apr:apr-1"],
  );
  assert.equal(entries[1].focusMessageId, "msg-err-99");
  assert.equal(entries[1].agentId, "claude");
  assert.equal(entries[1].timestamp, "2026-12-17T06:18:00Z");
  assert.equal(entries[3].focusMessageId, "msg-ping-42");
  assert.equal(entries[3].agentId, "codex");
  assert.equal(entries[4].focusMessageId, undefined);
  assert.equal(entries[4].agentId, undefined);
  assert.equal(entries[4].timestamp, "2026-12-17T06:11:00Z");
});

test("resolveTopicAttentionTargets prioritizes newest pending approvals, attentionMessageId, and timeline fallbacks", () => {
  const tpNeeds = makeTopic({ id: "t-1", status: "needs_reply", needsReplyNote: "待拍板", attentionMessageId: "msg-ping-1" });
  const pending = [
    makeApproval({ id: "a-old", topicId: "t-1", cardMessageId: "msg-card-old", createdAt: "2026-12-22T09:00:00Z" }),
    makeApproval({ id: "a-new", topicId: "t-1", cardMessageId: "msg-card-new", createdAt: "2026-12-22T10:00:00Z" }),
    makeApproval({ id: "a-other", topicId: "t-other", cardMessageId: "msg-card-other", createdAt: "2026-12-22T11:00:00Z" }),
  ];
  assert.deepEqual(resolveTopicAttentionTargets(tpNeeds, pending), ["msg-card-new", "msg-card-old", "msg-ping-1"]);
  assert.equal(resolveTopicPrimaryAttentionMessageId(tpNeeds, pending), "msg-card-new");

  // Error topic ignores DM errors and unrelated approvals; unexpected interruption resolves interrupted msg.
  const tpErr = makeTopic({ id: "t-1", status: "error", attentionMessageId: "msg-err-2" });
  const msgs = [
    makeMessage({ id: "msg-err-1", topicId: "t-1", seq: 1, status: "error" }),
    makeMessage({ id: "msg-dm-err", topicId: "t-1", seq: 2, channel: "dm", status: "error" }),
    makeMessage({ id: "msg-err-2", topicId: "t-1", seq: 3, status: "error" }),
  ];
  assert.deepEqual(resolveTopicAttentionTargets(tpErr, pending, msgs), ["msg-err-2", "msg-err-1"]);

  // DM error summary with attentionAt and empty attentionMessageId must not jump to older public errors.
  const tpDMErr = makeTopic({ id: "t-1", status: "error", attentionAt: "2026-12-22T10:05:00Z" });
  assert.deepEqual(resolveTopicAttentionTargets(tpDMErr, pending, msgs), []);

  const tpInt = makeTopic({ id: "t-int", status: "error", statusNote: "上次运行意外中断" });
  assert.deepEqual(
    resolveTopicAttentionTargets(tpInt, [], [makeMessage({ id: "m-int-1", topicId: "t-int", seq: 2, status: "interrupted" })]),
    ["m-int-1"],
  );

  // Needs-reply without attentionMessageId falls back to pingReason; archived yields empty.
  const tpFallback = makeTopic({ id: "t-2", status: "needs_reply", needsReplyNote: "@了你" });
  assert.deepEqual(
    resolveTopicAttentionTargets(tpFallback, [], [makeMessage({ id: "m2", topicId: "t-2", seq: 2, pingReason: "请拍板" })]),
    ["m2"],
  );
  assert.deepEqual(resolveTopicAttentionTargets(makeTopic({ id: "t-1", status: "needs_reply", archived: true }), pending, msgs), []);
});

test("countUnreadBadgeTopics, topicNeedsReadSync, and formatDocumentTitleWithBadge contracts", () => {
  const approvals = [
    makeApproval({ id: "apr-1", topicId: "t-1" }),
    makeApproval({ id: "apr-2", topicId: "t-1", kind: "decision" }),
    makeApproval({ id: "apr-3", topicId: "t-2", status: "approved" }),
  ];
  const topics = [
    makeTopic({ id: "t-1", status: "needs_reply", unreadCount: 4 }),
    makeTopic({ id: "t-2", status: "idle", unreadCount: 3 }),
    makeTopic({ id: "t-3", status: "error", unreadCount: 0 }),
    makeTopic({ id: "t-4", status: "needs_reply", unreadCount: 0 }),
    makeTopic({ id: "t-5", status: "idle", archived: true, unreadCount: 9 }),
    makeTopic({ id: "t-6", status: "idle", unreadCount: 0 }),
  ];
  assert.equal(countUnreadBadgeTopics(approvals, topics), 4);
  // Active viewed topic skips plain unread (t-2) but keeps explicit inbox attention (t-1).
  assert.equal(countUnreadBadgeTopics(approvals, topics, { activeViewedTopicId: "t-2" }), 3);
  assert.equal(countUnreadBadgeTopics(approvals, topics, { activeViewedTopicId: "t-1" }), 4);

  // Cat-group attention counts when not actively viewed and clears when viewed.
  const grpPing = makeTopic({ id: "g1", externalKey: "clowder:group:g1", status: "needs_reply", unreadCount: 0 });
  const grpErr = makeTopic({ id: "g2", externalKey: "clowder:group:g2", status: "error", unreadCount: 0 });
  assert.equal(countUnreadBadgeTopics([], [grpPing, grpErr]), 2);
  assert.equal(countUnreadBadgeTopics([], [grpPing, grpErr], { activeViewedTopicId: "g1" }), 1);

  assert.equal(topicNeedsReadSync(null), false);
  assert.equal(topicNeedsReadSync(makeTopic({ unreadCount: 2, archived: true })), false);
  assert.equal(topicNeedsReadSync(makeTopic({ unreadCount: 0, status: "needs_reply" })), false);
  assert.equal(topicNeedsReadSync(grpPing), true);
  assert.equal(topicNeedsReadSync(makeTopic({ unreadCount: 0, status: "idle", needsReplyNote: "ping", externalKey: "clowder:friend:d1" })), true);

  assert.equal(formatDocumentTitleWithBadge(0), "Clowder AI");
  assert.equal(formatDocumentTitleWithBadge(Number.NaN), "Clowder AI");
  assert.equal(formatDocumentTitleWithBadge(100), "(99+) Clowder AI");
  assert.equal(formatDocumentTitleWithBadge(3, "猫咖 · Clowder"), "(3) 猫咖 · Clowder");
});

test("guard: document.title writes stay confined to useDesktopWindowAndBadges.ts", () => {
  const srcRoot = path.resolve(import.meta.dirname, "../src");
  const writers: string[] = [];

  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) continue;
      const content = fs.readFileSync(fullPath, "utf8");
      const matches = content.match(/\bdocument\.title\s*=/g);
      if (matches) {
        const rel = path.relative(srcRoot, fullPath).replaceAll(path.sep, "/");
        for (let i = 0; i < matches.length; i++) writers.push(rel);
      }
    }
  };

  walk(srcRoot);
  assert.deepEqual(writers, ["hooks/useDesktopWindowAndBadges.ts"]);

  const hookSource = fs.readFileSync(
    path.join(srcRoot, "hooks/useDesktopWindowAndBadges.ts"),
    "utf8",
  );
  assert.match(
    hookSource,
    /document\.title\s*=\s*formatDocumentTitleWithBadge\(unreadBadgeCount,\s*brandTitle\)/,
  );
});

test("desktopBridge supportsBadge bootstrap flag and POST /badge payload", async (t) => {
  const payload = Buffer.from(
    JSON.stringify({
      bridgeUrl: "http://127.0.0.1:49211",
      token: "tok_badge",
      platform: "darwin",
      canOpenSettings: true,
      supportsBadge: true,
    }),
    "utf8",
  ).toString("base64url");

  const parsed = parseDesktopBridgeHash(`#__clowder_desktop=${payload}`);
  assert.equal(parsed?.supportsBadge, true);

  setDesktopBridgeForTest(parsed);
  t.after(() => setDesktopBridgeForTest(null));
  const calls: Array<{ url: string; method?: string; body?: string; token?: string }> = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url: String(input),
      method: init?.method,
      body: typeof init?.body === "string" ? init.body : undefined,
      token: hdrs["X-Clowder-Desktop-Token"],
    });
    return Response.json({ ok: true, count: 8, label: "8" });
  });

  assert.equal(await setDesktopBadgeCount(8.9), true);
  assert.equal(await setDesktopBadgeCount(-4), true);
  assert.equal(calls[0].url, "http://127.0.0.1:49211/badge");
  assert.equal(calls[0].token, "tok_badge");
  assert.equal(calls[0].body, JSON.stringify({ count: 8 }));
  assert.equal(calls[1].body, JSON.stringify({ count: 0 }));
});

test("muted topics silence alerts/badges/attention while preserving pending approvals in inbox", () => {
  const working = makeTopic({ id: "t-muted", status: "working", muted: true });
  assert.equal(detectTopicAlert(working, makeTopic({ id: "t-muted", status: "idle", muted: true })), null);
  assert.equal(detectTopicAlert(working, makeTopic({ id: "t-muted", status: "error", statusNote: "boom", muted: true })), null);
  assert.equal(detectTopicAlert(working, makeTopic({ id: "t-muted", status: "needs_reply", needsReplyNote: "@你", muted: true })), null);

  const mutedWork = makeTopic({ id: "t-mw", status: "needs_reply", needsReplyNote: "普通提醒", unreadCount: 4, muted: true });
  const mutedErr = makeTopic({ id: "t-me", status: "error", statusNote: "报错", unreadCount: 2, muted: true });
  const mutedGroup = makeTopic({ id: "t-mg", externalKey: "clowder:group:rg1", status: "needs_reply", unreadCount: 9, muted: true });
  const active = makeTopic({ id: "t-ok", status: "idle", unreadCount: 1 });
  const mutedApproval = makeApproval({ id: "apr-muted", topicId: "t-mw", status: "pending" });

  // Browser favicon dot ignores muted urgent/error topics.
  assert.deepEqual(summarizeBrowserAttention([mutedWork, mutedErr, mutedGroup, active]), {
    urgentCount: 0,
    hasError: false,
  });

  // Inbox keeps structured approval cards on muted topics (annotated with topicMuted), skips muted plain ping/error.
  const entries = buildInboxPendingEntries([mutedApproval], [mutedWork, mutedErr, mutedGroup, active]);
  assert.deepEqual(entries.map((e) => [e.key, e.topicMuted]), [["apr:apr-muted", true]]);
  const serverMutedApproval = makeApproval({ id: "apr-remote-muted", topicId: "t-unlisted", topicMuted: true, status: "pending" });
  const remoteEntries = buildInboxPendingEntries([serverMutedApproval], []);
  assert.deepEqual(remoteEntries.map((e) => [e.key, e.topicMuted]), [["apr:apr-remote-muted", true]]);

  // Global OS/titlebar unread badge excludes muted topics even with unread, @me, error, or approvals.
  assert.equal(countUnreadBadgeTopics([mutedApproval], [mutedWork, mutedErr, mutedGroup, active]), 1);
  assert.equal(countUnreadBadgeTopics([mutedApproval, serverMutedApproval], [mutedWork, mutedErr, mutedGroup]), 0);
});

test("updateTopic and updateFriend reject legacy HTTP 200 responses that ignore muted", async (t) => {
  let responseBody: unknown = {};
  t.mock.method(globalThis, "fetch", async () => Response.json(responseBody));

  // Legacy host omits `muted` field on PATCH /topics/{id}: must throw MUTE_UNSUPPORTED instead of reporting success.
  responseBody = { id: "t-1", title: "Legacy" };
  await assert.rejects(
    () => topicsApi.updateTopic("t-1", { muted: true }),
    (err: unknown) => err instanceof ApiError && err.code === "MUTE_UNSUPPORTED",
  );
  // Non-mute patches on legacy host still succeed normally.
  const renamed = await topicsApi.updateTopic("t-1", { title: "Legacy" });
  assert.equal(renamed.id, "t-1");
  // Updated host returning matching `muted` succeeds for both true and false.
  responseBody = { id: "t-1", title: "Updated", muted: true };
  assert.equal((await topicsApi.updateTopic("t-1", { muted: true })).muted, true);

  // Legacy host omits `muted` on PATCH /friends/{id}: must throw MUTE_UNSUPPORTED.
  responseBody = { friends: [{ deviceId: "dev-b", name: "Bob" }] };
  await assert.rejects(
    () => friendsApi.updateFriend("dev-b", { muted: true }),
    (err: unknown) => err instanceof ApiError && err.code === "MUTE_UNSUPPORTED",
  );
  responseBody = { friends: [{ deviceId: "dev-b", name: "Bob", muted: true }] };
  const snap = await friendsApi.updateFriend("dev-b", { muted: true });
  assert.equal(snap.friends[0].muted, true);
});

test("reconcileInboxApprovals and applyApprovalUpdate prevent stale snapshots from resurrecting settled decisions", () => {
  const pendingAt100 = makeApproval({
    id: "apr-1",
    topicId: "t-1",
    kind: "decision",
    status: "pending",
    updatedAt: "2026-12-31T10:00:00.100Z",
  });
  const settledAt100 = { ...pendingAt100, status: "approved" as const, decidedBy: "手机端" };
  const settledAt200 = { ...settledAt100, updatedAt: "2026-12-31T10:00:00.200Z" };
  const revertedAt300 = { ...pendingAt100, updatedAt: "2026-12-31T10:00:00.300Z" };

  // Settled beats older or equal-timestamp pending; strictly newer revert-to-pending is still allowed.
  assert.equal(isApprovalSnapshotStale(settledAt200, pendingAt100), true);
  assert.equal(isApprovalSnapshotStale(settledAt100, pendingAt100), true);
  assert.equal(isApprovalSnapshotStale(pendingAt100, settledAt100), false);
  assert.equal(isApprovalSnapshotStale(settledAt200, revertedAt300), false);

  // Stale GET /inbox snapshot arriving after in-flight SSE approval_updated keeps apr-1 settled.
  const reconciled = reconcileInboxApprovals([pendingAt100], [], [settledAt200]);
  assert.deepEqual(reconciled.pending, []);
  assert.deepEqual(reconciled.handled.map((a) => a.id), ["apr-1"]);

  // Late stale pending SSE event never resurrects settled approval.
  const afterStale = applyApprovalUpdate(reconciled, pendingAt100);
  assert.equal(afterStale, reconciled);
});
