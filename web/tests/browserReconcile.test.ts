import assert from "node:assert/strict";
import test from "node:test";
import { browserLoadOverlay, classifyBrowserError } from "../src/lib/browserViewport.ts";
import {
  createBrowserRevLedger,
  isStaleBrowserRev,
  mergeBrowserLimitState,
  type BrowserFrontEvent,
  type BrowserState,
} from "../src/lib/desktopBrowserBridge.ts";
import {
  BrowserCommandError,
  browserCommand,
  retryLimitedPage,
  setDesktopBridgeForTest,
  subscribeBrowser,
} from "../src/lib/desktopBridge.ts";
import { FakeEventSource, installGlobals } from "./_helpers.ts";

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
  FakeEventSource.reset();
  t.after(installGlobals({ EventSource: FakeEventSource }));
  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:19993",
    token: "tok",
    platform: "darwin",
    canOpenSettings: false,
    supportsEmbeddedBrowser: true,
  });
  t.after(() => setDesktopBridgeForTest(null));

  const states: BrowserState[] = [];
  const fronts: BrowserFrontEvent[] = [];
  t.after(
    subscribeBrowser({
      browser_state: (s) => states.push(s),
      browser_front: (f) => fronts.push(f),
    }),
  );

  const es = FakeEventSource.instances[0];
  es.emit("browser_state", { ...tab("b", "s1", "new", 12), operation: "browser_navigate" });
  es.emit("browser_state", { ...tab("b", "s1", "old", 11), operation: "" });
  es.emit("browser_front", { tabId: "b", topicId: "t1", rev: 11 });

  assert.equal(states.length, 1);
  assert.equal(states[0].rev, 12);
  assert.equal(states[0].operation, "browser_navigate");
  assert.deepEqual(fronts, [{ tabId: "b", topicId: "t1", rev: 11 }]);

  for (let i = 0; i < 500; i++) {
    es.emit("browser_closed", { tabId: `closed-${i}`, rev: 20 + i });
  }
  es.emit("browser_state", tab("c", "s1", "alive", 600));
  assert.equal(states.at(-1)?.tabId, "c");
});

test("classifyBrowserError, retryLimitedPage, and BrowserCommandError status contracts", async (t) => {
  const errorCases: Array<[string, string]> = [
    ["WebView2 (WebErrorStatus 3)", "cert"],
    ["WebView2 (WebErrorStatus 7)", "timeout"],
    ["WebView2 (WebErrorStatus 11)", "offline"],
    ["WebView2 (WebErrorStatus 13)", "not_found"],
    ["WKWebView (NSURLError -1202)", "cert"],
    ["WKWebView (NSURLError -1001)", "timeout"],
    ["WKWebView (NSURLError -1005)", "interrupted"],
    ["WKWebView (NSURLError -1009)", "offline"],
    ["WKWebView (NSURLError -1003)", "not_found"],
    ["WKWebView (NSURLError -1004)", "connect"],
    ["blocked host origin", "blocked_origin"],
    ["unknown", "unknown"],
  ];
  for (const [msg, expected] of errorCases) {
    assert.equal(classifyBrowserError(msg), expected, msg);
  }

  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:1234",
    token: "test",
    platform: "darwin",
    canOpenSettings: false,
    supportsEmbeddedBrowser: true,
  });
  t.after(() => setDesktopBridgeForTest(null));

  const commands: unknown[] = [];
  let mode: "ok" | "bad_request" | "unavailable" | "network" = "ok";
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (mode === "network") throw new Error("ECONNREFUSED");
    if (mode === "unavailable") return Response.json({ error: "unavailable" }, { status: 503 });
    if (mode === "bad_request") return Response.json({ error: "blocked host origin" }, { status: 400 });
    commands.push(JSON.parse(String(init.body)));
    return Response.json({});
  });

  const url = "https://example.org/d";
  const off = retryLimitedPage(
    { tabId: "D", url, title: "", navigationId: 0, loading: false, canBack: false, canForward: false, limit: [{ tabId: "A", title: "A", pinned: false }] },
    (next) => {
      assert.equal(next.limit, undefined);
      void browserCommand("create", next.tabId, { url: next.url });
    },
  );
  t.after(() => off?.());
  await browserCommand("destroy", "B");
  assert.deepEqual(commands, [{ action: "destroy", tabId: "B" }, { action: "create", tabId: "D", url }]);

  mode = "bad_request";
  await assert.rejects(
    browserCommand("create", "tab-1", { url: "http://127.0.0.1:3030/" }),
    (err: unknown) => err instanceof BrowserCommandError && err.status === 400 && !err.disconnected,
  );
  mode = "unavailable";
  await assert.rejects(
    browserCommand("create", "tab-1", { url: "https://example.org/" }),
    (err: unknown) => err instanceof BrowserCommandError && err.status === 503 && err.disconnected,
  );
  mode = "network";
  await assert.rejects(
    browserCommand("create", "tab-1", { url: "https://example.org/" }),
    (err: unknown) => err instanceof BrowserCommandError && err.status === undefined && err.disconnected,
  );
});

test("a slow load only covers the page while there is nothing to show yet", () => {
  const blank = { title: "", canBack: false };
  const rendered = { title: "Article", canBack: false };
  const revisited = { title: "", canBack: true };

  // Nothing rendered: hold the page back, then offer retry once it is slow.
  assert.deepEqual(browserLoadOverlay(true, false, undefined), { waiting: true, slow: false });
  assert.deepEqual(browserLoadOverlay(true, true, blank), { waiting: true, slow: true });
  // Rendered pages stay visible however long trailing resources take.
  assert.deepEqual(browserLoadOverlay(true, true, rendered), { waiting: false, slow: false });
  assert.deepEqual(browserLoadOverlay(true, true, revisited), { waiting: false, slow: false });
  assert.deepEqual(browserLoadOverlay(false, false, blank), { waiting: false, slow: false });
});
