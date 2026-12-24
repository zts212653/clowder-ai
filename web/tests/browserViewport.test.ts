import assert from "node:assert/strict";
import test from "node:test";
import { classifyBrowserError, overlapsBrowser } from "../src/lib/browserViewport.ts";
import { registerEmbeddedBrowser, tryQuickBrowser } from "../src/lib/openRouter.ts";
import { browserCommand, retryLimitedPage, setDesktopBridgeForTest } from "../src/lib/desktopBridge.ts";

test("classifyBrowserError maps both WebView2 and macOS WKWebView error codes", () => {
  assert.equal(classifyBrowserError("WebView2 (WebErrorStatus 3)"), "cert");
  assert.equal(classifyBrowserError("WebView2 (WebErrorStatus 7)"), "timeout");
  assert.equal(classifyBrowserError("WebView2 (WebErrorStatus 11)"), "offline");
  assert.equal(classifyBrowserError("WebView2 (WebErrorStatus 13)"), "not_found");
  assert.equal(classifyBrowserError("WKWebView (NSURLError -1202)"), "cert");
  assert.equal(classifyBrowserError("WKWebView (NSURLError -1001)"), "timeout");
  assert.equal(classifyBrowserError("WKWebView (NSURLError -1005)"), "interrupted");
  assert.equal(classifyBrowserError("WKWebView (NSURLError -1009)"), "offline");
  assert.equal(classifyBrowserError("WKWebView (NSURLError -1003)"), "not_found");
  assert.equal(classifyBrowserError("WKWebView (NSURLError -1004)"), "connect");
  assert.equal(classifyBrowserError("unknown"), "unknown");
});

test("only a non-empty intersection covers a web page", () => {
  const page = { left: 600, top: 80, right: 1000, bottom: 700 };
  assert.equal(overlapsBrowser(page, { ...page, left: 0, right: 600 }), false);
  assert.equal(overlapsBrowser(page, { ...page, top: 0, bottom: 80 }), false);
  assert.equal(overlapsBrowser(page, { ...page, left: 100, right: 601 }), true);
  assert.equal(overlapsBrowser(page, { ...page, left: 700, right: 700 }), false);
});

test("embedded routing validates links and delegates external fallback without a topic", async t => {
  setDesktopBridgeForTest({ bridgeUrl: "http://localhost:1234", token: "test", platform: "windows",
    canOpenSettings: false, supportsQuickBrowser: true, supportsEmbeddedBrowser: true });
  t.after(() => setDesktopBridgeForTest(null));
  let opened = "";
  const off = registerEmbeddedBrowser(url => { opened = url; return true; });
  t.after(off);
  assert.equal(await tryQuickBrowser("javascript:alert(1)"), false);
  assert.equal(opened, "");
  assert.equal(await tryQuickBrowser("https://example.org/"), true);
  assert.equal(opened, "https://example.org/");
  off();
  assert.equal(await tryQuickBrowser("https://example.org/"), false);
});

test("closing B releases the limit on D without closing suggested A", async t => {
  setDesktopBridgeForTest({ bridgeUrl: "http://localhost:1234", token: "test", platform: "windows",
    canOpenSettings: false, supportsEmbeddedBrowser: true });
  t.after(() => setDesktopBridgeForTest(null));
  const commands: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    commands.push(JSON.parse(String(init.body)));
    return Response.json({});
  });
  const url = "https://example.org/d";
  const off = retryLimitedPage({ tabId: "D", url, title: "", navigationId: 0, loading: false,
    canBack: false, canForward: false, limit: [{ tabId: "A", title: "A", pinned: false }] }, next => {
    assert.equal(next.limit, undefined);
    assert.ok(next.loading);
    void browserCommand("create", next.tabId, { url: next.url });
  });
  t.after(() => off?.());
  await browserCommand("destroy", "B");
  assert.deepEqual(commands, [{ action: "destroy", tabId: "B" }, { action: "create", tabId: "D", url }]);
});
