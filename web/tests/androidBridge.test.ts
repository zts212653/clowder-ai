import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  acceptAndroidVideo,
  checkAndroidUpdate,
  drainPendingAndroidEvents,
  fetchAndroidSharedFiles,
  getAndroidHostInfo,
  getAndroidUpdateState,
  hasAndroidUpdateReady,
  isAndroidApp,
  isAndroidKeepAliveActive,
  prepareAndroidVideoCapture,
  registerAndroidBackHandler,
  requestAndroidQrScan,
  resetAndroidBridgeForTest,
  saveAndroidDownloadBlob,
  setAndroidKeepAlive,
  setAndroidUpdateChannel,
  startAndroidUpdateInstall,
  subscribeAndroidEvents,
  supportsAndroidSelfUpdate,
  type AndroidNativeEvent,
  type ClowderAndroidNative,
} from "../src/lib/androidBridge.ts";
import {
  detectRelayOrigin,
  shouldAttemptDirectLan,
  shouldSkipHiddenIdleProbe,
} from "../src/lib/relayClientHelpers.ts";

type TestAndroidWindow = {
  __clowderAndroid?: ClowderAndroidNative;
  __clowderAndroidEvent?: (raw: string) => void;
  __clowderAndroidBack?: () => boolean;
};

const origWindow = globalThis.window;
const origFetch = globalThis.fetch;

function installMockAndroidWindow(overrides: Partial<ClowderAndroidNative> = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const win: TestAndroidWindow = {};
  const native: ClowderAndroidNative = {
    getInfo: () =>
      JSON.stringify({
        appVersion: "2.1.3",
        versionCode: 20103,
        sdkInt: 35,
        deviceModel: "Pixel 9",
        keepAliveEnabled: false,
        notificationsGranted: true,
        canNotify: true,
      }),
    setSystemBars: (bg, isDark) => calls.push({ method: "setSystemBars", args: [bg, isDark] }),
    openQrScanner: () => calls.push({ method: "openQrScanner", args: [] }),
    showNotification: (json) => calls.push({ method: "showNotification", args: [json] }),
    clearNotification: (tag) => calls.push({ method: "clearNotification", args: [tag] }),
    setKeepAliveEnabled: (enabled) => calls.push({ method: "setKeepAliveEnabled", args: [enabled] }),
    updateKeepAliveStatus: (t, s) => calls.push({ method: "updateKeepAliveStatus", args: [t, s] }),
    requestNotificationPermission: () => calls.push({ method: "requestNotificationPermission", args: [] }),
    openBatteryOptimizationSettings: () => calls.push({ method: "openBatteryOptimizationSettings", args: [] }),
    beginFileSave: (id, name, mime) => calls.push({ method: "beginFileSave", args: [id, name, mime] }),
    writeFileChunk: (id, b64) => calls.push({ method: "writeFileChunk", args: [id, b64] }),
    finishFileSave: (id) => {
      calls.push({ method: "finishFileSave", args: [id] });
      win.__clowderAndroidEvent?.(
        JSON.stringify({ type: "file_save_result", requestId: id, saved: true, path: "Download/Clowder/a.txt" }),
      );
    },
    drainPendingEvents: () => "[]",
    releaseSharedFile: (token) => calls.push({ method: "releaseSharedFile", args: [token] }),
    ...overrides,
  };
  win.__clowderAndroid = native;
  Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
  return { win, native, calls };
}

afterEach(() => {
  resetAndroidBridgeForTest();
  Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true, writable: true });
  Object.defineProperty(globalThis, "fetch", { value: origFetch, configurable: true, writable: true });
});

describe("androidBridge", () => {
  it("scopes camera launch and acceptance to the draft and remains optional on older shells", () => {
    const key = "mobile:one:topic";
    const { native, calls } = installMockAndroidWindow();
    prepareAndroidVideoCapture(key, true);
    acceptAndroidVideo(key, "old.mp4");
    assert.deepEqual(calls, []);
    const captures: unknown[] = [];
    native.prepareVideoCapture = (...args) => captures.push(args);
    native.videoAccepted = (...args) => captures.push(args);
    prepareAndroidVideoCapture(key, false);
    acceptAndroidVideo(key, "capture_1.mp4");
    assert.deepEqual(captures, [[key, false], [key, "capture_1.mp4"]]);
  });

  it("stays inert when native bridge is absent", async () => {
    Object.defineProperty(globalThis, "window", { value: undefined, configurable: true, writable: true });
    assert.equal(isAndroidApp(), false);
    assert.equal(getAndroidHostInfo(), null);
    assert.equal(isAndroidKeepAliveActive(), false);
    assert.equal(await requestAndroidQrScan(), null);
    assert.deepEqual(drainPendingAndroidEvents(), []);
  });

  it("forces relay shell mode and enables LAN direct + background probe in Android shell", async () => {
    installMockAndroidWindow();
    assert.equal(isAndroidApp(), true);
    assert.equal(await detectRelayOrigin(false), true);
    assert.equal(shouldAttemptDirectLan(true), true);
    const origDoc = globalThis.document;
    Object.defineProperty(globalThis, "document", {
      value: { visibilityState: "hidden" },
      configurable: true,
      writable: true,
    });
    try {
      assert.equal(shouldSkipHiddenIdleProbe(), true);
      setAndroidKeepAlive(true);
      assert.equal(shouldSkipHiddenIdleProbe(), false);
    } finally {
      Object.defineProperty(globalThis, "document", {
        value: origDoc,
        configurable: true,
        writable: true,
      });
    }
  });

  it("runs back handlers in LIFO order and stops on first consumer", () => {
    const { win } = installMockAndroidWindow();
    const order: string[] = [];
    const u1 = registerAndroidBackHandler(() => {
      order.push("base");
      return true;
    });
    const u2 = registerAndroidBackHandler(() => {
      order.push("modal");
      return false;
    });
    assert.equal(win.__clowderAndroidBack?.(), true);
    assert.deepEqual(order, ["modal", "base"]);
    u2();
    u1();
    assert.equal(win.__clowderAndroidBack?.(), false);
  });

  it("resolves QR scanner results and handles cancellation", async () => {
    const { win } = installMockAndroidWindow({
      openQrScanner: () => {
        queueMicrotask(() =>
          win.__clowderAndroidEvent?.(
            JSON.stringify({ type: "qr_result", value: "https://relay.example/#pair=abc" }),
          ),
        );
      },
    });
    assert.equal(await requestAndroidQrScan(), "https://relay.example/#pair=abc");

    win.__clowderAndroid!.openQrScanner = () => {
      queueMicrotask(() =>
        win.__clowderAndroidEvent?.(JSON.stringify({ type: "qr_result", cancelled: true })),
      );
    };
    assert.equal(await requestAndroidQrScan(), null);
  });

  it("streams blobs in base64 chunks and resolves file_save_result", async () => {
    const { calls } = installMockAndroidWindow();
    const blob = new Blob(["hello clowder"], { type: "text/plain" });
    const res = await saveAndroidDownloadBlob(blob, "note.txt");
    assert.equal(res.saved, true);
    assert.equal(res.path, "Download/Clowder/a.txt");
    assert.equal(calls.filter((c) => c.method === "beginFileSave").length, 1);
    assert.equal(calls.filter((c) => c.method === "writeFileChunk").length, 1);
    assert.equal(calls.filter((c) => c.method === "finishFileSave").length, 1);
  });

  it("fetches staged shared files via /__android_share and releases tokens", async () => {
    const { calls } = installMockAndroidWindow();
    Object.defineProperty(globalThis, "fetch", {
      value: async (input: string) => {
        assert.equal(input, "/__android_share/tok_123");
        return new Response("img-bytes", { status: 200, headers: { "Content-Type": "image/png" } });
      },
      configurable: true,
      writable: true,
    });
    const files = await fetchAndroidSharedFiles([
      { token: "tok_123", name: "shot.png", mimeType: "image/png", size: 9 },
    ]);
    assert.equal(files.length, 1);
    assert.equal(files[0].name, "shot.png");
    assert.equal(files[0].type, "image/png");
    assert.deepEqual(
      calls.filter((c) => c.method === "releaseSharedFile").map((c) => c.args[0]),
      ["tok_123"],
    );
  });

  it("tracks keepAlive state updates and dispatches native events", () => {
    const { win } = installMockAndroidWindow();
    const seen: AndroidNativeEvent[] = [];
    const unsub = subscribeAndroidEvents((ev) => seen.push(ev));
    setAndroidKeepAlive(true);
    assert.equal(isAndroidKeepAliveActive(), true);
    win.__clowderAndroidEvent?.(
      JSON.stringify({ type: "state_changed", keepAliveEnabled: false, notificationsGranted: true }),
    );
    assert.equal(isAndroidKeepAliveActive(), false);
    assert.equal(seen.length, 1);
    unsub();
  });

  it("handles self-update bridge calls gracefully on both legacy and updated shells", () => {
    installMockAndroidWindow();
    assert.equal(supportsAndroidSelfUpdate(), false);
    assert.equal(getAndroidUpdateState(), null);
    assert.equal(hasAndroidUpdateReady(null), false);

    resetAndroidBridgeForTest();
    const { win, calls } = installMockAndroidWindow({
      getUpdateState: () =>
        JSON.stringify({
          status: "available",
          channel: "beta",
          currentVersion: "2.1.3-beta.8",
          latestVersion: "2.1.3-beta.9",
        }),
      checkForUpdate: (manual) => calls.push({ method: "checkForUpdate", args: [manual] }),
      setUpdateChannel: (ch) => calls.push({ method: "setUpdateChannel", args: [ch] }),
      startUpdateInstall: () => calls.push({ method: "startUpdateInstall", args: [] }),
    });
    assert.equal(supportsAndroidSelfUpdate(), true);
    const initial = getAndroidUpdateState();
    assert.equal(initial?.latestVersion, "2.1.3-beta.9");
    assert.equal(hasAndroidUpdateReady(initial), true);

    const events: AndroidNativeEvent[] = [];
    const unsub = subscribeAndroidEvents((ev) => events.push(ev));
    checkAndroidUpdate(true);
    setAndroidUpdateChannel("stable");
    startAndroidUpdateInstall();
    win.__clowderAndroidEvent?.(
      JSON.stringify({
        type: "update_state",
        state: { status: "up_to_date", channel: "stable", currentVersion: "2.1.3" },
      }),
    );
    assert.deepEqual(
      calls.map((c) => [c.method, c.args]),
      [
        ["checkForUpdate", [true]],
        ["setUpdateChannel", ["stable"]],
        ["startUpdateInstall", []],
      ],
    );
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "update_state");
    assert.equal(hasAndroidUpdateReady(events[0].state), false);
    unsub();
  });
});
