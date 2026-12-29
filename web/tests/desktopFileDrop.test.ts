import assert from "node:assert/strict";
import test from "node:test";
import { handleComposerFileDrop, type ComposerHandle } from "../src/lib/composerDrag.ts";
import {
  setDesktopBridgeForTest,
  subscribeDesktopFilesDropped,
  type DesktopFilesDroppedEvent,
} from "../src/lib/desktopBridge.ts";
import { relayClient } from "../src/lib/relayClient.ts";

function makeFakeDropTarget(target: string, id = "chat-pane") {
  const classes = new Set<string>();
  const el = {
    id,
    classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c), contains: (c: string) => classes.has(c) },
    getAttribute: (name: string) => (name === "data-file-drop-target" ? target : null),
    closest: (sel: string) => (sel === "[data-file-drop-target]" ? el : null),
  };
  return el;
}

function makeFakeComposer() {
  const added: Array<{ files: File[]; hostId?: string }> = [];
  const handle: ComposerHandle = {
    replaceText: () => {},
    addFiles: (files, hostId) => { added.push({ files, hostId }); },
    insertLocalPaths: () => {},
    insertInlineTokens: () => {},
    focus: () => {},
  };
  return { handle, added };
}

function makeMutableDataTransfer(files: File[]) {
  let cleared = false;
  const items = files.map((file) => ({
    kind: "file",
    getAsFile: () => (cleared ? null : file),
    webkitGetAsEntry: () => (cleared ? null : { isDirectory: false }),
  }));
  const dt = {
    types: ["Files"],
    get items() { return cleared ? [] : items; },
    get files() { return cleared ? [] : files; },
  } as unknown as DataTransfer;
  return { dt, clear: () => { cleared = true; } };
}

function stubGlobals(t: test.TestContext, win: Record<string, unknown>, doc?: Record<string, unknown>) {
  const origWindow = (globalThis as { window?: unknown }).window;
  const origDocument = (globalThis as { document?: unknown }).document;
  const origFetch = globalThis.fetch;
  t.after(() => {
    setDesktopBridgeForTest(null);
    globalThis.fetch = origFetch;
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = origWindow;
    if (origDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = origDocument;
  });
  (globalThis as { window?: unknown }).window = win;
  if (doc) (globalThis as { document?: unknown }).document = doc;
}

test("Windows WebView2 drop resolves local paths via Wails bridge and blocks unhandled file navigation", async (t) => {
  const postedMsgs: string[] = [];
  const postedAdditional: Array<{ message: string; objects: unknown[] }> = [];
  const winListeners = new Map<string, Set<(e: Event) => void>>();
  const fakeWindow: Record<string, unknown> = {
    chrome: {
      webview: {
        postMessage: (msg: string) => postedMsgs.push(msg),
        postMessageWithAdditionalObjects: (message: string, objects: unknown[]) => postedAdditional.push({ message, objects }),
      },
    },
    addEventListener: (type: string, fn: (e: Event) => void) => {
      const set = winListeners.get(type) ?? new Set();
      set.add(fn);
      winListeners.set(type, set);
    },
    removeEventListener: (type: string, fn: (e: Event) => void) => { winListeners.get(type)?.delete(fn); },
  };
  const chatTarget = makeFakeDropTarget("chat");
  stubGlobals(t, fakeWindow, { elementFromPoint: (x: number, y: number) => (x >= 100 && y >= 100 ? chatTarget : null) });

  const bridgeCalls: Array<{ url: string; token: string | null; body: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    bridgeCalls.push({ url: String(input), token: new Headers(init?.headers).get("X-Clowder-Desktop-Token"), body });
    return new Response(
      JSON.stringify({ items: [{ path: "C:\\Users\\demo\\答题.png", name: "答题.png", isDir: false, size: 12, readToken: "tok1" }], target: body.target, targetId: body.targetId }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  setDesktopBridgeForTest({ bridgeUrl: "http://127.0.0.1:49991", token: "desk-secret", platform: "windows", canOpenSettings: true, supportsFileDrop: true });
  assert.deepEqual(postedMsgs, ["wails:runtime:ready"]);
  const wails = fakeWindow._wails as {
    handlePlatformFileDrop: (filenames: unknown, x: number, y: number) => void;
    setResizable?: (resizable: boolean) => void;
  };
  assert.equal(typeof wails.setResizable, "function");
  assert.doesNotThrow(() => wails.setResizable?.(true));

  const delivered: DesktopFilesDroppedEvent[] = [];
  t.after(subscribeDesktopFilesDropped((ev) => delivered.push(ev)));

  const { dt, clear } = makeMutableDataTransfer([new File([new Uint8Array([1, 2, 3])], "答题.png", { type: "image/png" })]);
  const composer = makeFakeComposer();
  handleComposerFileDrop({ dataTransfer: dt, clientX: 412.6, clientY: 289.4, target: "chat", composer: composer.handle, setNotice: () => {}, L: (zh) => zh });
  clear();

  assert.equal(postedAdditional.length, 1);
  assert.equal(postedAdditional[0].message, "file:drop:413:289");
  wails.handlePlatformFileDrop(["C:\\Users\\demo\\答题.png"], 413, 289);
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(bridgeCalls[0].url, "http://127.0.0.1:49991/dropped-files");
  assert.equal(bridgeCalls[0].token, "desk-secret");
  assert.equal(delivered[0].items[0].path, "C:\\Users\\demo\\答题.png");
  assert.equal(composer.added.length, 0);

  let prevented = false;
  for (const fn of winListeners.get("drop") ?? []) {
    fn({ type: "drop", defaultPrevented: false, dataTransfer: { types: ["Files"], dropEffect: "copy" }, preventDefault: () => { prevented = true; } } as unknown as Event);
  }
  assert.equal(prevented, true);

  setDesktopBridgeForTest(null);
  assert.equal(wails.setResizable, undefined);
});

test("Windows WebView2 virtual drop falls back to captured File and remote mode uploads directly", (t) => {
  const origRemote = relayClient.isRemoteMode;
  const origActiveHost = relayClient.getActiveHostId;
  t.after(() => {
    relayClient.isRemoteMode = origRemote;
    relayClient.getActiveHostId = origActiveHost;
  });

  let additionalCalls = 0;
  const fakeWindow: Record<string, unknown> = {
    chrome: { webview: { postMessage: () => {}, postMessageWithAdditionalObjects: () => { additionalCalls++; } } },
  };
  stubGlobals(t, fakeWindow);
  setDesktopBridgeForTest({ bridgeUrl: "http://127.0.0.1:49992", token: "desk-secret", platform: "windows", canOpenSettings: true, supportsFileDrop: true });

  // Local mode virtual file -> empty Wails path triggers captured File fallback even after DataTransfer clears.
  const virtualDrop = makeMutableDataTransfer([new File([new Uint8Array([9])], "virtual.png", { type: "image/png" })]);
  const localComposer = makeFakeComposer();
  handleComposerFileDrop({ dataTransfer: virtualDrop.dt, clientX: 200, clientY: 200, target: "chat", composer: localComposer.handle, setNotice: () => {}, L: (zh) => zh });
  virtualDrop.clear();
  (fakeWindow._wails as { handlePlatformFileDrop: (f: unknown, x: number, y: number) => void }).handlePlatformFileDrop(null, 200, 200);
  assert.equal(additionalCalls, 1);
  assert.equal(localComposer.added[0].files[0].name, "virtual.png");

  // Remote mode -> uploads DOM File directly without invoking postMessageWithAdditionalObjects.
  relayClient.isRemoteMode = () => true;
  relayClient.getActiveHostId = () => "remote-host-1";
  const remoteDrop = makeMutableDataTransfer([new File([new Uint8Array([4])], "remote.png", { type: "image/png" })]);
  const remoteComposer = makeFakeComposer();
  handleComposerFileDrop({ dataTransfer: remoteDrop.dt, clientX: 120, clientY: 120, target: "draft", composer: remoteComposer.handle, setNotice: () => {}, L: (zh) => zh });
  assert.equal(additionalCalls, 1);
  assert.equal(remoteComposer.added[0].hostId, "remote-host-1");
  assert.equal(remoteComposer.added[0].files[0].name, "remote.png");
});

test("macOS native drop ignores points outside [data-file-drop-target] and toggles hover highlight", async (t) => {
  const macMsgs: string[] = [];
  const fakeWindow: Record<string, unknown> = {
    webkit: { messageHandlers: { external: { postMessage: (m: string) => macMsgs.push(m) } } },
  };
  const chatTarget = makeFakeDropTarget("chat");
  stubGlobals(t, fakeWindow, { elementFromPoint: (x: number) => (x >= 200 ? chatTarget : null) });

  let fetchCount = 0;
  globalThis.fetch = (async () => {
    fetchCount++;
    return new Response(JSON.stringify({ items: [{ path: "/tmp/a.png", name: "a.png", isDir: false }], target: "chat" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  setDesktopBridgeForTest({ bridgeUrl: "http://127.0.0.1:49994", token: "mac-secret", platform: "darwin", canOpenSettings: true, supportsFileDrop: true });
  assert.deepEqual(macMsgs, ["wails:runtime:ready"]);

  const wails = fakeWindow._wails as {
    handleDragEnter: () => void;
    handleDragOver: (x: number, y: number) => void;
    handleDragLeave: () => void;
    handlePlatformFileDrop: (filenames: unknown, x: number, y: number) => void;
  };
  wails.handleDragEnter();
  wails.handleDragOver(250, 100);
  assert.equal(chatTarget.classList.contains("file-drop-target-active"), true);
  wails.handleDragLeave();
  assert.equal(chatTarget.classList.contains("file-drop-target-active"), false);

  wails.handlePlatformFileDrop(["/tmp/a.png"], 50, 100);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCount, 0);

  const delivered: DesktopFilesDroppedEvent[] = [];
  t.after(subscribeDesktopFilesDropped((ev) => delivered.push(ev)));
  wails.handlePlatformFileDrop(["/tmp/a.png"], 250, 100);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCount, 1);
  assert.equal(delivered[0].items[0].path, "/tmp/a.png");
});
