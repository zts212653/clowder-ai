import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import {
  installDesktopExternalLinkInterceptor,
  shouldInterceptDesktopAnchorClick,
  shouldRouteClickToQuickBrowser,
} from "../src/lib/externalLink.ts";
import test from "node:test";
import { setDesktopBridgeForTest } from "../src/lib/desktopBridge.ts";
import {
  canOpenInEmbeddedBrowser,
  downloadHrefFor,
  isBlockedEmbeddedBrowserOrigin,
  onExternalLinkFailure,
  openExternalLink,
  openQuickBrowserLink,
  openTarget,
  openWebLink,
  registerEmbeddedBrowser,
  type Target,
} from "../src/lib/openRouter.ts";
import { installGlobals } from "./_helpers.ts";

const file = { kind: "file", topicId: "topic/1", fileRef: "docs/a b.md" } as const;
const link = { kind: "url", url: "https://example.org/?one=1&two=2#topic" } as const;

test("desktop links validate first, use the bridge, then fall back to the local API", async (t) => {
  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:4040", token: "test", platform: "windows", canOpenSettings: false,
  });
  t.after(() => setDesktopBridgeForTest(null));
  const requests: string[] = [];
  let available = true;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push(url);
    assert.deepEqual(JSON.parse(String(init.body)), { url: link.url });
    if (!available && url.startsWith("http:")) throw new Error("offline");
    return Response.json({ ok: true });
  });
  for (const url of [
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///tmp/a",
    "https://example.org/\t",
    "tel:",
    "mailto:?subject=x",
  ]) {
    assert.equal(await openTarget({ kind: "url", url }, "external"), false);
  }
  assert.deepEqual(requests, []);
  assert.equal(await openTarget(link), true);
  assert.deepEqual(requests, ["http://127.0.0.1:4040/open-url"]);
  available = false;
  assert.equal(await openTarget(link, "external"), true);
  assert.deepEqual(requests.slice(1), ["http://127.0.0.1:4040/open-url", "/api/v1/local/open-url"]);
});

test("file actions retain topic, path and API errors", async (t) => {
  const calls: string[] = [];
  let missing = false;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push(url);
    assert.deepEqual(JSON.parse(String(init.body)), { path: file.fileRef });
    return missing ? Response.json({ error: "file not found" }, { status: 404 }) : Response.json({ ok: true });
  });
  assert.equal(await openTarget(file, "external"), true);
  assert.equal(await openTarget(file, "reveal"), true);
  assert.deepEqual(calls, ["/api/v1/topics/topic%2F1/file/open", "/api/v1/topics/topic%2F1/file/reveal"]);
  missing = true;
  await assert.rejects(openTarget(file, "reveal"), { status: 404 });
});

test("download preserves explicit sources and native download semantics", async (t) => {
  const href = "/api/v1/topics/topic%2F1/file?path=docs%2Fa%20b.md&download=1";
  assert.equal(downloadHrefFor(file), href);
  assert.equal(downloadHrefFor({ ...file, isDir: true }), undefined);
  assert.equal(downloadHrefFor({ ...file, downloadUrl: "/attachment/42" }), "/attachment/42");
  assert.equal(downloadHrefFor({ ...link, url: "javascript:alert(1)" }), undefined);
  assert.equal(downloadHrefFor({ ...link, url: "tel:123" }), undefined);
  const clicked: string[] = [];
  const anchor = { href: "", download: undefined, click() { clicked.push(this.href); } };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: () => anchor } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
  });
  assert.equal(await openTarget(file, "download"), true);
  assert.equal(anchor.download, "");
  assert.deepEqual(clicked, [href]);
});

test("reserved destinations require an explicit handler and never open an arbitrary URL", async () => {
  const work = { kind: "work", workId: "w" } as const;
  const visual = { kind: "visual", visualId: "v" } as const;
  const seen: string[] = [];
  const handle = (target: Target, intent: string) => {
    seen.push(target.kind + "/" + intent);
    return true;
  };
  const handlers = { work: handle, visual: handle, browser: handle, previewFile: handle };
  for (const item of [work, visual, file]) {
    assert.equal(await openTarget(item), false);
    assert.equal(await openTarget(item, "preview", handlers), true);
  }
  assert.equal(await openTarget(link, "browser"), false);
  assert.equal(await openTarget({ kind: "url", url: "file:///tmp/x" }, "browser", handlers), false);
  assert.equal(await openTarget({ kind: "url", url: "mailto:a@b" }, "browser", handlers), false);
  assert.equal(await openTarget(link, "browser", handlers), true);
  assert.deepEqual(seen, ["work/preview", "visual/preview", "file/preview", "url/browser"]);
});

test("desktop launch failures retain their code and respect inline feedback", async t => {
  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:4040", token: "test", platform: "windows", canOpenSettings: false,
  });
  t.after(() => setDesktopBridgeForTest(null));
  const failures: string[] = [];
  t.after(onExternalLinkFailure(f => failures.push(f.code ?? "")));
  let bridgeMode: "fail" | "offline" | "unavailable" = "fail";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const bridge = url.startsWith("http:");
    if (bridge && bridgeMode === "offline") throw new Error("offline");
    if (bridge && bridgeMode === "unavailable") return Response.json({ error: "unavailable" }, { status: 503 });
    return Response.json({ error: "failed", code: bridge ? "browser_profile_in_use" : "browser_launch_failed" }, { status: 500 });
  });
  assert.equal(await openExternalLink(link.url), false);
  bridgeMode = "offline";
  assert.equal(await openExternalLink(link.url), false);
  bridgeMode = "unavailable";
  assert.equal(await openExternalLink(link.url), false);
  assert.equal(await openExternalLink(link.url, { silent: true }), false);
  assert.deepEqual(failures, ["browser_profile_in_use", "browser_launch_failed", "browser_launch_failed"]);
});

test("only openRouter may call window.open", () => {
  const root = new URL("../src/", import.meta.url);
  const violations: string[] = [];
  for (const entry of readdirSync(root, { recursive: true })) {
    const path = entry.replaceAll("\\", "/");
    if (!/\.tsx?$/.test(path) || path === "lib/openRouter.ts") continue;
    const source = readFileSync(new URL(path, root), "utf8");
    if (/\b(?:window|globalThis|self)\s*\.\s*open\s*\(/.test(source)) violations.push(path);
  }
  assert.deepEqual(violations, []);
});

test("desktop anchors support a custom web route and default to external opening", async (t) => {
  const doc = Object.assign(new EventTarget(), { documentElement: { dataset: {} } });
  const origin = "https://app.example";
  Object.assign(globalThis, { document: doc, window: { location: { origin } } });
  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:4040", token: "test", platform: "windows", canOpenSettings: false,
  });
  t.after(() => {
    setDesktopBridgeForTest(null);
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "document");
  });
  const external: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    external.push(JSON.parse(String(init.body)).url);
    return Response.json({ ok: true });
  });
  const anchor = { getAttribute: (key: string) => key === "href" ? link.url : null, hasAttribute: () => false };
  Object.assign(doc, { closest: () => anchor });
  const click = (ctrlKey = false) => doc.dispatchEvent(Object.assign(
    new Event("click", { cancelable: true }), { button: 0, ctrlKey },
  ));
  const routed: string[] = [];
  const remove = installDesktopExternalLinkInterceptor(url => { routed.push(url); return true; });
  assert.equal(click(), false);
  assert.deepEqual(routed, [link.url]);
  assert.deepEqual(external, []);
  assert.equal(click(true), false);
  remove();
  assert.equal(click(), true);
  const dispose = installDesktopExternalLinkInterceptor();
  assert.equal(click(), false);
  dispose();
  assert.deepEqual(external, [link.url, link.url]);

  for (const route of [
    () => false, async () => false,
    () => { throw new Error("offline"); }, async () => { throw new Error("offline"); },
  ]) {
    external.length = 0;
    const uninstall = installDesktopExternalLinkInterceptor(route);
    assert.equal(click(), false);
    await new Promise(resolve => setImmediate(resolve));
    uninstall();
    assert.deepEqual(external, [link.url]);
  }

  for (const url of ["mailto:a@b.com", "tel:123", "javascript:alert(1)", "//other.example"]) {
    assert.equal(await openWebLink(url, { allowLocalPath: true }), false);
  }
  assert.equal(await openWebLink("/api/v1/attachments/att-img-1", { allowLocalPath: true }), true);
  assert.equal(external.at(-1), origin + "/api/v1/attachments/att-img-1");
});

test("anchor interception, browser noopener fallback, and Quick Browser origin isolation", async (t) => {
  const origin = "http://127.0.0.1:3030";
  assert.equal(shouldInterceptDesktopAnchorClick("https://example.com/page", { currentOrigin: origin }), true);
  assert.equal(shouldInterceptDesktopAnchorClick("mailto:hi@example.com", { currentOrigin: origin }), true);
  assert.equal(shouldInterceptDesktopAnchorClick("/api/v1/topics/1/visuals/chart.html", { target: "_blank", currentOrigin: origin }), true);
  assert.equal(shouldInterceptDesktopAnchorClick("https://example.com/file.png", { hasDownload: true, target: "_blank", currentOrigin: origin }), false);
  assert.equal(shouldInterceptDesktopAnchorClick("http://127.0.0.1:3030/api/v1/topics/1/file", { currentOrigin: origin }), false);
  assert.equal(shouldInterceptDesktopAnchorClick("#section", { currentOrigin: origin }), false);
  assert.equal(shouldInterceptDesktopAnchorClick("javascript:alert(1)", { target: "_blank", currentOrigin: origin }), false);
  assert.equal(shouldInterceptDesktopAnchorClick("//evil.example/x", { target: "_blank", currentOrigin: origin }), false);

  assert.equal(shouldRouteClickToQuickBrowser("https://github.com/org/repo", { quickBrowserSupported: true }), true);
  assert.equal(shouldRouteClickToQuickBrowser("https://github.com/org/repo", { metaKey: true, quickBrowserSupported: true }), false);
  assert.equal(shouldRouteClickToQuickBrowser("https://github.com/org/repo", { ctrlKey: true, quickBrowserSupported: true }), false);
  assert.equal(shouldRouteClickToQuickBrowser("mailto:hi@example.com", { quickBrowserSupported: true }), false);
  assert.equal(shouldRouteClickToQuickBrowser("https://github.com/org/repo", { quickBrowserSupported: false }), false);

  // Browser mode opens with noopener,noreferrer and rejects unsafe schemes.
  const calls: Array<[string, string, string]> = [];
  t.after(installGlobals({ window: { location: { origin }, open: (u: string, n: string, f: string) => { calls.push([u, n, f]); return null; } } }));
  setDesktopBridgeForTest(null);
  assert.equal(await openExternalLink(link.url), true);
  assert.deepEqual(calls, [[link.url, "_blank", "noopener,noreferrer"]]);
  assert.equal(await openExternalLink("javascript:alert(1)"), false);

  // Embedded browser routes safe URLs, skips host/bridge origins, and falls back to /open-url.
  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:4141",
    token: "tok",
    platform: "darwin",
    canOpenSettings: false,
    supportsEmbeddedBrowser: true,
  });
  t.after(() => setDesktopBridgeForTest(null));
  const embedded: string[] = [];
  let accept = true;
  t.after(registerEmbeddedBrowser((url) => { embedded.push(url); return accept; }));
  const bridged: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    bridged.push(JSON.parse(String(init.body)).url);
    return Response.json({ ok: true });
  });

  assert.equal(await openQuickBrowserLink("http://localhost:5173/app"), true);
  assert.equal(await openQuickBrowserLink("javascript:alert(1)"), false);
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
  accept = false;
  assert.equal(await openQuickBrowserLink("https://example.com/docs"), true);
  assert.deepEqual(embedded, ["http://localhost:5173/app", "https://example.com/docs"]);
  assert.equal(bridged.length, 5);
});
