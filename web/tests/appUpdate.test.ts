import assert from "node:assert/strict";
import test from "node:test";
import type { UpdateStatus } from "../src/lib/api.ts";
import { resetGlobalEventsForTest } from "../src/lib/api/sse.ts";
import {
  applyAppUpdate,
  checkForAppUpdate,
  closeUpdateModal,
  dismissUpdateNotice,
  getAppUpdateState,
  getBetaExpiryInfo,
  isPrereleaseVersion,
  openUpdateModal,
  openUpdateReleasePage,
  refreshAppUpdateIfStale,
  resetAppUpdateForTest,
  setAutoCheck,
  setUpdateChannel,
  startAppUpdateMonitor,
} from "../src/lib/appUpdate.ts";
import { setDesktopBridgeForTest } from "../src/lib/desktopBridge.ts";
import { onExternalLinkFailure } from "../src/lib/openRouter.ts";
import { FakeEventSource, installGlobals, makeMemoryStorage } from "./_helpers.ts";

const BASE_STATUS: UpdateStatus = {
  managed: true,
  runtimeKind: "server",
  currentVersion: "v2.0.39",
  state: "downloading",
  available: true,
  latestVersion: "v2.0.40",
  canSelfUpdate: true,
};

function installUpdateEnv(
  fetchImpl: typeof fetch,
  opts?: { setTimeout?: (...args: unknown[]) => unknown; withEvents?: boolean },
) {
  const sessionStorage = makeMemoryStorage();
  const patch: Record<string, unknown> = {
    fetch: fetchImpl,
    window: {
      location: { reload: () => {} },
      sessionStorage,
      setTimeout: opts?.setTimeout ?? globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: () => 1,
      clearInterval: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  };
  if (opts?.withEvents) {
    FakeEventSource.reset();
    patch.EventSource = FakeEventSource;
    patch.document = {
      visibilityState: "visible",
      documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }
  const restore = installGlobals(patch);
  return () => {
    resetGlobalEventsForTest();
    setDesktopBridgeForTest(null);
    resetAppUpdateForTest();
    restore();
  };
}

test("failed desktop release fallback reports the release URL to ExternalLinkToast", async (t) => {
  const releaseUrl = "https://github.com/meow-club/clowder-ai-air/releases/latest";
  const failures: string[] = [];
  t.after(onExternalLinkFailure((failure) => failures.push(failure.url)));
  t.after(
    installUpdateEnv(async (input) => {
      if (String(input).endsWith("/update/check")) {
        return Response.json({ managed: true, state: "available", available: true, releaseUrl });
      }
      return new Response(null, { status: 500 });
    }),
  );
  resetAppUpdateForTest();
  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:49999",
    token: "tok",
    platform: "darwin",
    canOpenSettings: true,
    supportsUpdate: true,
  });
  await checkForAppUpdate();
  await openUpdateReleasePage();
  assert.deepEqual(failures, [releaseUrl]);
});

test("appUpdate checks, dismisses, reopens, and applies via desktop bridge", async (t) => {
  let applyCalled = 0;
  const baseDesktop = {
    managed: true,
    runtimeKind: "desktop",
    currentVersion: "v0.14.1",
    available: true,
    latestVersion: "v0.15.0",
    canSelfUpdate: true,
  };
  t.after(
    installUpdateEnv(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/update/check") && init?.method === "POST") {
        return Response.json({ ...baseDesktop, state: "available" });
      }
      if (url.endsWith("/update/apply") && init?.method === "POST") {
        applyCalled += 1;
        return Response.json({ ...baseDesktop, state: "downloading" }, { status: 202 });
      }
      return new Response("not found", { status: 404 });
    }),
  );

  resetAppUpdateForTest();
  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:49999",
    token: "tok",
    platform: "darwin",
    canOpenSettings: true,
    supportsUpdate: true,
  });

  const checked = await checkForAppUpdate();
  assert.equal(checked?.latestVersion, "v0.15.0");
  assert.equal(getAppUpdateState().dismissed, false);

  openUpdateModal();
  assert.equal(getAppUpdateState().modalOpen, true);
  dismissUpdateNotice();
  assert.equal(getAppUpdateState().dismissed, true);
  assert.equal(getAppUpdateState().modalOpen, false);

  openUpdateModal();
  await applyAppUpdate();
  assert.equal(applyCalled, 1);
  assert.equal(getAppUpdateState().status.state, "downloading");
  assert.equal(getAppUpdateState().dismissed, false);

  closeUpdateModal();
  assert.equal(getAppUpdateState().modalOpen, false);
});

test("waiting_idle with available=false triggers /update/restart via applyAppUpdate", async (t) => {
  let restartCalled = 0;
  const waitingStatus = {
    managed: true,
    runtimeKind: "desktop",
    currentVersion: "v2.0.40",
    state: "waiting_idle",
    available: false,
    latestVersion: "v2.0.40-6-g4e3f980",
    canSelfUpdate: false,
    supportsHotHandover: false,
  };
  t.after(
    installUpdateEnv(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/update/check") && init?.method === "POST") {
        return Response.json(waitingStatus);
      }
      if (url.endsWith("/update/restart") && init?.method === "POST") {
        restartCalled += 1;
        return Response.json({ ...waitingStatus, state: "restarting" });
      }
      return new Response("not found", { status: 404 });
    }),
  );
  resetAppUpdateForTest();
  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:49999",
    token: "tok",
    platform: "windows",
    canOpenSettings: false,
    supportsUpdate: true,
  });
  await checkForAppUpdate();
  await applyAppUpdate();
  assert.equal(restartCalled, 1);
  assert.equal(getAppUpdateState().status.state, "restarting");
});

test("appUpdate falls back to server /api/v1/update endpoints in browser mode", async (t) => {
  let checkCalled = 0;
  let applyCalled = 0;
  t.after(
    installUpdateEnv(async (input, init) => {
      const url = String(input);
      if (url === "/api/v1/update/check" && init?.method === "POST") {
        checkCalled += 1;
        return Response.json({ ...BASE_STATUS, state: "available", latestVersion: "v0.15.1" });
      }
      if (url === "/api/v1/update/apply" && init?.method === "POST") {
        applyCalled += 1;
        return Response.json({ ...BASE_STATUS, state: "downloading", latestVersion: "v0.15.1" }, { status: 202 });
      }
      return new Response("not found", { status: 404 });
    }),
  );

  resetAppUpdateForTest();
  setDesktopBridgeForTest(null);

  const res = await checkForAppUpdate({ openModalOnAvailable: true });
  assert.equal(checkCalled, 1);
  assert.equal(res?.latestVersion, "v0.15.1");
  assert.equal(getAppUpdateState().modalOpen, true);

  await applyAppUpdate();
  assert.equal(applyCalled, 1);
  assert.equal(getAppUpdateState().status.state, "downloading");
});

test("automatic checks require an enabled preference while manual checks remain available", async (t) => {
  const calls: string[] = [];
  t.after(
    installUpdateEnv(async (input, init) => {
      if (String(input) === "/api/v1/update/auto-check") {
        assert.equal(init?.method, "PUT");
        return Response.json(JSON.parse(String(init?.body)));
      }
      calls.push(String(input));
      return Response.json({ state: "up_to_date", available: false });
    }),
  );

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
});

test("update channel preference persists, clears stale status, and checks prerelease/beta expiry", async (t) => {
  const calls: string[] = [];
  t.after(
    installUpdateEnv(async (input, init) => {
      const url = String(input);
      if (url === "/api/v1/update/auto-check" || url === "/api/v1/update/channel") {
        assert.equal(init?.method, "PUT");
        return Response.json(JSON.parse(String(init?.body)));
      }
      calls.push(url);
      return Response.json({
        ...BASE_STATUS,
        channel: "beta",
        state: "available",
        latestVersion: "v2.1.0-beta.1",
        latestPrerelease: true,
      });
    }),
  );

  resetAppUpdateForTest();
  setDesktopBridgeForTest(null);

  assert.equal(isPrereleaseVersion("v2.1.0-beta.1"), true);
  assert.equal(isPrereleaseVersion("v2.1.0-beta.1-3-gabcdef"), true);
  assert.equal(isPrereleaseVersion("v2.1.0"), false);
  assert.equal(isPrereleaseVersion("v2.1.0-16-gf8ab4bd31-dirty"), false);
  assert.equal(isPrereleaseVersion("dev"), false);

  const now = Date.parse("2026-12-22T12:00:00Z");
  assert.equal(getBetaExpiryInfo("v2.0.50", "2026-12-02T00:00:00Z", now), null);
  assert.equal(getBetaExpiryInfo("v2.0.51-beta.1", "unknown", now), null);
  assert.deepEqual(getBetaExpiryInfo("v2.0.51-beta.1", "2026-12-08T12:00:01Z", now), { expired: false, ageDays: 13 });
  assert.deepEqual(getBetaExpiryInfo("v2.0.51-beta.1", "2026-12-08T12:00:00Z", now), { expired: true, ageDays: 14 });

  await setAutoCheck(false);
  await setUpdateChannel("beta");
  assert.equal(getAppUpdateState().channel, "beta");
  assert.deepEqual(calls, []);

  await checkForAppUpdate();
  assert.equal(getAppUpdateState().status.latestVersion, "v2.1.0-beta.1");

  await setUpdateChannel("stable");
  assert.equal(getAppUpdateState().status.available, false);
  assert.equal(getAppUpdateState().status.state, "idle");

  await setAutoCheck(true);
  await setUpdateChannel("beta");
  assert.deepEqual(calls, ["/api/v1/update/check", "/api/v1/update/check?automatic=1"]);
});

test("refreshAppUpdateIfStale honors autoCheck, freshness, busy, and error/auth_required guards", async (t) => {
  const calls: string[] = [];
  let latestTag = "v2.0.27";
  let checkedAt = new Date(Date.now() - 10 * 60_000).toISOString();
  t.after(
    installUpdateEnv(
      async (input, init) => {
        const url = String(input);
        if (url === "/api/v1/update/auto-check") {
          return Response.json(init?.body ? JSON.parse(String(init.body)) : { enabled: false });
        }
        if (url === "/api/v1/update/apply") {
          return Response.json({ ...BASE_STATUS, state: "downloading", latestVersion: latestTag, checkedAt }, { status: 202 });
        }
        if (url.includes("/update/check")) {
          calls.push(url);
          return Response.json({ ...BASE_STATUS, state: "available", latestVersion: latestTag, checkedAt });
        }
        return Response.json({ channel: "stable", version: "v2.0.39" });
      },
      { withEvents: true },
    ),
  );

  resetAppUpdateForTest();
  setDesktopBridgeForTest(null);

  await setAutoCheck(false);
  await checkForAppUpdate();
  assert.equal(getAppUpdateState().status.latestVersion, "v2.0.27");

  latestTag = "v2.0.28";
  assert.equal(await refreshAppUpdateIfStale(0), null);
  await checkForAppUpdate();
  assert.equal(getAppUpdateState().status.latestVersion, "v2.0.28");

  await setAutoCheck(true);
  latestTag = "v2.0.29";
  assert.equal(await refreshAppUpdateIfStale(60_000), null);

  checkedAt = new Date().toISOString();
  const pending = refreshAppUpdateIfStale(0);
  assert.equal(getAppUpdateState().checking, true);
  const refreshed = await pending;
  assert.equal(getAppUpdateState().checking, false);
  assert.equal(refreshed?.latestVersion, "v2.0.29");

  await applyAppUpdate();
  latestTag = "v2.0.30";
  assert.equal(await refreshAppUpdateIfStale(0), null);
  assert.equal(getAppUpdateState().status.latestVersion, "v2.0.29");

  // Error and download-phase auth_required states are never clobbered by stale refresh.
  const stop = startAppUpdateMonitor();
  try {
    await new Promise((r) => setTimeout(r, 0));
    const es = FakeEventSource.instances[0];
    es.emit("update_state", { ...BASE_STATUS, state: "error", error: "下载中断" });
    assert.equal(await refreshAppUpdateIfStale(0), null);
    assert.equal(getAppUpdateState().status.state, "error");

    es.emit("update_state", { ...BASE_STATUS, state: "auth_required", authRequired: true, authHint: "请重新登录" });
    assert.equal(await refreshAppUpdateIfStale(0), null);
    assert.equal(getAppUpdateState().status.state, "auth_required");
    assert.equal(getAppUpdateState().dismissed, false);

    assert.deepEqual(calls, [
      "/api/v1/update/check",
      "/api/v1/update/check",
      "/api/v1/update/check?automatic=1",
    ]);
  } finally {
    stop();
  }
});

test("manual failure visibility, openUpdateModal actionError preservation, and SSE update_state recovery", async (t) => {
  let checkError = "network unavailable";
  let applyFails = false;
  const cached = { ...BASE_STATUS, state: "available" as const, latestVersion: "v2.0.27", checkedAt: "2026-12-19T08:00:00Z" };
  t.after(
    installUpdateEnv(
      async (input, init) => {
        const url = String(input);
        if (url === "/api/v1/update/auto-check") {
          return Response.json(init?.body ? JSON.parse(String(init.body)) : { enabled: true });
        }
        if (url.endsWith("/update/apply") && applyFails) {
          return Response.json({ error: "磁盘空间不足" }, { status: 500 });
        }
        if (url.endsWith("/update/check")) {
          if (checkError === "offline") throw new Error(checkError);
          return Response.json({ ...cached, error: checkError || undefined });
        }
        return Response.json({ channel: "stable", version: "v2.0.39" });
      },
      { withEvents: true },
    ),
  );

  resetAppUpdateForTest();
  setDesktopBridgeForTest(null);
  const stop = startAppUpdateMonitor();
  try {
    await setAutoCheck(true);
    await refreshAppUpdateIfStale(0);
    assert.equal(getAppUpdateState().checkError, "");

    await checkForAppUpdate();
    const firstErr = getAppUpdateState().checkError;
    assert.match(firstErr, /network unavailable/);

    // Stale or failed SSE pushes do not clear a manual failure; a newer clean snapshot does.
    const es = FakeEventSource.instances[0];
    es.emit("update_state", cached);
    assert.equal(getAppUpdateState().checkError, firstErr);
    es.emit("update_state", { ...cached, checkedAt: "2026-12-19T08:01:00Z", error: "offline" });
    assert.equal(getAppUpdateState().checkError, firstErr);
    es.emit("update_state", { ...cached, checkedAt: "2026-12-19T08:02:00Z", latestVersion: "v2.0.28" });
    assert.equal(getAppUpdateState().status.latestVersion, "v2.0.28");
    assert.equal(getAppUpdateState().checkError, "");

    // openUpdateModal clears actionError by default and preserves it when requested.
    applyFails = true;
    await applyAppUpdate();
    assert.equal(getAppUpdateState().actionError, "磁盘空间不足");
    openUpdateModal();
    assert.deepEqual([getAppUpdateState().modalOpen, getAppUpdateState().actionError], [true, ""]);
    await applyAppUpdate();
    openUpdateModal(true);
    assert.deepEqual([getAppUpdateState().modalOpen, getAppUpdateState().actionError], [true, "磁盘空间不足"]);
  } finally {
    stop();
  }
});

test("browser update progress keeps releases stable, arms reload only on restarting, and blocks late health resurrection", async (t) => {
  const scheduled: Array<() => void> = [];
  const pendingHealth: Array<(r: Response) => void> = [];
  const mockReleases = [{ tag: "v2.0.40", body: "release notes" }];

  t.after(() => {
    while (pendingHealth.length > 0) {
      pendingHealth.pop()?.(Response.json({ version: "v2.0.39" }));
    }
  });
  t.after(
    installUpdateEnv(
      (input) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return new Promise<Response>((resolve) => {
            pendingHealth.push(resolve);
          });
        }
        if (url.endsWith("/update/apply")) {
          return Promise.resolve(Response.json({ ...BASE_STATUS, state: "downloading", releases: mockReleases }, { status: 202 }));
        }
        if (url.endsWith("/update/check")) {
          return Promise.resolve(Response.json({ ...BASE_STATUS, state: "available", releases: mockReleases }));
        }
        return Promise.resolve(Response.json({ enabled: false, channel: "stable", version: "v2.0.39" }));
      },
      {
        withEvents: true,
        setTimeout: (fn: unknown) => {
          scheduled.push(fn as () => void);
          return scheduled.length;
        },
      },
    ),
  );

  resetAppUpdateForTest();
  setDesktopBridgeForTest(null);
  const stop = startAppUpdateMonitor();
  try {
    await checkForAppUpdate();
    scheduled.length = 0;
    await applyAppUpdate();
    assert.equal(scheduled.length, 0, "downloading must not schedule reload poll timer");

    const initialReleases = getAppUpdateState().status.releases;
    const es = FakeEventSource.instances[0];
    es.emit("update_progress", {
      progress: { phase: "downloading", target: "cli", downloadedBytes: 1024, totalBytes: 4096, bytesPerSecond: 512, elapsedMs: 1000 },
    });
    assert.equal(getAppUpdateState().status.releases, initialReleases);
    assert.equal(getAppUpdateState().status.progress?.downloadedBytes, 1024);

    es.emit("update_state", { ...BASE_STATUS, state: "restarting", releases: initialReleases });
    assert.equal(scheduled.length, 1);

    // Late downloading progress must not overwrite restarting state.
    es.emit("update_progress", {
      progress: { phase: "downloading", target: "cli", downloadedBytes: 2048, totalBytes: 4096, bytesPerSecond: 512, elapsedMs: 1500 },
    });
    assert.equal(getAppUpdateState().status.state, "restarting");

    // Transitioning to waiting_idle cancels reload watch so an in-flight /health response cannot resurrect it.
    scheduled[0]();
    const resolveTickHealth = pendingHealth.pop();
    assert.ok(resolveTickHealth, "expected in-flight health request");
    es.emit("update_state", { ...BASE_STATUS, state: "waiting_idle" });
    resolveTickHealth(Response.json({ version: "v2.0.39" }));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(scheduled.length, 1, "canceled reload watch must not reschedule after late health response");
  } finally {
    stop();
  }
});
