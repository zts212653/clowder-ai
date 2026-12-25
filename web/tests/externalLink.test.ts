import assert from "node:assert/strict";
import test from "node:test";
import {
  formatLinkHeaderLabel,
  formatQuickBrowserQuote,
  shouldInterceptDesktopAnchorClick,
  shouldRouteClickToQuickBrowser,
} from "../src/lib/externalLink.ts";
import {
  canOpenInEmbeddedBrowser,
  isBlockedEmbeddedBrowserOrigin,
  openExternalLink,
  openQuickBrowserLink,
  parseSafeExternalURL,
  registerEmbeddedBrowser,
} from "../src/lib/openRouter.ts";
import { setDesktopBridgeForTest } from "../src/lib/desktopBridge.ts";

test("parseSafeExternalURL allows safe external schemes and blocks XSS/local schemes", () => {
  assert.deepEqual(parseSafeExternalURL("https://github.com/org/repo?a=1&b=2"), {
    url: "https://github.com/org/repo?a=1&b=2",
    scheme: "https",
  });
  assert.deepEqual(parseSafeExternalURL("http://localhost:8080/docs"), {
    url: "http://localhost:8080/docs",
    scheme: "http",
  });
  assert.deepEqual(parseSafeExternalURL("mailto:hi@example.com"), {
    url: "mailto:hi@example.com",
    scheme: "mailto",
  });
  assert.deepEqual(parseSafeExternalURL("tel:+8613800138000"), {
    url: "tel:+8613800138000",
    scheme: "tel",
  });

  assert.equal(parseSafeExternalURL("javascript:alert(1)"), null);
  assert.equal(parseSafeExternalURL("file:///Users/alice/a.md"), null);
  assert.equal(parseSafeExternalURL("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(parseSafeExternalURL("https://example.com/\nfoo"), null);
  assert.equal(parseSafeExternalURL(""), null);
});

test("formatLinkHeaderLabel strips schemes cleanly", () => {
  assert.equal(formatLinkHeaderLabel("https://github.com/org/repo"), "github.com/org/repo");
  assert.equal(formatLinkHeaderLabel("https://example.com/"), "example.com");
  assert.equal(formatLinkHeaderLabel("mailto:hi@example.com?subject=hello"), "hi@example.com");
  assert.equal(formatLinkHeaderLabel("tel:+8613800138000"), "+8613800138000");
});

test("shouldInterceptDesktopAnchorClick intercepts external links without breaking downloads or same-origin navigation", () => {
  assert.equal(
    shouldInterceptDesktopAnchorClick("https://github.com/org/repo", {
      target: "_blank",
      currentOrigin: "http://127.0.0.1:3030",
    }),
    true,
  );
  assert.equal(
    shouldInterceptDesktopAnchorClick("https://example.com/page", {
      target: null,
      currentOrigin: "http://127.0.0.1:3030",
    }),
    true,
  );
  assert.equal(
    shouldInterceptDesktopAnchorClick("mailto:hi@example.com", {
      currentOrigin: "http://127.0.0.1:3030",
    }),
    true,
  );
  // Downloads must stay handled natively by the webview, not routed to browser opener.
  assert.equal(
    shouldInterceptDesktopAnchorClick("https://example.com/file.png", {
      hasDownload: true,
      target: "_blank",
      currentOrigin: "http://127.0.0.1:3030",
    }),
    false,
  );
  // Same-origin non-_blank links and anchors must not be intercepted.
  assert.equal(
    shouldInterceptDesktopAnchorClick("http://127.0.0.1:3030/api/v1/topics/1/file", {
      currentOrigin: "http://127.0.0.1:3030",
    }),
    false,
  );
  assert.equal(
    shouldInterceptDesktopAnchorClick("#section", {
      currentOrigin: "http://127.0.0.1:3030",
    }),
    false,
  );
  assert.equal(
    shouldInterceptDesktopAnchorClick("javascript:alert(1)", {
      target: "_blank",
      currentOrigin: "http://127.0.0.1:3030",
    }),
    false,
  );
  // Root-relative _blank links (e.g. inline HTML visual previews) must be intercepted and resolved.
  assert.equal(
    shouldInterceptDesktopAnchorClick("/api/v1/topics/1/visuals/chart.html", {
      target: "_blank",
      currentOrigin: "http://127.0.0.1:3030",
    }),
    true,
  );
  assert.equal(
    shouldInterceptDesktopAnchorClick("//evil.example/x", {
      target: "_blank",
      currentOrigin: "http://127.0.0.1:3030",
    }),
    false,
  );
});

test("openExternalLink opens browser links directly with noopener and reports failures", async () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  setDesktopBridgeForTest(null);
  const target = "https://github.com/meow-club/clowder-ai-air/issues/19";
  try {
    const calls: Array<[string, string, string]> = [];
    (globalThis as { window?: unknown }).window = {
      open: (url: string, name: string, features: string) => {
        calls.push([url, name, features]);
        return null;
      },
    };
    assert.equal(await openExternalLink(target), true);
    assert.deepEqual(calls, [[target, "_blank", "noopener,noreferrer"]]);
    (globalThis as { window?: unknown }).window = {
      open: () => { throw new Error("blocked"); },
    };
    assert.equal(await openExternalLink(target), false);
    assert.equal(await openExternalLink("javascript:alert(1)"), false);
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
});

test("shouldRouteClickToQuickBrowser routes plain http(s) clicks and respects Cmd/Ctrl bypass", () => {
  assert.equal(
    shouldRouteClickToQuickBrowser("https://github.com/meow-club/clowder-ai-air/pull/35", {
      quickBrowserSupported: true,
    }),
    true,
  );
  assert.equal(
    shouldRouteClickToQuickBrowser("http://localhost:3000", {
      quickBrowserSupported: true,
    }),
    true,
  );
  // Cmd/Ctrl+click bypasses Quick Browser and goes directly to the OS browser.
  assert.equal(
    shouldRouteClickToQuickBrowser("https://github.com/org/repo", {
      metaKey: true,
      quickBrowserSupported: true,
    }),
    false,
  );
  assert.equal(
    shouldRouteClickToQuickBrowser("https://github.com/org/repo", {
      ctrlKey: true,
      quickBrowserSupported: true,
    }),
    false,
  );
  // Non-web schemes and non-desktop environments never route to Quick Browser.
  assert.equal(
    shouldRouteClickToQuickBrowser("mailto:hi@example.com", {
      quickBrowserSupported: true,
    }),
    false,
  );
  assert.equal(
    shouldRouteClickToQuickBrowser("https://github.com/org/repo", {
      quickBrowserSupported: false,
    }),
    false,
  );
});

test("openQuickBrowserLink routes to embedded browser and falls back to external browser", async (t) => {
  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:4141",
    token: "tok",
    platform: "darwin",
    canOpenSettings: false,
    supportsEmbeddedBrowser: true,
  });
  t.after(() => setDesktopBridgeForTest(null));

  const embeddedCalls: string[] = [];
  let embeddedAvailable = true;
  const off = registerEmbeddedBrowser((url) => {
    embeddedCalls.push(url);
    return embeddedAvailable;
  });
  t.after(off);

  const requests: Array<{ url: string; body: unknown }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init.body)) });
    return Response.json({ ok: true });
  });

  // Empty URL opens a new embedded browser tab in the active topic.
  assert.equal(await openQuickBrowserLink(), true);
  assert.equal(await openQuickBrowserLink("https://github.com/org/repo/pull/1"), true);
  assert.deepEqual(embeddedCalls, ["", "https://github.com/org/repo/pull/1"]);
  assert.equal(requests.length, 0);

  // Unsafe URLs are rejected without hitting either embedded browser or bridge.
  assert.equal(await openQuickBrowserLink("javascript:alert(1)"), false);
  assert.equal(embeddedCalls.length, 2);
  assert.equal(requests.length, 0);

  // When embedded browser declines (e.g. no active topic), fall back cleanly to /open-url.
  embeddedAvailable = false;
  assert.equal(await openQuickBrowserLink("https://example.com/docs"), true);
  assert.deepEqual(embeddedCalls, ["", "https://github.com/org/repo/pull/1", "https://example.com/docs"]);
  assert.deepEqual(requests, [
    { url: "http://127.0.0.1:4141/open-url", body: { url: "https://example.com/docs" } },
  ]);
});

test("embedded browser routing skips host and bridge origins and falls back to external browser", async (t) => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { location: { origin: "http://127.0.0.1:3030" } };
  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:4141",
    token: "tok",
    platform: "darwin",
    canOpenSettings: false,
    supportsEmbeddedBrowser: true,
  });
  t.after(() => {
    setDesktopBridgeForTest(null);
    if (prevWindow === undefined) Reflect.deleteProperty(globalThis, "window");
    else (globalThis as { window?: unknown }).window = prevWindow;
  });

  const embeddedCalls: string[] = [];
  const off = registerEmbeddedBrowser((url) => {
    embeddedCalls.push(url);
    return true;
  });
  t.after(off);

  const externalCalls: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    externalCalls.push(JSON.parse(String(init.body)).url);
    return Response.json({ ok: true });
  });

  for (const blocked of [
    "http://127.0.0.1:3030/api/v1/works/wk_1/versions/5/raw?csp=2",
    "http://localhost:3030/api/v1/topics/1/visuals/chart.html",
    "http://[::1]:3030/",
    "http://127.0.0.1:4141/events",
  ]) {
    assert.equal(isBlockedEmbeddedBrowserOrigin(blocked), true, blocked);
    assert.equal(canOpenInEmbeddedBrowser(blocked), false, blocked);
    assert.equal(await openQuickBrowserLink(blocked), true, blocked);
  }
  assert.deepEqual(embeddedCalls, []);
  assert.equal(externalCalls.length, 4);

  // Other loopback ports (e.g. user's local dev server) remain allowed in the embedded browser.
  assert.equal(isBlockedEmbeddedBrowserOrigin("http://localhost:5173/app"), false);
  assert.equal(canOpenInEmbeddedBrowser("http://localhost:5173/app"), true);
  assert.equal(await openQuickBrowserLink("http://localhost:5173/app"), true);
  assert.deepEqual(embeddedCalls, ["http://localhost:5173/app"]);
});

test("formatQuickBrowserQuote sanitizes brackets and newlines", () => {
  assert.equal(
    formatQuickBrowserQuote("https://github.com/a/b/pull/1", "[WIP] Fix\nbug"),
    "[WIP Fix bug](https://github.com/a/b/pull/1)",
  );
  assert.equal(formatQuickBrowserQuote("https://example.com/"), "https://example.com/");
  assert.equal(formatQuickBrowserQuote("   "), "");
});
