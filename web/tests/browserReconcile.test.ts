import assert from "node:assert/strict";
import test from "node:test";
import {
  createBrowserRevLedger,
  isStaleBrowserRev,
  mergeBrowserLimitState,
  type BrowserFrontEvent,
  type BrowserState,
} from "../src/lib/desktopBrowserBridge.ts";
import { setDesktopBridgeForTest, subscribeBrowser } from "../src/lib/desktopBridge.ts";

function tab(tabId: string, owner?: string, title = tabId, rev?: number): BrowserState {
  return {
    rev,
    tabId,
    owner,
    title,
    url: `https://example.com/${tabId}`,
    navigationId: 1,
    loading: false,
    canBack: false,
    canForward: false,
  };
}

test("unrelated tab updates never drop the host list reconciliation snapshot (legacy no-rev fallback)", () => {
  const ledger = createBrowserRevLedger();
  const token = ledger.beginList();

  // During in-flight `list` without rev, an unrelated user tab updates.
  assert.equal(ledger.acceptState(tab("user-other", undefined, "Updated")), true);

  const hostTabs = [tab("agent-2", "s1", "New managed tab")];
  const { upsertTabs, aliveManaged, isFresh } = ledger.reconcileList(token, hostTabs);

  assert.deepEqual(upsertTabs.map((t) => t.tabId), ["agent-2"]);
  assert.equal(aliveManaged.has("agent-2"), true);
  assert.equal(aliveManaged.has("agent-1"), false);
  assert.equal(isFresh("agent-1"), true);
  assert.equal(isFresh("user-other"), false);
});

test("late list snapshot skips tabs closed or created during the request", () => {
  const ledger = createBrowserRevLedger();
  const token = ledger.beginList();

  assert.equal(ledger.acceptClosed(tab("agent-closed", "s1", "closed", 4)), true);
  assert.equal(ledger.acceptState(tab("agent-new", "s1", "new", 5)), true);

  const hostTabs = [tab("agent-closed", "s1", "old", 3), tab("agent-keep", "s1", "keep", 3)];
  const { upsertTabs, aliveManaged, isFresh } = ledger.reconcileList(token, hostTabs, 3);

  assert.deepEqual(upsertTabs.map((t) => t.tabId), ["agent-keep"]);
  assert.equal(isFresh("agent-closed"), false);
  assert.equal(isFresh("agent-new"), false);
  assert.equal(aliveManaged.has("agent-keep"), true);
});

test("prior in-flight list canceling after reconnect cannot clear the new list's in-flight close record", () => {
  const ledger = createBrowserRevLedger();
  const priorL1 = ledger.beginList();

  // Disconnect & reconnect starts L2 while L1 is still pending.
  ledger.reset();
  const currentL2 = ledger.beginList();

  // Managed tab closes at rev=11 during L2.
  assert.equal(ledger.acceptClosed(tab("agent-gone", "s1", "gone", 11)), true);

  // Stale L1 finally rejects/cancels — must NOT clear L2's pending close record.
  ledger.cancelList(priorL1);

  // L2 resolves with older rev=10 snapshot still containing agent-gone: must NOT resurrect it.
  const { upsertTabs, isFresh } = ledger.reconcileList(
    currentL2,
    [tab("agent-gone", "s1", "old", 10), tab("agent-alive", "s1", "alive", 10)],
    10,
  );
  assert.deepEqual(upsertTabs.map((t) => t.tabId), ["agent-alive"]);
  assert.equal(isFresh("agent-gone"), false);
  assert.equal(isFresh("agent-alive"), true);
});

test("empty list snapshot marks untouched stale managed tabs for cleanup", () => {
  const ledger = createBrowserRevLedger();
  const token = ledger.beginList();
  const { upsertTabs, aliveManaged, isFresh } = ledger.reconcileList(token, [], 0);
  assert.deepEqual(upsertTabs, []);
  assert.equal(aliveManaged.size, 0);
  assert.equal(isFresh("agent-stale"), true);
});

test("isStaleBrowserRev enforces monotonic host rev while allowing equal or missing revs", () => {
  assert.equal(isStaleBrowserRev(5, 4), true);
  assert.equal(isStaleBrowserRev(5, 5), false);
  assert.equal(isStaleBrowserRev(5, 6), false);
  assert.equal(isStaleBrowserRev(0, 0), false);
  assert.equal(isStaleBrowserRev(undefined, 1), false);
  assert.equal(isStaleBrowserRev(5, undefined), false);
});

test("mergeBrowserLimitState adopts new URL for normal 3/3 limit while keeping managed state for keep limit", () => {
  const choices = [{ tabId: "a1", title: "A1", pinned: false }];
  const firstLimit: BrowserState = { ...tab("u4", undefined, "", 0), url: "https://first.example", limit: choices, managedCount: 1 };
  const secondLimit: BrowserState = { ...tab("u4", undefined, "", 0), url: "https://second.example", limit: choices, managedCount: 0 };

  const afterSecond = mergeBrowserLimitState(firstLimit, secondLimit);
  assert.equal(afterSecond.url, "https://second.example");
  assert.equal(afterSecond.managedCount, 0);

  const managedPrev: BrowserState = { ...tab("agent-1", "s1", "Live", 7), operator: "codex", operation: "browser_snapshot" };
  const keepLimit: BrowserState = { ...tab("agent-1", "s1", "", 0), url: "", limit: choices, managedCount: 1 };
  const afterKeep = mergeBrowserLimitState(managedPrev, keepLimit);
  assert.equal(afterKeep.rev, 7);
  assert.equal(afterKeep.operator, "codex");
  assert.equal(afterKeep.url, managedPrev.url);
  assert.deepEqual(afterKeep.limit, choices);
});

test("single-source BrowserRevLedger blocks late state after reconnect SSE and late event after full list", () => {
  const ledger = createBrowserRevLedger();

  ledger.reset();
  assert.equal(ledger.acceptState({ ...tab("a", "s1", "new", 11), paused: true }), true);
  assert.equal(ledger.acceptState({ ...tab("a", "s1", "old", 10), paused: false }), false);

  const tok = ledger.beginList();
  const { upsertTabs, aliveManaged, isFresh } = ledger.reconcileList(tok, [tab("a", "s1", "new", 20)], 20);
  assert.deepEqual(upsertTabs.map((t) => t.tabId), ["a"]);
  assert.equal(aliveManaged.has("b"), false);
  assert.equal(isFresh("b"), true);
  assert.equal(ledger.acceptState(tab("b", "s1", "stale-b", 19)), false);
  assert.equal(ledger.acceptState(tab("b", "s1", "fresh-b", 21)), true);
});

test("desktopBridge SSE drops stale browser_state while delivering standalone browser_front events", async (t) => {
  const listeners = new Map<string, Array<(ev: Event) => void>>();
  class FakeEventSource {
    addEventListener(name: string, fn: (ev: Event) => void) {
      const list = listeners.get(name) ?? [];
      list.push(fn);
      listeners.set(name, list);
    }
    close() {}
  }
  const origES = globalThis.EventSource;
  (globalThis as unknown as { EventSource: typeof FakeEventSource }).EventSource = FakeEventSource;
  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:19993",
    token: "tok",
    platform: "darwin",
    canOpenSettings: false,
    supportsEmbeddedBrowser: true,
  });
  t.after(() => {
    setDesktopBridgeForTest(null);
    (globalThis as unknown as { EventSource: typeof EventSource }).EventSource = origES;
  });

  const states: BrowserState[] = [];
  const fronts: BrowserFrontEvent[] = [];
  const off = subscribeBrowser({
    browser_state: (s) => states.push(s),
    browser_front: (f) => fronts.push(f),
  });
  t.after(off);

  const emit = (name: string, payload?: unknown) => {
    const ev = { data: JSON.stringify(payload) } as MessageEvent<string>;
    for (const fn of listeners.get(name) ?? []) fn(ev);
  };

  emit("browser_state", { ...tab("b", "s1", "new", 12), operation: "browser_navigate" });
  emit("browser_state", { ...tab("b", "s1", "old", 11), operation: "" });
  emit("browser_front", { tabId: "b", topicId: "t1", rev: 11 });

  assert.equal(states.length, 1);
  assert.equal(states[0].rev, 12);
  assert.equal(states[0].operation, "browser_navigate");
  assert.deepEqual(fronts, [{ tabId: "b", topicId: "t1", rev: 11 }]);

  for (let i = 0; i < 500; i++) {
    emit("browser_closed", { tabId: `closed-${i}`, rev: 20 + i });
  }
  emit("browser_state", tab("c", "s1", "alive", 600));
  assert.equal(states.at(-1)?.tabId, "c");
});
