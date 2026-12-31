import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import React, { act } from "react";
import { registerMobileBack } from "../src/lib/mobileBack.ts";
import { createRoot } from "react-dom/client";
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
  installAndroidBridgeHooks,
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
import { buildInboxPendingEntries } from "../src/lib/inbox.ts";
import { createMinimalReactDom, makeApproval, makeTopic, withViteSSR } from "./_helpers.ts";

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
    installAndroidBridgeHooks();
    const order: string[] = [];
    const u1 = registerMobileBack(() => {
      order.push("base");
      return true;
    });
    const u2 = registerMobileBack(() => {
      order.push("modal");
      return false;
    });
    assert.equal(win.__clowderAndroidBack?.(), true);
    assert.deepEqual(order, ["modal", "base"]);
    u2();
    u1();
    assert.equal(win.__clowderAndroidBack?.(), false);
  });

  it("dismisses a visible dialog before falling back to the mobile shell", () => {
    const { win } = installMockAndroidWindow();
    const previous = globalThis.document;
    const events: string[] = [];
    const dialog = {
      dispatchEvent(e: Event) { events.push(e.type); return true; },
      close() { events.push("close"); },
    };
    installAndroidBridgeHooks();
    const off = registerMobileBack(() => { events.push("shell"); return true; });
    try {
      globalThis.document = { querySelector: () => dialog } as unknown as Document;
      assert.equal(win.__clowderAndroidBack?.(), true);
      assert.deepEqual(events, ["cancel", "close"]);
    } finally {
      off();
      globalThis.document = previous;
    }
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

  it("silences Android native notifications for muted topics and local/cross-host approvals", async () => {
    const dom = createMinimalReactDom();
    const sent: Array<{ tag: string; kind: string; hostId: string; topicId: string }> = [];
    const { native } = installMockAndroidWindow({
      showNotification: (raw) => sent.push(JSON.parse(raw)),
    });
    (dom.win as Record<string, unknown>).__clowderAndroid = native;
    const restore = dom.install();
    try {
      await withViteSSR(async (vite) => {
        const { useAndroidMobileShell } = (await vite.ssrLoadModule(
          "/src/components/mobile/useAndroidMobileShell.ts",
        )) as typeof import("../src/components/mobile/useAndroidMobileShell.ts");
        const Harness = (props: { topics: ReturnType<typeof makeTopic>[]; pendingByHost: Record<string, any[]> }) => {
          useAndroidMobileShell({
            activeHost: { deviceId: "host-a", deviceName: "Mac", online: true, via: "lan", sessionReady: true } as any,
            activeHostId: "host-a",
            activeTopic: undefined,
            topics: props.topics,
            pendingByHost: props.pendingByHost,
            inTopicView: false,
            activeTab: "chats",
            workbenchSection: "home",
            sheet: "none",
            hasLightbox: false,
            hasEvoModal: false,
            L: (zh) => zh,
            closeLightbox: () => {},
            closeEvoModal: () => {},
            closeSheet: () => {},
            exitTopic: () => {},
            setActiveTab: () => {},
            setWorkbenchSection: () => {},
            openTopic: () => {},
            applyComposerFill: () => {},
            showToast: () => {},
          });
          return null;
        };

        const root = createRoot(dom.container as unknown as Element);
        const baseTopics = [
          makeTopic({ id: "grp-ok", externalKey: "clowder:group:g1", status: "idle" }),
          makeTopic({ id: "grp-muted", externalKey: "clowder:group:g2", status: "idle", muted: true }),
          makeTopic({ id: "err-ok", status: "idle" }),
          makeTopic({ id: "err-muted", status: "idle", muted: true }),
        ];
        await act(async () => {
          root.render(React.createElement(Harness, { topics: baseTopics, pendingByHost: {} }));
        });
        assert.equal(sent.length, 0);

        const nextTopics = [
          makeTopic({ id: "grp-ok", externalKey: "clowder:group:g1", status: "needs_reply", needsReplyNote: "@你" }),
          makeTopic({ id: "grp-muted", externalKey: "clowder:group:g2", status: "needs_reply", needsReplyNote: "@你", muted: true }),
          makeTopic({ id: "err-ok", status: "error", statusNote: "boom" }),
          makeTopic({ id: "err-muted", status: "error", statusNote: "boom", muted: true }),
        ];
        const localApprovals = [
          makeApproval({ id: "apr-local-ok", topicId: "err-ok", status: "pending" }),
          makeApproval({ id: "apr-local-muted", topicId: "err-muted", status: "pending" }),
        ];
        const remoteTopics = [
          makeTopic({ id: "rem-ok", status: "idle" }),
          makeTopic({ id: "rem-muted", status: "idle", muted: true }),
        ];
        const remoteApprovals = [
          makeApproval({ id: "apr-rem-ok", topicId: "rem-ok", status: "pending" }),
          makeApproval({ id: "apr-rem-muted", topicId: "rem-muted", status: "pending" }),
        ];
        const pendingByHost = {
          "host-a": buildInboxPendingEntries(localApprovals, nextTopics).map((e) => ({ ...e, hostId: "host-a", hostName: "Mac" })),
          "host-b": buildInboxPendingEntries(remoteApprovals, remoteTopics).map((e) => ({ ...e, hostId: "host-b", hostName: "Win" })),
        };
        // Both muted approvals remain in Inbox entries, while Android notifications only fire for the 4 unmuted items.
        assert.equal(pendingByHost["host-a"].some((e) => e.approval?.id === "apr-local-muted"), true);
        assert.equal(pendingByHost["host-b"].some((e) => e.approval?.id === "apr-rem-muted"), true);

        await act(async () => {
          root.render(React.createElement(Harness, { topics: nextTopics, pendingByHost }));
        });
        assert.deepEqual(
          sent.map((n) => `${n.hostId}:${n.tag}:${n.kind}`).sort(),
          [
            "host-a:approval:err-ok:approval",
            "host-a:topic:err-ok:error",
            "host-a:topic:grp-ok:ping",
            "host-b:approval:rem-ok:approval",
          ],
        );
        await act(async () => { root.unmount(); });
      });
    } finally {
      restore();
    }
  });
});
