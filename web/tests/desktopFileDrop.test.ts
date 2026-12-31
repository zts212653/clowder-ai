import assert from "node:assert/strict";
import test from "node:test";
import { applyDesktopDroppedItems, handleComposerFileDrop, type ComposerHandle } from "../src/lib/composerDrag.ts";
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
  const paths: string[] = [];
  const handle: ComposerHandle = {
    replaceText: () => {},
    addFiles: (files, hostId) => { added.push({ files, hostId }); },
    insertLocalPaths: (items) => { paths.push(...items.map((it) => (typeof it === "string" ? it : it.path))); },
    insertInlineTokens: () => {},
    focus: () => {},
  };
  return { handle, added, paths };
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

test("macOS screenshot thumbnail is attached as an image while ordinary files stay path references", async (t) => {
  const shot = "/var/folders/k0/T/TemporaryItems/NSIRD_screencaptureui_0ALt3C/截屏.png";
  const fakeWindow: Record<string, unknown> = {
    webkit: { messageHandlers: { external: { postMessage: () => {} } } },
    requestAnimationFrame: (fn: () => void) => { fn(); return 0; },
  };
  stubGlobals(t, fakeWindow, { elementFromPoint: () => makeFakeDropTarget("chat") });

  let respond = () => new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "Content-Type": "image/png" } });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/dropped-files")) {
      const items = [
        { path: "/Users/demo/notes.md", name: "notes.md", isDir: false, readToken: "tok-notes" },
        { path: shot, name: "截屏.png", isDir: false, readToken: "tok-shot", transient: true },
      ];
      return new Response(JSON.stringify({ items, target: "chat" }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    assert.equal(String(input), "http://127.0.0.1:49995/dropped-file/tok-shot");
    return respond();
  }) as typeof fetch;
  setDesktopBridgeForTest({ bridgeUrl: "http://127.0.0.1:49995", token: "mac-secret", platform: "darwin", canOpenSettings: true, supportsFileDrop: true });

  const drop = async () => {
    const composer = makeFakeComposer();
    const notices: string[] = [];
    const unsubscribe = subscribeDesktopFilesDropped((ev) => applyDesktopDroppedItems(ev.items, composer.handle, (msg) => notices.push(msg), (zh) => zh));
    (fakeWindow._wails as { handlePlatformFileDrop: (f: unknown, x: number, y: number) => void }).handlePlatformFileDrop([shot], 250, 100);
    await new Promise((r) => setTimeout(r, 20));
    unsubscribe();
    return { ...composer, notices };
  };

  const ok = await drop();
  assert.deepEqual(ok.paths, ["/Users/demo/notes.md"]);
  assert.equal(ok.added.length, 1);
  assert.equal(ok.added[0].files[0].name, "截屏.png");
  assert.equal(ok.added[0].files[0].type, "image/png");
  assert.equal(ok.added[0].files[0].size, 4);
  assert.deepEqual(ok.notices, []);

  // An unreadable screenshot must say so instead of leaving a path the agents cannot open.
  const cutOff = () => new Response(new ReadableStream({ pull: (c) => c.error(new Error("cut off")) }), { status: 200 });
  for (const failure of [() => new Response("gone", { status: 404 }), cutOff]) {
    respond = failure;
    const failed = await drop();
    assert.deepEqual(failed.paths, ["/Users/demo/notes.md"]);
    assert.equal(failed.added.length, 0);
    assert.equal(failed.notices.length, 1);
  }
});

test("social chat (forceUpload) uploads dropped files as attachments instead of local paths on macOS and Windows", async (t) => {
  let additionalCalls = 0;
  let stale = false;
  const fakeWindow: Record<string, unknown> = {
    chrome: {
      webview: {
        postMessage: () => {},
        postMessageWithAdditionalObjects: () => { additionalCalls++; },
      },
    },
    requestAnimationFrame: (fn: () => void) => { fn(); return 0; },
  };
  stubGlobals(t, fakeWindow);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    assert.equal(String(input), "http://127.0.0.1:49996/dropped-file/tok-coffee");
    return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "Content-Type": "image/png" } });
  }) as typeof fetch;
  setDesktopBridgeForTest({ bridgeUrl: "http://127.0.0.1:49996", token: "desk-secret", platform: "windows", canOpenSettings: true, supportsFileDrop: true });

  // Windows WebView2 local social chat -> uploads DOM File directly without native path roundtrip.
  const winDrop = makeMutableDataTransfer([new File([new Uint8Array([1, 2, 3])], "冰美式.png", { type: "image/png" })]);
  const winComposer = makeFakeComposer();
  handleComposerFileDrop({
    dataTransfer: winDrop.dt,
    clientX: 180,
    clientY: 220,
    target: "chat",
    composer: winComposer.handle,
    setNotice: () => {},
    L: (zh) => zh,
    forceUpload: true,
  });
  assert.equal(additionalCalls, 0);
  assert.deepEqual(winComposer.paths, []);
  assert.equal(winComposer.added.length, 1);
  assert.equal(winComposer.added[0].files[0].name, "冰美式.png");

  // macOS/Linux native drop in local social chat -> uploads real bytes via readToken, skips dirs with notice.
  const macComposer = makeFakeComposer();
  const notices: string[] = [];
  applyDesktopDroppedItems(
    [
      { path: "/Users/demo/Downloads/冰美式.png", name: "冰美式.png", isDir: false, readToken: "tok-coffee" },
      { path: "/Users/demo/Downloads/folder", name: "folder", isDir: true },
    ],
    macComposer.handle,
    (msg) => notices.push(msg),
    (zh) => zh,
    { forceUpload: true, isStale: () => stale },
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(macComposer.paths, []);
  assert.equal(macComposer.added.length, 1);
  assert.equal(macComposer.added[0].files[0].name, "冰美式.png");
  assert.match(notices[0] ?? "", /整个文件夹/);

  // Switching topics before dropped-file read resolves discards the upload.
  const staleComposer = makeFakeComposer();
  stale = true;
  applyDesktopDroppedItems(
    [{ path: "/Users/demo/Downloads/冰美式.png", name: "冰美式.png", isDir: false, readToken: "tok-coffee" }],
    staleComposer.handle,
    () => {},
    (zh) => zh,
    { forceUpload: true, isStale: () => stale },
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(staleComposer.added.length, 0);
});

test("dual chat drop targets route native and Windows drops exclusively by targetId", async (t) => {
  const fakeWindow: Record<string, unknown> = {
    chrome: {
      webview: {
        postMessage: () => {},
        postMessageWithAdditionalObjects: () => {},
      },
    },
  };
  const leftTarget = makeFakeDropTarget("chat", "chat-pane-left");
  const rightTarget = makeFakeDropTarget("chat", "chat-pane-right");
  let pointHit: ReturnType<typeof makeFakeDropTarget> | null = rightTarget;
  stubGlobals(t, fakeWindow, { elementFromPoint: () => pointHit });

  // Simulate a bridge that omits targetId in its response: bridge wrapper must preserve hit/pending targetId.
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ items: [{ path: "/tmp/secret.txt", name: "secret.txt", isDir: false }], target: "chat" }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;

  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:49997",
    token: "desk-secret",
    platform: "darwin",
    canOpenSettings: true,
    supportsFileDrop: true,
  });

  const leftHits: string[] = [];
  const rightHits: string[] = [];
  t.after(
    subscribeDesktopFilesDropped((ev) => {
      if (ev.target === "chat" && ev.targetId === "chat-pane-left") leftHits.push(ev.items[0].path);
      if (ev.target === "chat" && ev.targetId === "chat-pane-right") rightHits.push(ev.items[0].path);
    }),
  );

  const wails = fakeWindow._wails as { handlePlatformFileDrop: (f: unknown, x: number, y: number) => void };
  // Drop on right pane -> only right pane receives it; left stays clean.
  pointHit = rightTarget;
  wails.handlePlatformFileDrop(["/tmp/secret.txt"], 900, 500);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(rightHits, ["/tmp/secret.txt"]);
  assert.deepEqual(leftHits, []);

  // Windows WebView2 drop when elementFromPoint misses -> falls back to pending targetId.
  pointHit = null;
  const winDrop = makeMutableDataTransfer([new File([new Uint8Array([1])], "win.txt", { type: "text/plain" })]);
  handleComposerFileDrop({
    dataTransfer: winDrop.dt,
    clientX: 900,
    clientY: 500,
    target: "chat",
    targetId: "chat-pane-right",
    composer: makeFakeComposer().handle,
    setNotice: () => {},
    L: (zh) => zh,
  });
  winDrop.clear();
  wails.handlePlatformFileDrop(["C:\\tmp\\win.txt"], 900, 500);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(rightHits.length, 2);
  assert.deepEqual(leftHits, []);

  // Drop on left pane -> only left pane receives it.
  pointHit = leftTarget;
  wails.handlePlatformFileDrop(["/tmp/public.txt"], 300, 500);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(leftHits.length, 1);
  assert.equal(rightHits.length, 2);
});
