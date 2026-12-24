import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { api, workHTMLPreviewUrl, workVersionRawUrl } from "../src/lib/api.ts";
import { isDesktopApp, setDesktopBridgeForTest } from "../src/lib/desktopBridge.ts";
import {
  createWorkDownloadController,
  type WorkDownloadState,
} from "../src/lib/workDownload.ts";

type Result = { ok: boolean; path: string; index: number };

function defer<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function last(states: WorkDownloadState[]): WorkDownloadState {
  const state = states[states.length - 1];
  assert.ok(state);
  return state;
}

test("download blocks reentry, saves path, retries failure and reveals by copy index", async () => {
  const gate = defer<Result>();
  const downloads: number[] = [];
  const states: WorkDownloadState[] = [];
  const reveals: Array<[string, number, number]> = [];
  let mode: "pending" | "fail" | "ok" = "pending";
  const ctrl = createWorkDownloadController(
    "wk_1",
    2,
    {
      downloadWorkVersion: async (_id, version) => {
        downloads.push(version);
        if (mode === "pending") return gate.promise;
        if (mode === "fail") throw new Error("disk full");
        return { ok: true, path: "/Downloads/board (1).html", index: 1 };
      },
      revealWorkDownload: async (id, version, index) => {
        reveals.push([id, version, index]);
        return { ok: true };
      },
    },
    (s) => states.push(s),
  );
  const first = ctrl.download();
  assert.equal(last(states).phase, "downloading");
  assert.equal(last(states).saved, undefined);
  await ctrl.download();
  assert.equal(downloads.length, 1);
  gate.resolve({ ok: true, path: "/Downloads/board.html", index: 0 });
  await first;
  assert.equal(last(states).saved?.path, "/Downloads/board.html");
  const reveal = ctrl.reveal();
  assert.deepEqual(reveals[0], ["wk_1", 2, 0]);
  assert.equal(last(states).revealBusy, true);
  await ctrl.reveal();
  assert.equal(reveals.length, 1);
  await reveal;
  assert.equal(last(states).revealError, undefined);
  mode = "fail";
  await ctrl.download();
  assert.equal(last(states).phase, "error");
  assert.equal(last(states).error, "disk full");
  assert.equal(last(states).saved?.path, "/Downloads/board.html");
  mode = "ok";
  await ctrl.download();
  assert.equal(last(states).saved?.path, "/Downloads/board (1).html");
  assert.equal(last(states).saved?.index, 1);
  await ctrl.reveal();
  assert.deepEqual(reveals[1], ["wk_1", 2, 1]);
});

test("reveal failure keeps saved path and clicking retry succeeds", async () => {
  const states: WorkDownloadState[] = [];
  const reveals: number[] = [];
  let failReveal = true;
  const ctrl = createWorkDownloadController(
    "wk_1",
    2,
    {
      downloadWorkVersion: async () => ({
        ok: true,
        path: "/Downloads/board.html",
        index: 0,
      }),
      revealWorkDownload: async (_id, _version, index) => {
        reveals.push(index);
        if (failReveal) throw new Error("open failed");
        return { ok: true };
      },
    },
    (s) => states.push(s),
  );
  await ctrl.download();
  assert.equal(last(states).saved?.path, "/Downloads/board.html");
  await ctrl.reveal();
  assert.equal(last(states).phase, "saved");
  assert.equal(last(states).saved?.path, "/Downloads/board.html");
  assert.equal(last(states).revealError, "open failed");
  assert.equal(last(states).revealBusy, false);
  failReveal = false;
  await ctrl.reveal();
  assert.deepEqual(reveals, [0, 0]);
  assert.equal(last(states).saved?.path, "/Downloads/board.html");
  assert.equal(last(states).revealError, undefined);
  assert.equal(last(states).revealBusy, false);
});

test("dispose drops stale completion; rebuilt controller works and reveal cannot overwrite downloading", async () => {
  const stale = defer<Result>();
  const states: WorkDownloadState[] = [];
  const first = createWorkDownloadController(
    "wk_1",
    1,
    {
      downloadWorkVersion: () => stale.promise,
      revealWorkDownload: async () => ({ ok: true }),
    },
    (s) => states.push(s),
  );
  const pending = first.download();
  first.dispose();
  stale.resolve({ ok: true, path: "/stale.html", index: 0 });
  await pending;
  assert.equal(states.length, 1);
  const revealed: number[] = [];
  const second = defer<Result>();
  let attempt = 0;
  const rebuilt = createWorkDownloadController(
    "wk_1",
    1,
    {
      downloadWorkVersion: () =>
        ++attempt === 1
          ? Promise.resolve({ ok: true, path: "/fresh.html", index: 0 })
          : second.promise,
      revealWorkDownload: async (_id, _version, index) => {
        revealed.push(index);
        return { ok: true };
      },
    },
    (s) => states.push(s),
  );
  await rebuilt.download();
  await rebuilt.reveal();
  assert.deepEqual(revealed, [0]);
  assert.equal(last(states).saved?.path, "/fresh.html");
  const redownload = rebuilt.download();
  await rebuilt.reveal();
  assert.equal(last(states).phase, "downloading");
  assert.deepEqual(revealed, [0]);
  second.resolve({ ok: true, path: "/fresh (1).html", index: 1 });
  await redownload;
  assert.equal(last(states).saved?.path, "/fresh (1).html");
});

test("download API posts path-safe endpoints, reveal sends index only, web keeps native raw link", async () => {
  const origFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return url.endsWith("/download")
      ? Response.json({ ok: true, path: "D:\\Downloads\\board (1).html", index: 1 })
      : Response.json({ ok: true });
  }) as typeof fetch;
  try {
    const saved = await api.downloadWorkVersion("wk/a", 3);
    assert.equal(saved.path, "D:\\Downloads\\board (1).html");
    assert.equal(saved.index, 1);
    assert.equal(calls[0].url, "/api/v1/works/wk%2Fa/versions/3/download");
    assert.equal(calls[0].init?.method, "POST");
    await api.revealWorkDownload("wk/a", 3, 1);
    assert.equal(calls[1].url, "/api/v1/works/wk%2Fa/versions/3/download/reveal");
    assert.equal(calls[1].init?.method, "POST");
    assert.deepEqual(JSON.parse(String(calls[1].init?.body)), { index: 1 });
  } finally {
    globalThis.fetch = origFetch;
  }
  setDesktopBridgeForTest(null);
  assert.equal(isDesktopApp(), false);
  assert.equal(
    workVersionRawUrl("wk_1", 2, true),
    "/api/v1/works/wk_1/versions/2/raw?download=1",
  );
  assert.equal(
    workVersionRawUrl("wk_1", 2),
    "/api/v1/works/wk_1/versions/2/raw",
  );
  const preview = workHTMLPreviewUrl("wk_1", 2);
  assert.equal(preview, "/api/v1/works/wk_1/versions/2/raw?csp=2");
  assert.notEqual(preview, workVersionRawUrl("wk_1", 2));
  assert.equal(preview, workHTMLPreviewUrl("wk_1", 2));
  assert.equal(preview.includes("download"), false);
  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:65100",
    token: "tok",
    platform: "windows",
    canOpenSettings: false,
  });
  assert.equal(isDesktopApp(), true);
  setDesktopBridgeForTest(null);
});

const srcDir = path.resolve(import.meta.dirname, "..", "src");

function parseSource(relative: string): ts.SourceFile {
  const file = path.join(srcDir, relative);
  return ts.createSourceFile(
    file,
    fs.readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    relative.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (c) => walk(c, visit));
}

function iframes(relative: string): Array<Map<string, string | true>> {
  const sf = parseSource(relative);
  const out: Array<Map<string, string | true>> = [];
  walk(sf, (node) => {
    if (
      (!ts.isJsxSelfClosingElement(node) && !ts.isJsxOpeningElement(node)) ||
      node.tagName.getText(sf) !== "iframe"
    ) {
      return;
    }
    const attrs = new Map<string, string | true>();
    for (const prop of node.attributes.properties) {
      if (!ts.isJsxAttribute(prop)) continue;
      const init = prop.initializer;
      attrs.set(
        prop.name.getText(sf),
        !init
          ? true
          : ts.isStringLiteral(init)
            ? init.text
            : init.getText(sf),
      );
    }
    out.push(attrs);
  });
  return out;
}

function sandboxTokens(value: string | true | undefined): string[] {
  return typeof value === "string" ? value.trim().split(/\s+/) : [];
}

test("full-size HTML previews delegate fullscreen and allow downloads while inline and thumbnail frames stay sandboxed", () => {
  const full = (relative: string, className: string) => {
    const frame = iframes(relative).find(
      (a) => a.get("className") === className && a.has("sandbox"),
    );
    assert.ok(frame, `${relative}: missing ${className}`);
    assert.deepEqual(sandboxTokens(frame.get("sandbox")), ["allow-scripts", "allow-downloads"]);
    assert.equal(frame.get("allowFullScreen"), true);
    assert.equal(frame.get("allow"), "fullscreen *");
  };
  full("components/WorkPreviewSurface.tsx", "work-detail-iframe");
  assert.equal(iframes("ui/MessageWorkCard.tsx").length, 0);
  full("components/CenterTabViewer.tsx", "center-viewer-embed");
  full("components/markdown/HtmlVisualFrame.tsx", "md-visual-iframe-full");
  const inline = iframes("components/markdown/HtmlVisualFrame.tsx").find(
    (a) => a.get("className") === "md-visual-iframe",
  );
  assert.ok(inline);
  assert.deepEqual(sandboxTokens(inline.get("sandbox")), ["allow-scripts"]);
  assert.equal(inline.has("allowFullScreen"), false);
  assert.equal(inline.has("allow"), false);
  const thumbs = iframes("components/WorkCard.tsx");
  assert.ok(thumbs.length > 0);
  for (const frame of thumbs) {
    assert.deepEqual(sandboxTokens(frame.get("sandbox")), ["allow-scripts"]);
    assert.equal(frame.has("allowFullScreen"), false);
    assert.equal(frame.has("allow"), false);
  }
});
