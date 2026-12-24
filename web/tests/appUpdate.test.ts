import assert from "node:assert/strict";
import test from "node:test";
import {
  applyAppUpdate,
  checkForAppUpdate,
  closeUpdateModal,
  dismissUpdateNotice,
  formatUpdateAvailableEmptyHint,
  formatUpdateRestartingBanner,
  formatUpdateWaitingIdleBanner,
  getAppUpdateState,
  isPrereleaseVersion,
  openUpdateModal,
  openUpdateReleasePage,
  refreshAppUpdateIfStale,
  resetAppUpdateForTest,
  setAutoCheck,
  setUpdateChannel,
  startAppUpdateMonitor,
} from "../src/lib/appUpdate.ts";
import { onExternalLinkFailure } from "../src/lib/openRouter.ts";
import { setDesktopBridgeForTest } from "../src/lib/desktopBridge.ts";

function installMockGlobals(fetchImpl: typeof fetch) {
  const storage = new Map<string, string>();
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origFetch = globalThis.fetch;

  (globalThis as Record<string, unknown>).window = {
    location: { reload: () => {} },
    sessionStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  globalThis.fetch = fetchImpl;

  return () => {
    (globalThis as Record<string, unknown>).window = origWindow;
    globalThis.fetch = origFetch;
  };
}

test("failed desktop release fallback reports the release URL to ExternalLinkToast", async (t) => {
  const releaseUrl = "https://github.com/meow-club/clowder-ai-air/releases/latest";
  const failures: string[] = [];
  t.after(onExternalLinkFailure(failure => failures.push(failure.url)));
  const cleanup = installMockGlobals(async input => {
    if (String(input).endsWith("/update/check")) {
      return Response.json({ managed: true, state: "available", available: true, releaseUrl });
    }
    return new Response(null, { status: 500 });
  });
  t.after(() => {
    setDesktopBridgeForTest(null);
    resetAppUpdateForTest();
    cleanup();
  });
  resetAppUpdateForTest();
  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:49999", token: "tok", platform: "darwin",
    canOpenSettings: true, supportsUpdate: true,
  });
  await checkForAppUpdate();
  await openUpdateReleasePage();
  assert.deepEqual(failures, [releaseUrl]);
});

test("appUpdate checks, dismisses, reopens, and applies via desktop bridge", async () => {
  let applyCalled = 0;
  const cleanup = installMockGlobals((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/update/check") && init?.method === "POST") {
      return new Response(
        JSON.stringify({
          managed: true,
          runtimeKind: "desktop",
          currentVersion: "v0.14.1",
          state: "available",
          available: true,
          latestVersion: "v0.15.0",
          releaseBody: "### 新功能\n- 底部弹出更新通知",
          canSelfUpdate: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/update/apply") && init?.method === "POST") {
      applyCalled += 1;
      return new Response(
        JSON.stringify({
          managed: true,
          runtimeKind: "desktop",
          currentVersion: "v0.14.1",
          state: "downloading",
          available: true,
          latestVersion: "v0.15.0",
          canSelfUpdate: true,
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch);

  try {
    resetAppUpdateForTest();
    setDesktopBridgeForTest({
      bridgeUrl: "http://127.0.0.1:49999",
      token: "tok",
      platform: "darwin",
      canOpenSettings: true,
      supportsUpdate: true,
    });

    const checked = await checkForAppUpdate();
    assert.ok(checked?.available);
    assert.equal(checked?.latestVersion, "v0.15.0");
    assert.equal(getAppUpdateState().dismissed, false);

    // Dismiss hides pill and closes modal
    openUpdateModal();
    assert.equal(getAppUpdateState().modalOpen, true);
    dismissUpdateNotice();
    assert.equal(getAppUpdateState().dismissed, true);
    assert.equal(getAppUpdateState().modalOpen, false);

    // Manual re-open and apply transitions into downloading
    openUpdateModal();
    await applyAppUpdate();
    assert.equal(applyCalled, 1);
    assert.equal(getAppUpdateState().status.state, "downloading");
    assert.equal(getAppUpdateState().dismissed, false);

    closeUpdateModal();
    assert.equal(getAppUpdateState().modalOpen, false);
  } finally {
    setDesktopBridgeForTest(null);
    resetAppUpdateForTest();
    cleanup();
  }
});

test("appUpdate falls back to server /api/v1/update endpoints in browser mode", async () => {
  let checkCalled = 0;
  let applyCalled = 0;
  const cleanup = installMockGlobals((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/v1/update/check" && init?.method === "POST") {
      checkCalled += 1;
      return new Response(
        JSON.stringify({
          managed: true,
          runtimeKind: "server",
          currentVersion: "v0.14.1",
          state: "available",
          available: true,
          latestVersion: "v0.15.1",
          canSelfUpdate: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/v1/update/apply" && init?.method === "POST") {
      applyCalled += 1;
      return new Response(
        JSON.stringify({
          managed: true,
          runtimeKind: "server",
          currentVersion: "v0.14.1",
          state: "downloading",
          available: true,
          latestVersion: "v0.15.1",
          canSelfUpdate: true,
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch);

  try {
    resetAppUpdateForTest();
    setDesktopBridgeForTest(null);

    const res = await checkForAppUpdate({ openModalOnAvailable: true });
    assert.equal(checkCalled, 1);
    assert.equal(res?.latestVersion, "v0.15.1");
    assert.equal(getAppUpdateState().modalOpen, true);

    await applyAppUpdate();
    assert.equal(applyCalled, 1);
    assert.equal(getAppUpdateState().status.state, "downloading");
  } finally {
    resetAppUpdateForTest();
    cleanup();
  }
});

test("automatic checks require an enabled preference, manual checks remain available", async () => {
  const calls: string[] = [];
  const cleanup = installMockGlobals(async (input, init) => {
    if (String(input) === "/api/v1/update/auto-check") {
      assert.equal(init?.method, "PUT");
      return Response.json(JSON.parse(String(init?.body)));
    }
    calls.push(String(input));
    return Response.json({ state: "up_to_date", available: false });
  });
  try {
    resetAppUpdateForTest();
    setDesktopBridgeForTest(null);
    await checkForAppUpdate({ silent: true });
    await setAutoCheck(false);
    await checkForAppUpdate({ silent: true });
    assert.deepEqual(calls, []);
    await checkForAppUpdate();
    await setAutoCheck(true);
    await checkForAppUpdate({ silent: true });
    await setAutoCheck(false);
    await checkForAppUpdate({ silent: true });
    assert.deepEqual(calls, ["/api/v1/update/check", "/api/v1/update/check?automatic=1"]);

    // Desktop bridge also passes ?automatic=1 for silent checks and respects autoCheck.
    setDesktopBridgeForTest({
      bridgeUrl: "http://127.0.0.1:49999",
      token: "tok",
      platform: "windows",
      canOpenSettings: false,
      supportsUpdate: true,
    });
    await checkForAppUpdate({ silent: true });
    await setAutoCheck(true);
    await checkForAppUpdate({ silent: true });
    assert.deepEqual(calls, [
      "/api/v1/update/check",
      "/api/v1/update/check?automatic=1",
      "http://127.0.0.1:49999/update/check?automatic=1",
    ]);
  } finally {
    setDesktopBridgeForTest(null);
    resetAppUpdateForTest();
    cleanup();
  }
});

test("update channel preference persists, clears stale status, and honors autoCheck", async () => {
  const calls: string[] = [];
  const cleanup = installMockGlobals(async (input, init) => {
    const url = String(input);
    if (url === "/api/v1/update/auto-check") {
      return Response.json(JSON.parse(String(init?.body)));
    }
    if (url === "/api/v1/update/channel") {
      assert.equal(init?.method, "PUT");
      return Response.json(JSON.parse(String(init?.body)));
    }
    calls.push(url);
    return Response.json({
      managed: true,
      runtimeKind: "server",
      currentVersion: "v2.0.17",
      channel: "beta",
      state: "available",
      available: true,
      latestVersion: "v2.1.0-beta.1",
      latestPrerelease: true,
      canSelfUpdate: true,
    });
  });

  try {
    resetAppUpdateForTest();
    setDesktopBridgeForTest(null);

    assert.equal(isPrereleaseVersion("v2.1.0-beta.1"), true);
    assert.equal(isPrereleaseVersion("v2.1.0-beta.1-3-gabcdef"), true);
    assert.equal(isPrereleaseVersion("v2.1.0"), false);
    assert.equal(isPrereleaseVersion("v2.1.0-16-gf8ab4bd31-dirty"), false);
    assert.equal(isPrereleaseVersion("dev"), false);

    // With autoCheck disabled, switching channel updates preference without contacting GitHub.
    await setAutoCheck(false);
    await setUpdateChannel("beta");
    assert.equal(getAppUpdateState().channel, "beta");
    assert.deepEqual(calls, []);

    // Manual check finds beta update.
    await checkForAppUpdate();
    assert.equal(getAppUpdateState().status.available, true);
    assert.equal(getAppUpdateState().status.latestVersion, "v2.1.0-beta.1");

    // Switching back to stable clears stale beta availability immediately.
    await setUpdateChannel("stable");
    assert.equal(getAppUpdateState().channel, "stable");
    assert.equal(getAppUpdateState().status.available, false);
    assert.equal(getAppUpdateState().status.state, "idle");

    // With autoCheck enabled, switching channel triggers a silent check.
    await setAutoCheck(true);
    await setUpdateChannel("beta");
    assert.equal(getAppUpdateState().channel, "beta");
    assert.deepEqual(calls, ["/api/v1/update/check", "/api/v1/update/check?automatic=1"]);
  } finally {
    resetAppUpdateForTest();
    cleanup();
  }
});

test("Windows update modal copy explains waiting idle vs immediate restart with auto-resume in zh and en", () => {
  const zhWaiting = formatUpdateWaitingIdleBanner("v2.0.30", ["话题A", "话题B"], false, "zh-CN");
  assert.ok(zhWaiting.includes("2 个话题正在运行"));
  assert.ok(zhWaiting.includes("话题A、话题B"));
  assert.ok(zhWaiting.includes("等待空闲"));
  assert.ok(zhWaiting.includes("立即重启"));
  assert.ok(zhWaiting.includes("安全保存进度"));
  assert.ok(zhWaiting.includes("自动续接"));

  const enWaiting = formatUpdateWaitingIdleBanner("v2.0.30", ["Topic A", "Topic B"], false, "en");
  assert.ok(enWaiting.includes("2 topic(s) are currently running"));
  assert.ok(enWaiting.includes("Topic A, Topic B"));
  assert.ok(enWaiting.includes("wait until idle"));
  assert.ok(enWaiting.includes("Restart now"));
  assert.ok(enWaiting.includes("resumed automatically after restart"));

  const zhRestarting = formatUpdateRestartingBanner(true, false, "zh-CN");
  assert.ok(zhRestarting.includes("安全保存") && zhRestarting.includes("自动续接"));
  const enRestarting = formatUpdateRestartingBanner(true, false, "en");
  assert.ok(enRestarting.includes("auto-resume after restart"));

  const zhHint = formatUpdateAvailableEmptyHint(false, "zh-CN");
  assert.ok(zhHint.includes("安全保存进度") && zhHint.includes("自动续接"));
  const enHint = formatUpdateAvailableEmptyHint(false, "en");
  assert.ok(enHint.includes("resumed automatically after restart"));
});

test("refreshAppUpdateIfStale refreshes stale cached releases and honors autoCheck, freshness, and busy guards", async () => {
  const calls: string[] = [];
  let latestTag = "v2.0.27";
  let checkedAt = new Date(Date.now() - 10 * 60_000).toISOString();
  const cleanup = installMockGlobals(async (input, init) => {
    const url = String(input);
    if (url === "/api/v1/update/auto-check") {
      return Response.json(JSON.parse(String(init?.body)));
    }
    if (url === "/api/v1/update/apply") {
      return Response.json(
        {
          managed: true,
          runtimeKind: "server",
          currentVersion: "v2.0.25",
          state: "downloading",
          available: true,
          latestVersion: latestTag,
          canSelfUpdate: true,
          checkedAt,
        },
        { status: 202 },
      );
    }
    calls.push(url);
    return Response.json({
      managed: true,
      runtimeKind: "server",
      currentVersion: "v2.0.25",
      state: "available",
      available: true,
      latestVersion: latestTag,
      canSelfUpdate: true,
      checkedAt,
    });
  });

  try {
    resetAppUpdateForTest();
    setDesktopBridgeForTest(null);

    // Seed an older available release (v2.0.27) with autoCheck disabled.
    await setAutoCheck(false);
    await checkForAppUpdate();
    assert.equal(getAppUpdateState().status.latestVersion, "v2.0.27");

    // Stale refresh must NOT contact GitHub while autoCheck is disabled.
    latestTag = "v2.0.28";
    const skippedDisabled = await refreshAppUpdateIfStale(0);
    assert.equal(skippedDisabled, null);
    assert.equal(getAppUpdateState().status.latestVersion, "v2.0.27");

    // Manual recheck still works when an older update is already cached and autoCheck is off.
    await checkForAppUpdate();
    assert.equal(getAppUpdateState().status.latestVersion, "v2.0.28");

    // With autoCheck enabled, a fresh check (< maxAgeMs) is not duplicated.
    await setAutoCheck(true);
    latestTag = "v2.0.29";
    const skippedFresh = await refreshAppUpdateIfStale(60_000);
    assert.equal(skippedFresh, null);
    assert.equal(getAppUpdateState().status.latestVersion, "v2.0.28");

    // Once stale (maxAgeMs = 0), refreshAppUpdateIfStale silently fetches the newer release.
    checkedAt = new Date().toISOString();
    const pending = refreshAppUpdateIfStale(0);
    assert.equal(getAppUpdateState().checking, true);
    const refreshed = await pending;
    assert.equal(getAppUpdateState().checking, false);
    assert.equal(refreshed?.latestVersion, "v2.0.29");
    assert.equal(getAppUpdateState().status.latestVersion, "v2.0.29");

    // Never refreshes while an update is actively downloading.
    await applyAppUpdate();
    assert.equal(getAppUpdateState().status.state, "downloading");
    latestTag = "v2.0.30";
    const skippedBusy = await refreshAppUpdateIfStale(0);
    assert.equal(skippedBusy, null);
    assert.equal(getAppUpdateState().status.latestVersion, "v2.0.29");

    assert.deepEqual(calls, [
      "/api/v1/update/check",
      "/api/v1/update/check",
      "/api/v1/update/check?automatic=1",
    ]);
  } finally {
    resetAppUpdateForTest();
    cleanup();
  }
});

test("cached check failures are visible only for manual checks and clear on recovery", async () => {
  let error = "network unavailable";
  const cleanup = installMockGlobals(async (input, init) => {
    if (String(input) === "/api/v1/update/auto-check") {
      return Response.json(JSON.parse(String(init?.body)));
    }
    if (error === "offline") throw new Error(error);
    return Response.json({
      managed: true, runtimeKind: "server", currentVersion: "v2.0.25",
      state: "available", available: true, latestVersion: "v2.0.27",
      canSelfUpdate: true, checkedAt: new Date().toISOString(), error,
    });
  });
  try {
    resetAppUpdateForTest();
    setDesktopBridgeForTest(null);
    await setAutoCheck(true);
    await refreshAppUpdateIfStale(0);
    assert.equal(getAppUpdateState().checkError, "");
    await checkForAppUpdate();
    assert.match(getAppUpdateState().checkError, /network unavailable/);
    assert.equal(getAppUpdateState().actionError, "");
    const previousError = getAppUpdateState().checkError;
    error = "offline";
    await checkForAppUpdate();
    assert.ok(getAppUpdateState().checkError);
    assert.notEqual(getAppUpdateState().checkError, previousError);
    assert.equal(getAppUpdateState().status.latestVersion, "v2.0.27");
    error = "";
    await checkForAppUpdate();
    assert.equal(getAppUpdateState().checkError, "");
  } finally {
    resetAppUpdateForTest();
    cleanup();
  }
});

test("a successful update_state push clears a manual failure, unlike stale or failed snapshots", async () => {
  const cached = {
    managed: true, runtimeKind: "server", currentVersion: "v2.0.25",
    state: "available", available: true, latestVersion: "v2.0.27",
    canSelfUpdate: true, checkedAt: "2026-12-19T08:00:00Z",
  };
  const cleanup = installMockGlobals(async (url) => {
    if (String(url) === "/api/v1/update/check") return Response.json({ ...cached, error: "timeout" });
    throw new Error("offline");
  });
  resetAppUpdateForTest();
  setDesktopBridgeForTest(null);
  const globals = globalThis as Record<string, unknown>;
  const { document, EventSource } = globals;
  let events: EventTarget;
  globals.EventSource = class extends EventTarget {
    constructor() { super(); events = this; }
    close() {}
  };
  globals.document = new EventTarget();
  Object.assign(window, { setInterval, clearInterval, addEventListener() {}, removeEventListener() {} });
  const push = (status: object) => events.dispatchEvent(new MessageEvent("update_state", { data: JSON.stringify(status) }));
  const stop = startAppUpdateMonitor();
  try {
    await checkForAppUpdate();
    const failure = getAppUpdateState().checkError;
    assert.ok(failure);
    push(cached);
    assert.equal(getAppUpdateState().checkError, failure);
    push({ ...cached, checkedAt: "2026-12-19T08:01:00Z", error: "offline" });
    assert.equal(getAppUpdateState().checkError, failure);
    push({ ...cached, checkedAt: "2026-12-19T08:02:00Z", latestVersion: "v2.0.28" });
    assert.equal(getAppUpdateState().status.latestVersion, "v2.0.28");
    assert.equal(getAppUpdateState().checkError, "");
  } finally {
    stop();
    Object.assign(globals, { document, EventSource });
    resetAppUpdateForTest();
    cleanup();
  }
});
