import assert from "node:assert/strict";
import test from "node:test";
import type { UpdateStatus } from "../src/lib/api.ts";
import {
  applyAppUpdate, checkForAppUpdate, dismissUpdateNotice, getAppUpdateState, getBetaExpiryInfo, openUpdateModal,
  resetAppUpdateForTest, type AppUpdateViewState,
} from "../src/lib/appUpdate.ts";
import { setDesktopBridgeForTest } from "../src/lib/desktopBridge.ts";
import { projectTitlebarUpdate, shouldShowAppCornerPill } from "../src/lib/titlebarUpdate.ts";

const BASE: UpdateStatus = { managed: true, runtimeKind: "desktop", currentVersion: "v1.2.3", state: "idle", available: false, latestVersion: "", canSelfUpdate: true };
const AVAILABLE: Partial<UpdateStatus> = { state: "available", available: true, latestVersion: "v2.0.0", canSelfUpdate: true };
const state = (status: Partial<UpdateStatus> = {}, patch: Partial<AppUpdateViewState> = {}): AppUpdateViewState => ({
  autoCheck: true, channel: "stable", status: { ...BASE, ...status }, dismissed: false, modalOpen: false,
  reloadNeeded: false, reloadVersion: "", checking: false, actionError: "", ...patch,
});
const view = (s: Partial<UpdateStatus> = {}, p: Partial<AppUpdateViewState> = {}) => projectTitlebarUpdate(state(s, p));
function expectTone(s: Partial<UpdateStatus>, p: Partial<AppUpdateViewState>, tone: string, apply: boolean, includes: string[] = []) {
  const v = view(s, p);
  assert.ok(v, `expected visible ${tone}`);
  assert.deepEqual([v.tone, v.apply], [tone, apply]);
  assert.ok(v.label.trim() && v.short.trim() && v.hint.trim());
  const visible = `${v.label}\n${v.hint}`;
  for (const part of includes) assert.ok(visible.includes(part), `missing ${part}`);
  return v;
}
test("idle and autoCheck-disabled states take no titlebar space", () => {
  assert.equal(view(), null);
  assert.equal(view({ state: "up_to_date", latestVersion: "v2.0.0" }), null);
  assert.equal(view(AVAILABLE, { autoCheck: false }), null);
});
test("available update projects one-click apply, modal fallback, missing and long versions", () => {
  expectTone(AVAILABLE, { autoCheck: null }, "update", true, ["v1.2.3", "v2.0.0"]);
  expectTone({ ...AVAILABLE, canSelfUpdate: false }, {}, "update", false, ["v1.2.3", "v2.0.0"]);
  expectTone({ ...AVAILABLE, currentVersion: "", latestVersion: "" }, {}, "update", true);
  const longTag = "v9.9.9-windows-x64-desktop-preview-20261231-build-abcdef0123456789";
  const long = view({ ...AVAILABLE, currentVersion: "2.0.0", latestVersion: longTag });
  assert.ok(long?.label.includes(longTag) && long.hint.includes(longTag) && long.hint.includes("v2.0.0"));
});
test("busy states spin, stay visible and only open the modal", () => {
  const labels = new Set<string>();
  for (const st of ["downloading", "installing", "restarting"] as const) {
    labels.add(expectTone({ ...AVAILABLE, state: st }, { autoCheck: false, dismissed: true }, "busy", false, ["v2.0.0"]).label);
  }
  assert.equal(labels.size, 3);
});
test("ready, reload and failure stay visible and keep priority", () => {
  expectTone({ ...AVAILABLE, state: "waiting_idle" }, { autoCheck: false, dismissed: true }, "ready", false, ["v2.0.0"]);
  expectTone(
    { state: "waiting_idle", available: false, canSelfUpdate: false, latestVersion: "v2.0.40-6-g4e3f980" },
    { autoCheck: false, dismissed: true },
    "ready",
    false,
    ["v2.0.40-6-g4e3f980"],
  );
  expectTone({ latestVersion: "v2.1.0" }, { reloadNeeded: true, reloadVersion: "v2.1.0", autoCheck: false }, "reload", true, ["v2.1.0"]);
  expectTone({}, { reloadNeeded: true, reloadVersion: "", autoCheck: false }, "reload", true);
  expectTone({ ...AVAILABLE, state: "error", error: "校验失败\n请重试" }, { autoCheck: false }, "error", false, ["校验失败 请重试"]);
  expectTone(AVAILABLE, { autoCheck: false, actionError: "  下载中断  " }, "error", false, ["下载中断"]);
  assert.equal(view({ state: "error", available: false, error: "网络不可用" }, { actionError: "网络不可用" }), null);
  assert.equal(view({ ...AVAILABLE, state: "downloading" }, { reloadNeeded: true, reloadVersion: "v3.0.0" })?.tone, "reload");
  assert.equal(view({ ...AVAILABLE, state: "downloading", error: "旧错误" }, { actionError: "旧错误" })?.tone, "busy");
});
test("openUpdateModal preserves actionError only when requested", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST" && url.endsWith("/update/apply")) return Response.json({ error: "磁盘空间不足" }, { status: 500 });
    return Response.json({ ...BASE, ...AVAILABLE });
  }) as typeof fetch;
  try {
    resetAppUpdateForTest();
    setDesktopBridgeForTest({ bridgeUrl: "http://127.0.0.1:49999", token: "tok", platform: "windows", canOpenSettings: false, supportsUpdate: true });
    await checkForAppUpdate(); await applyAppUpdate();
    assert.equal(getAppUpdateState().actionError, "磁盘空间不足");
    assert.equal(projectTitlebarUpdate(getAppUpdateState())?.tone, "error");
    openUpdateModal();
    assert.deepEqual([getAppUpdateState().modalOpen, getAppUpdateState().actionError], [true, ""]);
    await applyAppUpdate(); openUpdateModal(true);
    assert.deepEqual([getAppUpdateState().modalOpen, getAppUpdateState().actionError], [true, "磁盘空间不足"]);
  } finally {
    setDesktopBridgeForTest(null);
    resetAppUpdateForTest();
    globalThis.fetch = originalFetch;
  }
});
test("dismissing the notice closes only the modal and keeps the titlebar update", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ ...BASE, ...AVAILABLE })) as typeof fetch;
  try {
    resetAppUpdateForTest();
    setDesktopBridgeForTest({ bridgeUrl: "http://127.0.0.1:49999", token: "tok", platform: "windows", canOpenSettings: false, supportsUpdate: true });
    await checkForAppUpdate();
    openUpdateModal();
    dismissUpdateNotice();
    const st = getAppUpdateState();
    assert.deepEqual([st.modalOpen, st.dismissed], [false, true]);
    const v = projectTitlebarUpdate(st);
    assert.equal(v?.tone, "update");
    assert.ok(`${v?.label} ${v?.hint}`.includes("v2.0.0"));
  } finally {
    setDesktopBridgeForTest(null);
    resetAppUpdateForTest();
    globalThis.fetch = originalFetch;
  }
});
test("app corner pill visibility follows state in browser and stays hidden on desktop", () => {
  const browser = (s: Partial<UpdateStatus>, p: Partial<AppUpdateViewState> = {}) => shouldShowAppCornerPill(state(s, p), false);
  const desktop = (s: Partial<UpdateStatus>, p: Partial<AppUpdateViewState> = {}) => shouldShowAppCornerPill(state(s, p), true);
  assert.equal(browser(AVAILABLE), true);
  assert.equal(browser(AVAILABLE, { autoCheck: null }), false);
  assert.equal(browser(AVAILABLE, { autoCheck: false }), false);
  assert.equal(browser(AVAILABLE, { dismissed: true }), false);
  const visibleInputs: [Partial<UpdateStatus>, Partial<AppUpdateViewState>][] = [
    [AVAILABLE, {}],
    ...(["downloading", "installing", "restarting"] as const).map((st): [Partial<UpdateStatus>, Partial<AppUpdateViewState>] => [
      { ...AVAILABLE, state: st }, { autoCheck: false, dismissed: true },
    ]),
    [{ ...AVAILABLE, state: "waiting_idle" }, { autoCheck: false, dismissed: true }],
    [{ state: "waiting_idle", available: false, canSelfUpdate: false, latestVersion: "v2.0.40-6-g4e3f980" }, { autoCheck: false, dismissed: true }],
    [{}, { reloadNeeded: true, reloadVersion: "v2.1.0", autoCheck: false }],
  ];
  for (const [s, p] of visibleInputs) {
    assert.equal(browser(s, p), true);
    assert.equal(desktop(s, p), false);
  }
});

test("beta builds past 14-day shelf-life emit a soft warning without blocking stable or active updates", () => {
  const now = Date.parse("2026-12-22T12:00:00Z");
  const day13 = "2026-12-08T12:00:01Z";
  const day14 = "2026-12-08T12:00:00Z";
  const day20 = "2026-12-02T00:00:00Z";

  // Stable & dev builds never expire.
  assert.equal(getBetaExpiryInfo("v2.0.50", day20, now), null);
  assert.equal(getBetaExpiryInfo("dev", day20, now), null);
  assert.equal(getBetaExpiryInfo("v2.0.51-beta.1", "unknown", now), null);
  assert.equal(getBetaExpiryInfo("v2.0.51-beta.1", "2026-12-25T00:00:00Z", now), null);

  // Boundary: 13 days is still fresh; 14 days triggers expiry.
  assert.deepEqual(getBetaExpiryInfo("v2.0.51-beta.1", day13, now), { expired: false, ageDays: 13 });
  assert.deepEqual(getBetaExpiryInfo("v2.0.51-beta.1", day14, now), { expired: true, ageDays: 14 });

  // Expired beta shows soft warn in titlebar even when autoCheck is off, and shows dismissible corner pill in browser.
  const expiredStatus: Partial<UpdateStatus> = { currentVersion: "v2.0.51-beta.1", buildDate: day20, state: "up_to_date" };
  const expiredView = projectTitlebarUpdate(state(expiredStatus, { autoCheck: false }), now);
  assert.ok(expiredView);
  assert.equal(expiredView.tone, "warn");
  assert.equal(expiredView.apply, false);
  assert.ok(expiredView.hint.includes("20"));
  assert.equal(shouldShowAppCornerPill(state(expiredStatus, { autoCheck: false }), false, now), true);
  assert.equal(shouldShowAppCornerPill(state(expiredStatus, { autoCheck: false, dismissed: true }), false, now), false);
  assert.equal(shouldShowAppCornerPill(state(expiredStatus, { autoCheck: false }), true, now), false);

  // Fresh beta (< 14d) stays silent.
  assert.equal(projectTitlebarUpdate(state({ currentVersion: "v2.0.51-beta.1", buildDate: day13 }), now), null);
  assert.equal(shouldShowAppCornerPill(state({ currentVersion: "v2.0.51-beta.1", buildDate: day13 }), false, now), false);

  // When a real update is already available, normal update tone takes precedence over expiry warning.
  const withAvail = projectTitlebarUpdate(state({ ...expiredStatus, ...AVAILABLE }), now);
  assert.equal(withAvail?.tone, "update");
});

test("download-phase auth_required surfaces warn pill and login hint while check-phase stays quiet", () => {
  // Check-phase auth_required (available=false) stays quiet in titlebar & corner pill.
  assert.equal(view({ state: "auth_required", available: false, authRequired: true, authHint: "请先登录" }), null);
  assert.equal(
    shouldShowAppCornerPill(state({ state: "auth_required", available: false, authRequired: true }), false),
    false,
  );

  // Download-phase auth_required (available=true) surfaces a warn pill that opens modal to re-login.
  const authStatus: Partial<UpdateStatus> = {
    ...AVAILABLE,
    state: "auth_required",
    authRequired: true,
    authHint: "登录状态已过期，请重新登录后继续更新",
  };
  expectTone(authStatus, { autoCheck: false }, "warn", false, ["登录状态已过期"]);
  assert.equal(shouldShowAppCornerPill(state(authStatus, { autoCheck: false }), false), true);
  assert.equal(shouldShowAppCornerPill(state(authStatus, { autoCheck: false, dismissed: true }), false), false);
  assert.equal(shouldShowAppCornerPill(state(authStatus, { autoCheck: false }), true), false);
});
