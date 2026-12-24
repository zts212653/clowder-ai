import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { setDesktopBridgeForTest } from "../src/lib/desktopBridge.ts";
import { downloadBlobFile, downloadFileFromHref } from "../src/lib/desktopDownload.ts";
import {
  installDesktopExternalLinkInterceptor,
  shouldInterceptDesktopDownloadAnchor,
} from "../src/lib/externalLink.ts";
import { getToasts, resetToastsForTest } from "../src/lib/toast.ts";

function installDesktopWithDownload() {
  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:4141",
    token: "tok-dl",
    platform: "darwin",
    canOpenSettings: false,
    supportsDownload: true,
  });
}

test("shouldInterceptDesktopDownloadAnchor matches valid download links only when desktop bridge supports download", () => {
  assert.equal(
    shouldInterceptDesktopDownloadAnchor("/api/v1/groups/g1/files/f1?download=1", {
      hasDownload: true,
      supportsDownload: true,
    }),
    true,
  );
  assert.equal(
    shouldInterceptDesktopDownloadAnchor("blob:http://127.0.0.1:3030/abc", {
      hasDownload: true,
      supportsDownload: true,
    }),
    true,
  );
  assert.equal(
    shouldInterceptDesktopDownloadAnchor("/api/v1/groups/g1/files/f1?download=1", {
      hasDownload: false,
      supportsDownload: true,
    }),
    false,
  );
  assert.equal(
    shouldInterceptDesktopDownloadAnchor("/api/v1/groups/g1/files/f1?download=1", {
      hasDownload: true,
      supportsDownload: false,
    }),
    false,
  );
  assert.equal(
    shouldInterceptDesktopDownloadAnchor("javascript:alert(1)", {
      hasDownload: true,
      supportsDownload: true,
    }),
    false,
  );
  assert.equal(
    shouldInterceptDesktopDownloadAnchor("#top", {
      hasDownload: true,
      supportsDownload: true,
    }),
    false,
  );
});

test("desktop anchor interceptor routes <a download> to native Save As bridge and shows toast with reveal action", async (t) => {
  resetToastsForTest();
  installDesktopWithDownload();
  const doc = Object.assign(new EventTarget(), { documentElement: { dataset: {} } });
  Object.assign(globalThis, { document: doc, window: { location: { origin: "http://127.0.0.1:3030" } } });
  let dispose: (() => void) | undefined;
  t.after(() => {
    dispose?.();
    resetToastsForTest();
    setDesktopBridgeForTest(null);
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "document");
  });

  const requests: Array<{ url: string; body: unknown; token: string | null }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    requests.push({
      url,
      body: JSON.parse(String(init.body)),
      token: headers["X-Clowder-Desktop-Token"] ?? null,
    });
    if (url.endsWith("/download/save")) {
      return Response.json({
        saved: true,
        path: "/Users/alice/Downloads/周五直播终版大屏PPT.html",
        fileName: "周五直播终版大屏PPT.html",
        bytes: 1630000,
        revealToken: "rev-123",
      });
    }
    if (url.endsWith("/download/reveal")) {
      return Response.json({ ok: true });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });

  const anchor = {
    getAttribute: (key: string) => {
      if (key === "href") return "/api/v1/groups/g1/files/f1?download=1";
      if (key === "download") return "周五直播终版大屏PPT.html";
      return null;
    },
    hasAttribute: (key: string) => key === "download",
  };
  Object.assign(doc, { closest: () => anchor });

  dispose = installDesktopExternalLinkInterceptor();

  const ev = Object.assign(new Event("click", { cancelable: true }), { button: 0 });
  assert.equal(doc.dispatchEvent(ev), false);
  await new Promise((r) => setImmediate(r));

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "http://127.0.0.1:4141/download/save");
  assert.equal(requests[0].token, "tok-dl");
  assert.deepEqual(requests[0].body, {
    path: "/api/v1/groups/g1/files/f1?download=1",
    fileName: "周五直播终版大屏PPT.html",
  });

  const toasts = getToasts();
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].tone, "success");
  assert.match(toasts[0].title, /周五直播终版大屏PPT\.html/);
  assert.equal(toasts[0].detail, "/Users/alice/Downloads/周五直播终版大屏PPT.html");
  assert.ok(toasts[0].action);

  toasts[0].action!.onClick();
  await new Promise((r) => setImmediate(r));
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, "http://127.0.0.1:4141/download/reveal");
  assert.deepEqual(requests[1].body, { token: "rev-123" });
});

test("downloadFileFromHref handles cancel silently, 409 busy gently, and errors visibly", async (t) => {
  resetToastsForTest();
  installDesktopWithDownload();
  t.after(() => {
    resetToastsForTest();
    setDesktopBridgeForTest(null);
  });

  let mode: "cancel" | "busy" | "error" = "cancel";
  t.mock.method(globalThis, "fetch", async () => {
    if (mode === "cancel") return Response.json({ cancelled: true });
    if (mode === "busy") return Response.json({ error: "busy" }, { status: 409 });
    return Response.json({ error: "attachment expired" }, { status: 404 });
  });

  assert.equal(await downloadFileFromHref("/api/v1/usage/requests.csv?days=7"), false);
  assert.equal(getToasts().length, 0);

  mode = "busy";
  assert.equal(await downloadFileFromHref("/api/v1/usage/requests.csv?days=7"), false);
  assert.equal(getToasts().length, 1);
  assert.equal(getToasts()[0].tone, "info");

  resetToastsForTest();
  mode = "error";
  assert.equal(await downloadFileFromHref("/api/v1/groups/g/files/missing?download=1", "missing.pdf"), false);
  assert.equal(getToasts().length, 1);
  assert.equal(getToasts()[0].tone, "error");
  assert.equal(getToasts()[0].detail, "attachment expired");
});

test("downloadBlobFile streams blobs directly to the desktop bridge", async (t) => {
  resetToastsForTest();
  installDesktopWithDownload();
  t.after(() => {
    resetToastsForTest();
    setDesktopBridgeForTest(null);
  });

  let seenUrl = "";
  let seenType = "";
  let seenText = "";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    seenUrl = url;
    seenType = (init.headers as Record<string, string>)["Content-Type"];
    seenText = await (init.body as Blob).text();
    return Response.json({
      saved: true,
      path: "/Users/alice/Downloads/diagram.svg",
      fileName: "diagram.svg",
      bytes: seenText.length,
      revealToken: "tok-svg",
    });
  });

  const ok = await downloadBlobFile(new Blob(["<svg/>"], { type: "image/svg+xml" }), "diagram.svg");
  assert.equal(ok, true);
  assert.equal(seenUrl, "http://127.0.0.1:4141/download/save?name=diagram.svg");
  assert.equal(seenType, "image/svg+xml");
  assert.equal(seenText, "<svg/>");
});

test("only desktopDownload may trigger programmatic anchor downloads", () => {
  const root = new URL("../src/", import.meta.url);
  const violations: string[] = [];
  for (const entry of readdirSync(root, { recursive: true })) {
    const rel = entry.replaceAll("\\", "/");
    if (!/\.tsx?$/.test(rel) || rel === "lib/desktopDownload.ts") continue;
    const source = readFileSync(new URL(rel, root), "utf8");
    const hasAnchorCreate = /document\.createElement\(\s*["']a["']\s*\)/.test(source);
    const hasDownloadAssign = /\.\s*download\s*=/.test(source);
    if (hasAnchorCreate && hasDownloadAssign) {
      violations.push(rel);
    }
  }
  assert.deepEqual(violations, []);
});
