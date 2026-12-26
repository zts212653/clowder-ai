import assert from "node:assert/strict";
import test from "node:test";
import {
  HISTORY_WINDOW_AFTER_CONTEXT,
  HISTORY_WINDOW_CONTEXT,
  HISTORY_WINDOW_INITIAL,
  HISTORY_WINDOW_STEP,
  HISTORY_WINDOW_TRIM_LIMIT,
  createInitialWindowAnchor,
  dismissSeqJumpToast,
  fetchMessagesToSeq,
  findTimelineItemIndex,
  focusWindowRange,
  makeWindowAnchorAtRange,
  maxPositiveSeq,
  mergePrependedMessages,
  minPositiveSeq,
  reconcilePagedSnapshot,
  resolveJumpWindowRange,
  resolveWindowRange,
  runSeqJumpBackfill,
  showSeqJumpFeedback,
  stepWindowEarlier,
  stepWindowNewer,
  type SeqLoadResult,
  type WindowableItem,
} from "../src/lib/historyWindow.ts";
import { getToasts, resetToastsForTest } from "../src/lib/toast.ts";

function makeItems(count: number, seqOffset = 1): WindowableItem[] {
  return Array.from({ length: count }, (_, i) =>
    i === 5
      ? {
          kind: "dm_group",
          id: "dm-m5",
          messages: [
            { id: "m5", seq: seqOffset + i },
            { id: "m5b", seq: seqOffset + i },
          ],
        }
      : {
          kind: "message",
          message: { id: `m${i}`, seq: seqOffset + i },
        },
  );
}

test("findTimelineItemIndex locates both regular messages and grouped dm ids", () => {
  const items = makeItems(20);
  assert.equal(findTimelineItemIndex(items, "m0"), 0);
  assert.equal(findTimelineItemIndex(items, "dm-m5"), 5);
  assert.equal(findTimelineItemIndex(items, "m5b"), 5);
  assert.equal(findTimelineItemIndex(items, "missing"), -1);
});

test("resolveJumpWindowRange expands nearby jumps and recenters bounded slices on deep jumps", () => {
  // Already visible inside [246, 280) -> no change
  assert.equal(resolveJumpWindowRange({ startIndex: 246, endIndex: 280 }, 250, 300), null);

  // Nearby jump within max span keeps tail attached
  assert.deepEqual(resolveJumpWindowRange({ startIndex: 74, endIndex: 90 }, 10, 90), {
    startIndex: 0,
    endIndex: 90,
  });

  // Deep jump in 2,420-item timeline recenters to bounded window around target instead of mounting tail
  assert.deepEqual(resolveJumpWindowRange({ startIndex: 2404, endIndex: 2420 }, 499, 2420), {
    startIndex: 499 - HISTORY_WINDOW_CONTEXT,
    endIndex: 499 + HISTORY_WINDOW_AFTER_CONTEXT + 1,
  });

  // Subsequent deep jump to seq 10 recenters to [0, 40)
  assert.deepEqual(resolveJumpWindowRange({ startIndex: 489, endIndex: 530 }, 9, 2420), {
    startIndex: 0,
    endIndex: 9 + HISTORY_WINDOW_AFTER_CONTEXT + 1,
  });

  // Deep jump near tail snaps back to tail-attached endIndex
  assert.deepEqual(resolveJumpWindowRange({ startIndex: 0, endIndex: 40 }, 2410, 2420), {
    startIndex: 2400,
    endIndex: 2420,
  });

  // Redirected search updates window before consuming focus request
  const items = Array.from({ length: 90 }, (_, i) => ({ kind: "message" as const, message: { id: String(i) } }));
  const redirects = new Map([["work", "4"]]);
  const first = focusWindowRange(items, { startIndex: 50, endIndex: 90 }, "work", redirects);
  assert.equal(first.target, "4");
  assert.deepEqual(first.nextRange, { startIndex: 0, endIndex: 90 });
  assert.deepEqual(focusWindowRange(items, first.nextRange, "work", redirects), {
    target: "4",
    nextRange: null,
  });
});

test("bidirectional window anchors stay fixed across tail appends, prepends, deletions, and stepping", () => {
  const initialItems = makeItems(60);
  const fresh = createInitialWindowAnchor("t1");
  assert.deepEqual(resolveWindowRange(fresh, "t1", initialItems), {
    startIndex: 60 - HISTORY_WINDOW_INITIAL,
    endIndex: 60,
  });

  // Tail-attached anchor at m44 never evicts m44 and follows tail appends.
  const anchored = makeWindowAnchorAtRange("t1", initialItems, 44);
  const appended = [
    ...initialItems,
    { kind: "message" as const, message: { id: "m60", seq: 61 } },
    { kind: "message" as const, message: { id: "m61", seq: 62 } },
  ];
  assert.deepEqual(resolveWindowRange(anchored, "t1", appended), { startIndex: 44, endIndex: 62 });

  // Bounded historical anchor [10, 30) shifts both boundaries cleanly on prepend and ignores tail appends.
  const bounded = makeWindowAnchorAtRange("t1", initialItems, 10, 30);
  const olderBg: WindowableItem[] = Array.from({ length: 20 }, (_, i) => ({
    kind: "message",
    message: { id: `old-${i}`, seq: i - 20 },
  }));
  assert.deepEqual(resolveWindowRange(bounded, "t1", [...olderBg, ...appended]), {
    startIndex: 30,
    endIndex: 50,
  });

  // Deleting endId falls back cleanly via endSeq.
  const withoutEnd = initialItems.filter((item) => item.kind !== "message" || item.message?.id !== "m30");
  assert.deepEqual(resolveWindowRange(bounded, "t1", withoutEnd), { startIndex: 10, endIndex: 30 });

  // Stepping earlier/newer trims the far edge past trim limit when allowed and snaps near tail.
  assert.deepEqual(stepWindowEarlier({ startIndex: 100, endIndex: 340 }, 500, true), {
    startIndex: 60,
    endIndex: 60 + HISTORY_WINDOW_TRIM_LIMIT,
  });
  assert.deepEqual(stepWindowNewer({ startIndex: 100, endIndex: 340 }, 500, true), {
    startIndex: 140,
    endIndex: 380,
  });
  assert.deepEqual(stepWindowNewer({ startIndex: 100, endIndex: 450 }, 500, false), {
    startIndex: 100,
    endIndex: 500,
  });

  // Topic switch resets to tail window for the new topic.
  assert.deepEqual(resolveWindowRange(anchored, "other-topic", appended), {
    startIndex: appended.length - HISTORY_WINDOW_INITIAL,
    endIndex: appended.length,
  });
});

test("top-anchored window reveals one server page step and falls back by seq if startId is deleted", () => {
  const baseItems: WindowableItem[] = Array.from({ length: 60 }, (_, i) => ({
    kind: "message",
    message: { id: `m${100 + i}`, seq: 100 + i },
  }));
  // User at index 0 requested a server page (+HISTORY_WINDOW_STEP) while bounded at endIndex 40.
  const waitingServer = makeWindowAnchorAtRange("t1", baseItems, 0, 40, HISTORY_WINDOW_STEP);
  assert.deepEqual(resolveWindowRange(waitingServer, "t1", baseItems), { startIndex: 0, endIndex: 40 });

  // Server prepends 60 older messages (m40..m99) and a live message (m160) arrives simultaneously.
  const older: WindowableItem[] = Array.from({ length: 60 }, (_, i) => ({
    kind: "message",
    message: { id: `m${40 + i}`, seq: 40 + i },
  }));
  const merged = [...older, ...baseItems, { kind: "message" as const, message: { id: "m160", seq: 160 } }];
  // m100 moved to index 60 -> reveal 40 older items -> [20, 100) preserving endId=m140.
  assert.deepEqual(resolveWindowRange(waitingServer, "t1", merged), { startIndex: 20, endIndex: 100 });

  // If the anchored message itself is deleted, startSeq keeps the boundary at the next surviving item.
  const anchoredAt120 = makeWindowAnchorAtRange("t1", baseItems, 20);
  const without120 = baseItems.filter((item) => item.kind === "message" && item.message?.id !== "m120");
  assert.deepEqual(resolveWindowRange(anchoredAt120, "t1", without120), { startIndex: 20, endIndex: 59 });
});

test("reconcilePagedSnapshot prevents page gaps, deleted resurrection, and promoted/stale streaming artifacts", () => {
  const mk = (id: string, seq: number, status = "complete") => ({ id, seq, status });
  const prev1to60 = Array.from({ length: 60 }, (_, i) => mk(`m${i + 1}`, i + 1));

  // 1. Gap across page boundary (cached 1..60 vs latest 62..121 hasMore=true): replace instead of dropping 61.
  const latest62to121 = Array.from({ length: 60 }, (_, i) => mk(`m${62 + i}`, 62 + i));
  const gapRes = reconcilePagedSnapshot(prev1to60, false, latest62to121, true, { rawSnapshot: latest62to121 });
  assert.equal(gapRes.keptOlder, false);
  assert.equal(gapRes.hasMore, true);
  assert.equal(gapRes.oldestSeq, 62);
  assert.equal(gapRes.items.length, 60);

  // 2. Full window (hasMore=false) after server deleted seq 1: never resurrect deleted older message.
  const latest2to60 = prev1to60.slice(1);
  const delRes = reconcilePagedSnapshot(prev1to60, false, latest2to60, false, { rawSnapshot: latest2to60 });
  assert.equal(delRes.keptOlder, false);
  assert.equal(delRes.hasMore, false);
  assert.deepEqual([delRes.items[0].id, delRes.items.length], ["m2", 59]);

  // 3. Promoted empty streaming message (same id moved from seq 60 -> 61 complete) & floating empty streaming seq helper.
  const prevWithEmpty60 = [...prev1to60.slice(0, 59), mk("m-stream", 60, "streaming")];
  const latestPromoted = [
    ...Array.from({ length: 10 }, (_, i) => mk(`m${51 + i}`, 51 + i)),
    mk("m-stream", 61, "complete"),
  ];
  const promoRes = reconcilePagedSnapshot(prevWithEmpty60, false, latestPromoted, true, { rawSnapshot: latestPromoted });
  assert.equal(promoRes.keptOlder, true);
  assert.equal(promoRes.items.filter((m) => m.id === "m-stream").length, 1);
  assert.equal(promoRes.items.find((m) => m.id === "m-stream")?.seq, 61);
  assert.equal(promoRes.items.find((m) => m.id === "m-stream")?.status, "complete");

  // minPositiveSeq ignores floating empty streaming position at tail; mergePrependedMessages keeps current on id collision.
  const floated = [mk("m5", 5), mk("m6", 6), mk("empty-wait", 2, "streaming")];
  assert.equal(minPositiveSeq(floated), 2);
  assert.equal(maxPositiveSeq(floated), 6);
  const merged = mergePrependedMessages([{ id: "m5", seq: 5, status: "old" }], [{ id: "m5", seq: 5, status: "new" }]);
  assert.equal(merged[0].status, "new");
});

test("fetchMessagesToSeq bounds deep paging and handles cap/missing/error/stale/non-advancing", async () => {
  const makeRange = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => ({ id: `m${from + i}`, seq: from + i }));
  let stale = false;
  const cases: Array<{
    name: string;
    oldestSeq: number;
    targetSeq: number;
    hasMore: boolean;
    fetchPage: (p: { afterSeq: number; beforeSeq: number; limit: number }) => Promise<{ messages: Array<{ id: string; seq: number }>; hasMore?: boolean }>;
    wantStatus: SeqLoadResult;
    wantLen: number;
    wantCalls: number;
  }> = [
    {
      name: "capped at 10x200",
      oldestSeq: 2406, targetSeq: 10, hasMore: true,
      fetchPage: async ({ afterSeq, beforeSeq, limit }) => {
        const hi = beforeSeq - 1;
        const lo = Math.max(afterSeq + 1, hi - limit + 1);
        return { messages: makeRange(lo, hi), hasMore: lo > afterSeq + 1 };
      },
      wantStatus: "capped", wantLen: 2000, wantCalls: 10,
    },
    {
      name: "missing deleted target",
      oldestSeq: 60, targetSeq: 50, hasMore: true,
      fetchPage: async () => ({ messages: [{ id: "m55", seq: 55 }], hasMore: false }),
      wantStatus: "missing", wantLen: 1, wantCalls: 1,
    },
    {
      name: "non-advancing seq stops safely",
      oldestSeq: 60, targetSeq: 10, hasMore: true,
      fetchPage: async () => ({ messages: [{ id: "m60", seq: 60 }], hasMore: true }),
      wantStatus: "missing", wantLen: 0, wantCalls: 1,
    },
    {
      name: "network error",
      oldestSeq: 60, targetSeq: 10, hasMore: true,
      fetchPage: async () => { throw new Error("boom"); },
      wantStatus: "error", wantLen: 0, wantCalls: 1,
    },
    {
      name: "stale aborts without committing",
      oldestSeq: 60, targetSeq: 10, hasMore: true,
      fetchPage: async () => { stale = true; return { messages: makeRange(1, 59), hasMore: false }; },
      wantStatus: "stale", wantLen: 0, wantCalls: 1,
    },
  ];
  for (const c of cases) {
    stale = false;
    let calls = 0;
    const res = await fetchMessagesToSeq({
      targetSeq: c.targetSeq, oldestSeq: c.oldestSeq, hasMore: c.hasMore,
      isStale: () => stale,
      fetchPage: async (p) => { calls += 1; return c.fetchPage(p); },
    });
    assert.equal(res.status, c.wantStatus, c.name);
    assert.equal(res.messages.length, c.wantLen, c.name);
    assert.equal(calls, c.wantCalls, c.name);
  }
});

test("seq jump feedback covers deleted/newer/empty-window/capped/error and clears lingering toast", async () => {
  const jumpToast = () => getToasts().find((t) => t.key === "chat-jump-seq");
  const rows: Array<{ result: SeqLoadResult; target: number; maxLoaded: number; tone?: string; titleRe?: RegExp; hasAction: boolean }> = [
    { result: "found", target: 10, maxLoaded: 100, hasAction: false },
    { result: "stale", target: 10, maxLoaded: 100, hasAction: false },
    { result: "missing", target: 50, maxLoaded: 100, tone: "warning", titleRe: /删除|deleted/, hasAction: false },
    { result: "missing", target: 120, maxLoaded: 100, tone: "warning", titleRe: /尚未同步|synced/, hasAction: true },
    { result: "missing", target: 130, maxLoaded: 0, tone: "warning", titleRe: /尚未同步|synced/, hasAction: true },
    { result: "capped", target: 10, maxLoaded: 2400, tone: "info", titleRe: /2,000/, hasAction: true },
    { result: "error", target: 10, maxLoaded: 100, tone: "error", titleRe: /失败|Failed/, hasAction: true },
  ];
  for (const r of rows) {
    resetToastsForTest();
    let retries = 0;
    showSeqJumpFeedback(r.result, r.target, r.maxLoaded, () => { retries += 1; });
    const cur = jumpToast();
    if (!r.tone) {
      assert.equal(cur, undefined);
      continue;
    }
    assert.equal(cur?.tone, r.tone);
    assert.match(cur?.title ?? "", r.titleRe!);
    assert.equal(Boolean(cur?.action), r.hasAction);
    if (r.hasAction) {
      cur?.action?.onClick();
      assert.equal(retries, 1);
    }
  }

  let handled = 0;
  runSeqJumpBackfill({
    targetSeq: 50, hasSeqLoaded: false, loadToSeq: async () => "found",
    isCurrent: () => true, onStale: () => {}, onHandled: () => { handled += 1; }, getMaxLoadedSeq: () => 100,
  });
  assert.equal(jumpToast(), undefined, "starting new focus must immediately clear lingering jump toast");
  await Promise.resolve();
  assert.equal(handled, 0);
  showSeqJumpFeedback("error", 10, 100);
  dismissSeqJumpToast();
  assert.equal(jumpToast(), undefined);
});
