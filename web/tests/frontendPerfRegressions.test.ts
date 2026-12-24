import assert from "node:assert/strict";
import test from "node:test";
import { captureTimelineSnapshot } from "../src/components/chat/chatTimelineScrollHelpers.ts";
import {
  mergePrependedMessages,
  reconcilePagedSnapshot,
} from "../src/lib/historyWindow.ts";
import type { Message, SuggestTask } from "../src/lib/api.ts";
import { createSuggestTaskRefreshController } from "../src/lib/smartGroups.ts";
import {
  applyTopicStreamEvent,
  reconcileTopicMessagesSnapshot,
  sortTimelineMessages,
  type TopicStreamEvent,
} from "../src/lib/topicStream.ts";
import {
  createTopicStreamBatcher,
  resolveStreamingMarkdownThrottleMs,
  type StreamAgentTouch,
} from "../src/lib/topicStreamBatcher.ts";
import {
  observeVisibleTooltipAnchor,
  repositionTooltipElement,
} from "../src/lib/tooltip.ts";
import {
  HTML_THUMB_OBSERVER_ROOT_MARGIN,
  observeHtmlThumbVisibility,
} from "../src/lib/workThumbScale.ts";

function makeMessage(overrides: Partial<Message>): Message {
  return {
    id: overrides.id ?? "m1",
    topicId: overrides.topicId ?? "t1",
    seq: overrides.seq ?? 1,
    senderType: overrides.senderType ?? "agent",
    agentId: overrides.agentId ?? "antigravity",
    content: overrides.content ?? "",
    thinking: overrides.thinking,
    toolEvents: overrides.toolEvents,
    status: overrides.status ?? "streaming",
    streamRev: overrides.streamRev,
    createdAt: overrides.createdAt ?? "2026-12-20T00:00:00Z",
  };
}

function makeSuggestTask(status: SuggestTask["status"], runId = "run-1"): SuggestTask {
  return {
    projectId: "proj-1",
    runId,
    agentId: "antigravity",
    status,
    stage: status === "done" ? "completed" : "grouping",
    processedTopics: status === "done" ? 10 : 4,
    totalTopics: 10,
    elapsedMs: 1200,
    options: { scope: "ungrouped", mode: "prefer_existing", granularity: "auto" },
    assignments: [],
    otherGroup: "其他",
  };
}

// ---------------------------------------------------------------------------
// P2-1: GlobalTooltip zero idle rAF + skip redundant CSS var writes
// ---------------------------------------------------------------------------

test("observeVisibleTooltipAnchor runs zero rAF while stationary, coalesces resize into one rAF, and hides on disconnect", () => {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevDocument = g.document;
  const prevRO = g.ResizeObserver;
  const prevMO = g.MutationObserver;

  const rafQueue = new Map<number, () => void>();
  let nextRaf = 1;
  let rafScheduledCount = 0;
  let roCb: (() => void) | null = null;
  let moCb: (() => void) | null = null;
  let roDisconnected = false;
  let moDisconnected = false;

  class MockRO {
    constructor(cb: () => void) {
      roCb = cb;
    }
    observe() {}
    disconnect() {
      roDisconnected = true;
    }
  }
  const moObserved: Array<{ target: unknown; opts: unknown }> = [];
  class MockMO {
    constructor(cb: () => void) {
      moCb = cb;
    }
    observe(target: unknown, opts: unknown) {
      moObserved.push({ target, opts });
    }
    disconnect() {
      moDisconnected = true;
    }
  }

  let anchorVisibility = "visible";
  g.window = {
    innerWidth: 1200,
    innerHeight: 800,
    getComputedStyle: () => ({ visibility: anchorVisibility, display: "block" }),
    requestAnimationFrame: (cb: () => void) => {
      rafScheduledCount += 1;
      const id = nextRaf++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue.delete(id);
    },
  };
  const body = {};
  g.document = { body };
  g.ResizeObserver = MockRO;
  g.MutationObserver = MockMO;

  try {
    const styleVars = new Map<string, string>();
    let setPropertyCount = 0;
    const tipEl = {
      getBoundingClientRect: () => ({ width: 140, height: 34, top: 0, left: 0, bottom: 34, right: 140 }),
      style: {
        getPropertyValue: (k: string) => styleVars.get(k) ?? "",
        setProperty: (k: string, v: string) => {
          setPropertyCount += 1;
          styleVars.set(k, v);
        },
      },
    } as unknown as HTMLElement;

    let anchorTop = 200;
    let anchorLeft = 400;
    let connected = true;
    const parentBox = { parentElement: body };
    const anchor = {
      parentElement: parentBox,
      get isConnected() {
        return connected;
      },
      getBoundingClientRect: () => ({
        top: anchorTop,
        left: anchorLeft,
        width: 28,
        height: 28,
        bottom: anchorTop + 28,
      }),
    } as unknown as Element;

    // Initial position writes once; repeating at same coordinates writes zero times.
    assert.equal(repositionTooltipElement(tipEl, anchor), true);
    assert.equal(setPropertyCount, 2);
    assert.equal(repositionTooltipElement(tipEl, anchor), true);
    assert.equal(setPropertyCount, 2, "unchanged tooltip coordinates must not rewrite CSS custom properties");

    let invalidated = 0;
    const stop = observeVisibleTooltipAnchor(tipEl, anchor, () => {
      invalidated += 1;
    });

    // Stationary hover: zero rAF scheduled; anchor + ancestors are observed for style/class/hidden.
    assert.equal(rafScheduledCount, 0);
    assert.ok(
      moObserved.some((entry) => entry.target === anchor),
      "MutationObserver must observe style/class/hidden on the anchor element",
    );
    assert.ok(
      moObserved.some((entry) => entry.target === parentBox),
      "MutationObserver must observe style/class/hidden on anchor ancestors",
    );

    // Burst of layout mutations coalesces to one non-recursive rAF.
    anchorTop = 240;
    roCb?.();
    roCb?.();
    assert.equal(rafScheduledCount, 1);
    let [cb] = Array.from(rafQueue.values());
    rafQueue.clear();
    cb();
    assert.equal(rafScheduledCount, 1, "sync callback must not reschedule itself");
    assert.equal(styleVars.get("--tip-y"), "199px");

    // Moving anchor via style.left triggers attribute mutation -> single rAF repositions tooltip.
    anchorLeft = 530;
    moCb?.();
    assert.equal(rafScheduledCount, 2);
    [cb] = Array.from(rafQueue.values());
    rafQueue.clear();
    cb();
    assert.equal(styleVars.get("--tip-x"), "474px");

    // Hiding anchor via visibility:hidden invalidates tooltip on next sync.
    anchorVisibility = "hidden";
    moCb?.();
    [cb] = Array.from(rafQueue.values());
    rafQueue.clear();
    cb();
    assert.equal(invalidated, 1);
    anchorVisibility = "visible";

    // Disconnecting anchor hides immediately without scheduling any rAF.
    connected = false;
    moCb?.();
    assert.equal(invalidated, 2);
    assert.equal(rafScheduledCount, 3);

    stop();
    assert.equal(roDisconnected, true);
    assert.equal(moDisconnected, true);
  } finally {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
    if (prevDocument === undefined) delete g.document;
    else g.document = prevDocument;
    if (prevRO === undefined) delete g.ResizeObserver;
    else g.ResizeObserver = prevRO;
    if (prevMO === undefined) delete g.MutationObserver;
    else g.MutationObserver = prevMO;
  }
});

// ---------------------------------------------------------------------------
// P2-2: Single-rAF topic stream batcher & long Markdown throttle
// ---------------------------------------------------------------------------

test("topicStreamBatcher renders first token immediately, coalesces same-frame deltas, and settles done synchronously in order", () => {
  const scheduled = new Map<number, () => void>();
  let nextFrameId = 1;
  let canceledCount = 0;
  const flushes: Array<{ events: TopicStreamEvent[]; touches: StreamAgentTouch[] }> = [];

  const batcher = createTopicStreamBatcher({
    scheduleFrame: (cb) => {
      const id = nextFrameId++;
      scheduled.set(id, cb);
      return id;
    },
    cancelFrame: (id) => {
      if (scheduled.delete(id)) canceledCount += 1;
    },
    onFlush: (events, touches) => {
      flushes.push({ events, touches });
    },
  });

  // 1. message_created flushes synchronously.
  batcher.enqueue({ type: "message_created", message: makeMessage({ id: "m1", seq: 2 }) });
  assert.equal(flushes.length, 1);
  assert.equal(scheduled.size, 0);

  // 2. First non-empty text delta flushes immediately (zero first-token frame delay).
  batcher.enqueue(
    {
      type: "delta",
      delta: {
        messageId: "m1",
        agentId: "antigravity",
        kind: "text",
        text: "首",
        rev: 1,
        timestamp: "2026-12-20T00:00:01.000Z",
      },
    },
    { agentId: "antigravity", messageId: "m1", timestamp: "2026-12-20T00:00:01.000Z" },
  );
  assert.equal(flushes.length, 2);
  assert.equal(scheduled.size, 0);

  // 3. 30 subsequent same-frame deltas coalesce into exactly ONE scheduled rAF and ONE touch.
  for (let i = 2; i <= 31; i += 1) {
    const ts = `2026-12-20T00:00:${String(i).padStart(2, "0")}.000Z`;
    batcher.enqueue(
      {
        type: "delta",
        delta: {
          messageId: "m1",
          agentId: "antigravity",
          kind: "text",
          text: `[${i}]`,
          rev: i,
          timestamp: ts,
        },
      },
      { agentId: "antigravity", messageId: "m1", timestamp: ts },
    );
  }
  assert.equal(flushes.length, 2, "subsequent deltas wait for single animation frame");
  assert.equal(scheduled.size, 1, "at most one frame scheduled at a time");

  // Trigger the animation frame.
  const [frameCb] = Array.from(scheduled.values());
  scheduled.clear();
  frameCb();

  assert.equal(flushes.length, 3);
  assert.equal(flushes[2].events.length, 30);
  assert.equal(flushes[2].touches.length, 1);
  assert.equal(flushes[2].touches[0].timestamp, "2026-12-20T00:00:31.000Z");

  // Verify applying all flushed events produces exact content with zero dropped or duplicated chars.
  let items: Message[] = [];
  for (const batch of flushes) {
    for (const ev of batch.events) {
      items = applyTopicStreamEvent(items, ev);
    }
  }
  const expectedTail = Array.from({ length: 30 }, (_, idx) => `[${idx + 2}]`).join("");
  assert.equal(items[0].content, `首${expectedTail}`);
  assert.equal(items[0].streamRev, 31);

  // 4. Queued delta followed by message_done flushes synchronously in strict order and cancels pending rAF.
  batcher.enqueue({
    type: "delta",
    delta: { messageId: "m1", agentId: "antigravity", kind: "text", text: "尾", rev: 32 },
  });
  assert.equal(scheduled.size, 1);
  batcher.enqueue({
    type: "message_done",
    message: makeMessage({
      id: "m1",
      seq: 2,
      status: "complete",
      content: `首${expectedTail}尾`,
      streamRev: 32,
    }),
  });
  assert.equal(canceledCount, 1);
  assert.equal(scheduled.size, 0);
  assert.equal(flushes.length, 4);
  assert.deepEqual(
    flushes[3].events.map((e) => e.type),
    ["delta", "message_done"],
  );
});

test("topicStreamBatcher preserves raw streamRev for snapshot reconciliation and stops cleanly on clearPending/dispose", () => {
  const scheduled = new Map<number, () => void>();
  let nextFrameId = 1;
  const activeSyncEvents: TopicStreamEvent[] = [];
  const flushes: TopicStreamEvent[][] = [];

  const batcher = createTopicStreamBatcher({
    scheduleFrame: (cb) => {
      const id = nextFrameId++;
      scheduled.set(id, cb);
      return id;
    },
    cancelFrame: (id) => {
      scheduled.delete(id);
    },
    onFlush: (events) => {
      flushes.push(events);
    },
  });

  const dispatch = (ev: TopicStreamEvent) => {
    activeSyncEvents.push(ev);
    batcher.enqueue(ev);
  };

  dispatch({ type: "delta", delta: { messageId: "m1", agentId: "a1", kind: "text", text: "A", rev: 1 } });
  dispatch({ type: "delta", delta: { messageId: "m1", agentId: "a1", kind: "text", text: "B", rev: 2 } });
  dispatch({ type: "delta", delta: { messageId: "m1", agentId: "a1", kind: "text", text: "C", rev: 3 } });

  // Snapshot returns covering rev=1 ("A") while rev=2..3 are still pending in the rAF batch.
  assert.equal(scheduled.size, 1);
  batcher.clearPending();
  assert.equal(scheduled.size, 0);

  const snapshot = [makeMessage({ id: "m1", seq: 1, content: "A", streamRev: 1 })];
  const reconciled = reconcileTopicMessagesSnapshot(snapshot, activeSyncEvents);
  assert.equal(reconciled[0].content, "ABC", "must neither duplicate A nor drop B/C");
  assert.equal(reconciled[0].streamRev, 3);

  // Dispose ignores subsequent events and leaves no pending frame.
  batcher.dispose();
  const prevFlushCount = flushes.length;
  batcher.enqueue({ type: "delta", delta: { messageId: "m2", agentId: "a1", kind: "text", text: "X", rev: 1 } });
  assert.equal(flushes.length, prevFlushCount);
  assert.equal(scheduled.size, 0);
});

test("resolveStreamingMarkdownThrottleMs keeps short replies at 0ms and scales smoothly for long streaming text", () => {
  assert.equal(resolveStreamingMarkdownThrottleMs(0), 0);
  assert.equal(resolveStreamingMarkdownThrottleMs(760), 0);
  assert.equal(resolveStreamingMarkdownThrottleMs(2399), 0);
  assert.ok(resolveStreamingMarkdownThrottleMs(3000) > 0);
  assert.ok(resolveStreamingMarkdownThrottleMs(8000) >= resolveStreamingMarkdownThrottleMs(3000));
  assert.ok(resolveStreamingMarkdownThrottleMs(22800) >= resolveStreamingMarkdownThrottleMs(8000));
});

// ---------------------------------------------------------------------------
// P2-3: WorkCard off-screen HTML iframe unmounting
// ---------------------------------------------------------------------------

test("observeHtmlThumbVisibility keeps active iframe count bounded across 100 HTML cards scrolling through viewport", () => {
  const prevIO = (globalThis as Record<string, unknown>).IntersectionObserver;
  type MockEntry = { target: Element; isIntersecting: boolean };
  const observers: Array<{
    target: Element | null;
    rootMargin?: string;
    disconnected: boolean;
    cb: (entries: MockEntry[]) => void;
  }> = [];

  class MockIntersectionObserver {
    record: (typeof observers)[number];
    constructor(cb: (entries: MockEntry[]) => void, opts?: { rootMargin?: string }) {
      this.record = { target: null, rootMargin: opts?.rootMargin, disconnected: false, cb };
      observers.push(this.record);
    }
    observe(target: Element) {
      this.record.target = target;
    }
    disconnect() {
      this.record.disconnected = true;
    }
  }

  (globalThis as Record<string, unknown>).IntersectionObserver = MockIntersectionObserver;
  try {
    const totalCards = 100;
    const viewportSize = 6;
    const mounted = Array.from({ length: totalCards }, () => false);
    const cleanups: Array<() => void> = [];

    for (let i = 0; i < totalCards; i += 1) {
      const fakeEl = { id: `card-${i}` } as unknown as Element;
      cleanups.push(
        observeHtmlThumbVisibility(fakeEl, (visible) => {
          mounted[i] = visible;
        }),
      );
    }

    assert.equal(observers.length, totalCards);
    assert.equal(observers[0].rootMargin, HTML_THUMB_OBSERVER_ROOT_MARGIN);

    // Scroll viewport window from card 0 down to card 99.
    for (let start = 0; start < totalCards; start += viewportSize) {
      const end = Math.min(totalCards, start + viewportSize);
      for (let i = 0; i < totalCards; i += 1) {
        const obs = observers[i];
        assert.equal(obs.disconnected, false, "observer must remain active after first intersection");
        const inView = i >= start && i < end;
        if (mounted[i] !== inView) {
          obs.cb([{ target: obs.target!, isIntersecting: inView }]);
        }
      }
      const activeCount = mounted.filter(Boolean).length;
      assert.ok(
        activeCount <= viewportSize,
        `expected <= ${viewportSize} mounted iframes, got ${activeCount} at offset ${start}`,
      );
    }

    // Scroll back to top: card 0 remounts cleanly while card 99 unmounts.
    observers[99].cb([{ target: observers[99].target!, isIntersecting: false }]);
    observers[0].cb([{ target: observers[0].target!, isIntersecting: true }]);
    assert.equal(mounted[99], false);
    assert.equal(mounted[0], true);

    for (const stop of cleanups) stop();
    assert.ok(observers.every((o) => o.disconnected));
  } finally {
    if (prevIO === undefined) delete (globalThis as Record<string, unknown>).IntersectionObserver;
    else (globalThis as Record<string, unknown>).IntersectionObserver = prevIO;
  }
});

test("observeHtmlThumbVisibility binds IntersectionObserver root to nearest nested scroll container so rootMargin buffers scrolling", () => {
  const g = globalThis as Record<string, unknown>;
  const prevIO = g.IntersectionObserver;
  const prevWindow = g.window;
  const prevDocument = g.document;
  let capturedOpts: { root?: Element | null; rootMargin?: string } | undefined;

  class MockIO {
    constructor(_cb: unknown, opts?: { root?: Element | null; rootMargin?: string }) {
      capturedOpts = opts;
    }
    observe() {}
    disconnect() {}
  }

  const body = { parentElement: null };
  const worksBody = { id: "works-body", parentElement: body };
  const grid = { id: "works-grid", parentElement: worksBody };
  const thumbHost = { id: "thumb-host", parentElement: grid } as unknown as Element;

  g.IntersectionObserver = MockIO;
  g.document = { body, documentElement: {} };
  g.window = {
    getComputedStyle: (el: unknown) =>
      el === worksBody
        ? { overflowY: "auto", overflowX: "hidden", overflow: "auto" }
        : { overflowY: "visible", overflowX: "visible", overflow: "visible" },
  };
  try {
    const stop = observeHtmlThumbVisibility(thumbHost, () => {});
    assert.equal(capturedOpts?.root, worksBody, "must observe against nested scroll container");
    assert.equal(capturedOpts?.rootMargin, HTML_THUMB_OBSERVER_ROOT_MARGIN);
    stop();
  } finally {
    if (prevIO === undefined) delete g.IntersectionObserver;
    else g.IntersectionObserver = prevIO;
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
    if (prevDocument === undefined) delete g.document;
    else g.document = prevDocument;
  }
});

// ---------------------------------------------------------------------------
// P2-4: TopicGroups slow-poll version race -> final state guaranteed
// ---------------------------------------------------------------------------

test("suggestTaskRefreshController coalesces overlapping slow polls/events and always lands the final done state", async () => {
  type Deferred = { resolve: (t: SuggestTask) => void; reject: (err: unknown) => void };
  const inflightCalls: Deferred[] = [];
  const applied: SuggestTask[] = [];

  const controller = createSuggestTaskRefreshController<SuggestTask>(
    () =>
      new Promise<SuggestTask>((resolve, reject) => {
        inflightCalls.push({ resolve, reject });
      }),
    (_projectId, task) => {
      applied.push(task);
    },
  );

  // Trigger 8 overlapping refreshes (simulating slow responses colliding with 3s polls + SSE events).
  const p1 = controller.refresh("proj-1");
  for (let i = 0; i < 7; i += 1) {
    void controller.refresh("proj-1");
  }
  assert.equal(inflightCalls.length, 1, "overlapping refreshes coalesce into a single in-flight request");

  // First slow response returns stale "running"; because newer refreshes arrived in-flight,
  // controller must immediately fire one trailing fetch to capture the final state.
  inflightCalls[0].resolve(makeSuggestTask("running"));
  await p1;
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(applied.length, 1);
  assert.equal(applied[0].status, "running");
  assert.equal(inflightCalls.length, 2, "dirty trailing refresh must fire immediately after settlement");

  // Second response settles with "done" and MUST NOT be dropped.
  inflightCalls[1].resolve(makeSuggestTask("done"));
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(applied.length, 2);
  assert.equal(applied[1].status, "done");
});

test("suggestTaskRefreshController drops stale in-flight poll when local mutation (e.g. cancel) advances generation", async () => {
  let resolveFetch!: (t: SuggestTask) => void;
  const applied: SuggestTask[] = [];
  const controller = createSuggestTaskRefreshController<SuggestTask>(
    () =>
      new Promise<SuggestTask>((resolve) => {
        resolveFetch = resolve;
      }),
    (_projectId, task) => applied.push(task),
  );

  const req = controller.refresh("proj-1");
  // User cancels task locally before the slow status poll returns.
  controller.markMutation("proj-1");
  resolveFetch(makeSuggestTask("running"));
  await req;

  assert.equal(applied.length, 0, "stale poll must not clobber explicit local mutation");

  // React StrictMode dispose -> activate cycle continues working cleanly.
  controller.dispose();
  controller.activate();
  const req2 = controller.refresh("proj-1");
  resolveFetch(makeSuggestTask("done"));
  await req2;
  assert.equal(applied.length, 1);
  assert.equal(applied[0].status, "done");
});

test("suggestTaskRefreshController polls each active project independently so a hung project never stalls others", async () => {
  let bCalls = 0;
  const appliedByProject: Record<string, SuggestTask["status"][]> = {};

  const controller = createSuggestTaskRefreshController<SuggestTask>(
    (projectId) => {
      if (projectId === "proj-a") {
        return new Promise<SuggestTask>(() => {
          /* intentionally hung */
        });
      }
      bCalls += 1;
      return Promise.resolve({
        ...makeSuggestTask(bCalls >= 3 ? "done" : "running"),
        projectId,
      });
    },
    (projectId, task) => {
      (appliedByProject[projectId] ??= []).push(task.status);
    },
  );

  try {
    controller.syncPolling(["proj-a", "proj-b"], 15);
    await new Promise((r) => setTimeout(r, 90));
    assert.ok(bCalls >= 3, `expected proj-b to keep polling independently while proj-a is hung, got ${bCalls}`);
    assert.equal(appliedByProject["proj-b"]?.at(-1), "done");
  } finally {
    controller.dispose();
  }
});

// ---------------------------------------------------------------------------
// P2-5: ChatPane binary-search scroll anchor + sorted fast-path
// ---------------------------------------------------------------------------

test("captureTimelineSnapshot locates scroll anchor in O(log N) layout reads instead of scanning all rows", () => {
  const rowCount = 1000;
  const rowHeight = 80;
  const containerTop = 100;
  const clientHeight = 600;
  const gateHeight = 40;
  const totalHeight = gateHeight + rowCount * rowHeight;

  const makeMockRow = (
    topOffset: number,
    height: number,
    anchorId: string | undefined,
    scrollTopRef: { value: number },
    counter: { reads: number },
  ) =>
    ({
      dataset: anchorId ? { scrollAnchor: anchorId } : {},
      getBoundingClientRect() {
        counter.reads += 1;
        const top = containerTop + topOffset - scrollTopRef.value;
        return { top, bottom: top + height, height, left: 0, right: 600, width: 600 };
      },
    }) as unknown as HTMLElement;

  const scrollTopRef = { value: 0 };
  const counter = { reads: 0 };
  const children: HTMLElement[] = [
    makeMockRow(0, gateHeight, undefined, scrollTopRef, counter),
    ...Array.from({ length: rowCount }, (_, i) =>
      makeMockRow(gateHeight + i * rowHeight, rowHeight, `msg-${i}`, scrollTopRef, counter),
    ),
  ];

  const inner = { children } as unknown as HTMLElement;
  const scroller = {
    scrollHeight: totalHeight,
    clientHeight,
    get scrollTop() {
      return scrollTopRef.value;
    },
    getBoundingClientRect() {
      return { top: containerTop, bottom: containerTop + clientHeight, height: clientHeight };
    },
  } as unknown as HTMLElement;

  // Check near top (past gate), middle (row 500), and deep down (row 960).
  const cases = [
    { scrollTop: 10, expectedId: "msg-0", expectedOffset: 30 },
    { scrollTop: gateHeight + 500 * rowHeight + 12, expectedId: "msg-500", expectedOffset: -12 },
    { scrollTop: gateHeight + 960 * rowHeight + 25, expectedId: "msg-960", expectedOffset: -25 },
  ];

  for (const tc of cases) {
    scrollTopRef.value = tc.scrollTop;
    counter.reads = 0;
    const snap = captureTimelineSnapshot(scroller, inner);
    assert.equal(snap.atBottom, false);
    assert.equal(snap.anchorId, tc.expectedId);
    assert.equal(snap.anchorOffset, tc.expectedOffset);
    assert.ok(
      counter.reads <= 20,
      `expected O(log N) layout reads (<=20) at scrollTop=${tc.scrollTop}, got ${counter.reads}`,
    );
  }
});

test("sortTimelineMessages returns input reference directly when already ordered and sorts out-of-order lists", () => {
  const ordered = [
    makeMessage({ id: "u1", seq: 1, senderType: "user", status: "complete", content: "hi" }),
    makeMessage({ id: "m1", seq: 2, status: "streaming", content: "hello" }),
    makeMessage({ id: "m2", seq: 3, status: "streaming", content: "" }),
  ];
  assert.equal(sortTimelineMessages(ordered), ordered);

  const unsorted = [ordered[2], ordered[1], ordered[0]];
  const fixed = sortTimelineMessages(unsorted);
  assert.deepEqual(
    fixed.map((m) => m.id),
    ["u1", "m1", "m2"],
  );
});

// ---------------------------------------------------------------------------
// P3-3: MessageInfo reads all layout before writing styles
// ---------------------------------------------------------------------------

test("desktop message pagination merges prepended pages without duplicates and preserves loaded history across reconnect snapshots", () => {
  const older = [
    makeMessage({ id: "m1", seq: 1 }),
    makeMessage({ id: "m2", seq: 2 }),
    makeMessage({ id: "m3", seq: 3 }),
  ];
  const current = [
    makeMessage({ id: "m3", seq: 3 }),
    makeMessage({ id: "m4", seq: 4 }),
    makeMessage({ id: "m5", seq: 5 }),
  ];
  const merged = mergePrependedMessages(older, current);
  assert.deepEqual(
    merged.map((m) => m.id),
    ["m1", "m2", "m3", "m4", "m5"],
  );

  // Reconnect returns latest page [4, 5, 6] with hasMore=true, while user already loaded [1..5] (prevHasMore=false).
  const latestPage = [
    makeMessage({ id: "m4", seq: 4 }),
    makeMessage({ id: "m5", seq: 5 }),
    makeMessage({ id: "m6", seq: 6 }),
  ];
  const rec = reconcilePagedSnapshot(merged, false, latestPage, true);
  assert.deepEqual(
    rec.items.map((m) => m.id),
    ["m1", "m2", "m3", "m4", "m5", "m6"],
  );
  assert.equal(rec.hasMore, false);
  assert.equal(rec.oldestSeq, 1);

  // Fresh topic load with no prior older history adopts latestPage's hasMore & oldestSeq directly.
  const fresh = reconcilePagedSnapshot([], false, latestPage, true);
  assert.deepEqual(
    fresh.items.map((m) => m.id),
    ["m4", "m5", "m6"],
  );
  assert.equal(fresh.hasMore, true);
  assert.equal(fresh.oldestSeq, 4);
});
