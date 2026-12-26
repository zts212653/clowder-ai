import assert from "node:assert/strict";
import test from "node:test";
import {
  HISTORY_WINDOW_INITIAL,
  HISTORY_WINDOW_STEP,
  createInitialWindowAnchor,
  dismissSeqJumpToast,
  expandStartIndexForTarget,
  fetchMessagesToSeq,
  findTimelineItemIndex,
  focusWindowStartIndex,
  makeWindowAnchorAtIndex,
  maxPositiveSeq,
  mergePrependedMessages,
  minPositiveSeq,
  reconcilePagedSnapshot,
  resolveWindowStartIndex,
  runSeqJumpBackfill,
  showSeqJumpFeedback,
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

test("expandStartIndexForTarget expands only when target is hidden above current start", () => {
  // Already visible at index 250 when startIndex is 246
  assert.equal(expandStartIndexForTarget(246, 250), null);

  // Hidden at index 50 -> includes 10 items of context above (start at 40)
  assert.equal(expandStartIndexForTarget(246, 50), 40);

  // Hidden near index 3 -> clamps context start to 0
  assert.equal(expandStartIndexForTarget(246, 3), 0);

  // Redirected search expands top-anchored history before consuming the focus request.
  const items = Array.from({ length: 90 }, (_, i) => ({ kind: "message" as const, message: { id: String(i) } }));
  const redirects = new Map([["work", "4"]]);
  const first = focusWindowStartIndex(items, 50, "work", redirects);
  assert.equal(first.target, "4");
  assert.equal(first.nextStartIndex, 0);
  assert.deepEqual(focusWindowStartIndex(items, first.nextStartIndex, "work", redirects), {
    target: "4",
    nextStartIndex: null,
  });
});

test("top-anchored window stays fixed across tail appends, short-topic growth, and background prepends", () => {
  const initialItems = makeItems(60);
  const fresh = createInitialWindowAnchor("t1");
  assert.equal(resolveWindowStartIndex(fresh, "t1", initialItems), 60 - HISTORY_WINDOW_INITIAL);

  // Anchor at index 44 (m44). Tail appends NEVER evict m44 or shift startIndex.
  const anchored = makeWindowAnchorAtIndex("t1", initialItems, 44);
  const appended = [
    ...initialItems,
    { kind: "message" as const, message: { id: "m60", seq: 61 } },
    { kind: "message" as const, message: { id: "m61", seq: 62 } },
  ];
  assert.equal(resolveWindowStartIndex(anchored, "t1", appended), 44);

  // Background prepend of 20 older items shifts m44 to index 64, keeping the exact same mounted top row.
  const olderBg: WindowableItem[] = Array.from({ length: 20 }, (_, i) => ({
    kind: "message",
    message: { id: `old-${i}`, seq: i - 20 },
  }));
  assert.equal(resolveWindowStartIndex(anchored, "t1", [...olderBg, ...appended]), 64);

  // Short topic anchored at m0 stays at index 0 even after growing past HISTORY_WINDOW_INITIAL.
  const shortItems = makeItems(10);
  const shortAnchored = makeWindowAnchorAtIndex("t2", shortItems, 0);
  assert.equal(resolveWindowStartIndex(shortAnchored, "t2", makeItems(24)), 0);

  // Topic switch immediately resets to tail window for the new topic.
  assert.equal(resolveWindowStartIndex(anchored, "other-topic", appended), appended.length - HISTORY_WINDOW_INITIAL);
});

test("top-anchored window reveals one server page step and falls back by seq if startId is deleted", () => {
  const baseItems: WindowableItem[] = Array.from({ length: 60 }, (_, i) => ({
    kind: "message",
    message: { id: `m${100 + i}`, seq: 100 + i },
  }));
  // User at index 0 requested a server page (+HISTORY_WINDOW_STEP).
  const waitingServer = makeWindowAnchorAtIndex("t1", baseItems, 0, HISTORY_WINDOW_STEP);
  assert.equal(resolveWindowStartIndex(waitingServer, "t1", baseItems), 0);

  // Server prepends 60 older messages (m40..m99) and a live message (m160) arrives simultaneously.
  const older: WindowableItem[] = Array.from({ length: 60 }, (_, i) => ({
    kind: "message",
    message: { id: `m${40 + i}`, seq: 40 + i },
  }));
  const merged = [...older, ...baseItems, { kind: "message" as const, message: { id: "m160", seq: 160 } }];
  // m100 moved to index 60 -> reveal 40 older items -> startIndex becomes 20 (keeping 20 buffered locally).
  assert.equal(resolveWindowStartIndex(waitingServer, "t1", merged), 20);

  // If the anchored message itself is deleted, startSeq keeps the boundary at the next surviving item.
  const anchoredAt120 = makeWindowAnchorAtIndex("t1", baseItems, 20);
  const without120 = baseItems.filter((item) => item.kind === "message" && item.message?.id !== "m120");
  assert.equal(resolveWindowStartIndex(anchoredAt120, "t1", without120), 20);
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
