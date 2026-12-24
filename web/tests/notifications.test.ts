import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { Topic, Work } from "../src/lib/api.ts";
import {
  parseDesktopBridgeHash,
  setDesktopBridgeForTest,
} from "../src/lib/desktopBridge.ts";
import {
  DEFAULT_NOTIFICATION_PREFS,
  detectTopicAlert,
  detectWorkAlert,
  evaluateAlertDelivery,
  getDesktopPermissionState,
  loadNotificationPrefs,
  saveNotificationPrefs,
  normalizeNotificationPrefs,
  refreshDesktopPermissionState,
  requestDesktopPermission,
  shouldCoalesceTopicAlert,
} from "../src/lib/notifications.ts";

function makeTopic(overrides: Partial<Topic> = {}): Topic {
  return {
    id: "t-1",
    title: "核心接口重构",
    status: "idle",
    statusNote: "",
    needsReplyNote: "",
    pinned: false,
    archived: false,
    leadAgentId: "",
    unreadCount: 0,
    lastReadSeq: 0,
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:01:00Z",
    projects: [],
    ...overrides,
  };
}

function makeWork(overrides: Partial<Work> = {}): Work {
  return {
    id: "w-1",
    slug: "arch-diagram",
    title: "新架构流向图",
    kind: "html",
    summary: "",
    topicId: "t-1",
    projectId: "",
    authorAgentId: "claude",
    latestVersion: 2,
    latestMimeType: "text/html",
    latestEntryPath: "index.html",
    latestBytes: 1024,
    latestContentUrl: "/api/v1/works/w-1/versions/2/content",
    pinned: false,
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:02:00Z",
    ...overrides,
  };
}

test("detectTopicAlert: clowder ping fires immediately mid-turn and does NOT duplicate on settle", () => {
  const working = makeTopic({ status: "working", statusNote: "Claude、Codex 干活中" });
  const pingedWhileSiblingWorking = makeTopic({
    status: "working",
    statusNote: "Claude、Codex 干活中",
    needsReplyNote: "Claude @了你：上线窗口选 7 天还是 30 天？",
  });

  const first = detectTopicAlert(working, pingedWhileSiblingWorking);
  assert.ok(first);
  assert.equal(first.kind, "ping");
  assert.equal(first.title, "核心接口重构");
  assert.equal(first.body, "Claude @了你：上线窗口选 7 天还是 30 天？");

  // Sibling finishes later -> status settles from working to needs_reply with the SAME needsReplyNote.
  const settled = makeTopic({
    status: "needs_reply",
    statusNote: "Claude @了你：上线窗口选 7 天还是 30 天？",
    needsReplyNote: "Claude @了你：上线窗口选 7 天还是 30 天？",
  });
  const second = detectTopicAlert(pingedWhileSiblingWorking, settled, {
    lastPingNote: first.body,
  });
  assert.equal(second, null);

  // A new ping note in the same topic DOES fire again.
  const secondPing = makeTopic({
    status: "needs_reply",
    needsReplyNote: "Codex @了你：数据库迁移也要一起拍板",
  });
  const third = detectTopicAlert(settled, secondPing, { lastPingNote: first.body });
  assert.ok(third);
  assert.equal(third.kind, "ping");
  assert.match(third.body, /数据库迁移/);
});

test("detectTopicAlert: newly created external notify topic (prev undefined) triggers ping", () => {
  const incomingNotify = makeTopic({
    id: "t-ext",
    title: "磁盘告警",
    status: "needs_reply",
    needsReplyNote: "磁盘使用率 92%",
    statusNote: "外部事件提醒：磁盘使用率 92%",
  });

  const alert = detectTopicAlert(undefined, incomingNotify);
  assert.ok(alert);
  assert.equal(alert.kind, "ping");
  assert.equal(alert.title, "外部提醒 · 磁盘告警");
  assert.equal(alert.body, "磁盘使用率 92%");

  // Ordinary newly created idle topic does NOT alert.
  assert.equal(detectTopicAlert(undefined, makeTopic({ status: "idle" })), null);
});

test("detectTopicAlert: error & auth expiry transitions", () => {
  const working = makeTopic({ status: "working" });
  const errored = makeTopic({
    status: "error",
    statusNote: "Codex 执行失败：已自动重试 2 次仍失败",
  });

  const errAlert = detectTopicAlert(working, errored);
  assert.ok(errAlert);
  assert.equal(errAlert.kind, "error");
  assert.equal(errAlert.title, "出错了 · 核心接口重构");
  assert.match(errAlert.body, /自动重试 2 次/);

  // Same error broadcast again (e.g. unread update) must NOT re-trigger.
  assert.equal(detectTopicAlert(errored, { ...errored, unreadCount: 2 }), null);

  // Auth expiry gets specific prefix.
  const authErr = makeTopic({
    status: "error",
    statusNote: "Claude 登录凭证已过期，请重新登录",
  });
  const authAlert = detectTopicAlert(working, authErr);
  assert.ok(authAlert);
  assert.equal(authAlert.kind, "error");
  assert.equal(authAlert.title, "需要重新登录 · 核心接口重构");

  // NODE_TLS_REJECT_UNAUTHORIZED / oauth EOF / EPIPE must NOT trigger sign-in required prefix.
  const tlsNoiseErr = makeTopic({
    status: "error",
    statusNote:
      "Worker 执行出错（上游临时波动）：Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' ... error: EPIPE: broken pipe",
  });
  const tlsNoiseAlert = detectTopicAlert(working, tlsNoiseErr);
  assert.ok(tlsNoiseAlert);
  assert.equal(tlsNoiseAlert.kind, "error");
  assert.equal(tlsNoiseAlert.title, "出错了 · 核心接口重构");
});

test("detectTopicAlert: background round completion respects manual stop, pause, and archive", () => {
  const working = makeTopic({ status: "working", statusNote: "Claude 干活中" });
  const idleDone = makeTopic({ status: "idle", statusNote: "Claude 已回复", unreadCount: 1 });

  const doneAlert = detectTopicAlert(working, idleDone);
  assert.ok(doneAlert);
  assert.equal(doneAlert.kind, "done");
  assert.equal(doneAlert.title, "已完成 · 核心接口重构");

  // Manual stop suppresses done alert.
  assert.equal(detectTopicAlert(working, idleDone, { suppressedStop: true }), null);

  // Explicit auto-relay pause does not alert as done.
  assert.equal(
    detectTopicAlert(working, makeTopic({ status: "idle", statusNote: "已暂停自动接力" })),
    null,
  );

  // Archived topic never alerts.
  assert.equal(
    detectTopicAlert(working, makeTopic({ status: "error", archived: true, statusNote: "boom" })),
    null,
  );

  // Dismissing needs_reply back to idle never triggers done.
  const waiting = makeTopic({ status: "needs_reply", needsReplyNote: "请确认" });
  assert.equal(detectTopicAlert(waiting, makeTopic({ status: "idle" })), null);
});

test("detectWorkAlert & shouldCoalesceTopicAlert: work publish then immediate done coalesces", () => {
  const wAlert = detectWorkAlert(makeWork(), "核心接口重构");
  assert.equal(wAlert.kind, "work");
  assert.equal(wAlert.title, "新作品交稿 · 核心接口重构");
  assert.equal(wAlert.body, "新架构流向图（v2）");

  const doneAlert = detectTopicAlert(
    makeTopic({ status: "working" }),
    makeTopic({ status: "idle", statusNote: "已交稿" }),
  )!;

  // Within 8s window after work publish on same topic -> done is coalesced.
  assert.equal(shouldCoalesceTopicAlert(doneAlert, { kind: "work", at: 1000 }, 4000), true);
  // After window expires -> done fires normally.
  assert.equal(shouldCoalesceTopicAlert(doneAlert, { kind: "work", at: 1000 }, 12000), false);

  // High-priority ping/error are NEVER coalesced by a prior work publish.
  const pingAlert = detectTopicAlert(
    makeTopic({ status: "working" }),
    makeTopic({ status: "needs_reply", needsReplyNote: "请拍板" }),
  )!;
  assert.equal(shouldCoalesceTopicAlert(pingAlert, { kind: "work", at: 1000 }, 2000), false);
});

test("evaluateAlertDelivery: mute, per-event toggle, focus suppression, and permission handling", () => {
  const pingAlert = detectTopicAlert(
    makeTopic({ status: "working" }),
    makeTopic({ status: "needs_reply", needsReplyNote: "请确认" }),
  )!;

  // Muted silences everything.
  assert.deepEqual(
    evaluateAlertDelivery(
      pingAlert,
      { ...DEFAULT_NOTIFICATION_PREFS, muted: true },
      { windowFocused: false, viewedTopicId: null },
      "granted",
    ),
    { shouldDesktop: false, shouldSound: false, suppressedByFocus: false },
  );

  // Focusing the exact same topic in "unfocused" scope suppresses both desktop & sound.
  assert.deepEqual(
    evaluateAlertDelivery(
      pingAlert,
      DEFAULT_NOTIFICATION_PREFS,
      { windowFocused: true, viewedTopicId: "t-1" },
      "granted",
    ),
    { shouldDesktop: false, shouldSound: false, suppressedByFocus: true },
  );

  // Same topic open, but browser window lost focus (e.g. user switched to IDE/terminal) -> fires both!
  assert.deepEqual(
    evaluateAlertDelivery(
      pingAlert,
      DEFAULT_NOTIFICATION_PREFS,
      { windowFocused: false, viewedTopicId: "t-1" },
      "granted",
    ),
    { shouldDesktop: true, shouldSound: true, suppressedByFocus: false },
  );

  // Window focused, but viewing a DIFFERENT topic -> fires both!
  assert.deepEqual(
    evaluateAlertDelivery(
      pingAlert,
      DEFAULT_NOTIFICATION_PREFS,
      { windowFocused: true, viewedTopicId: "t-other" },
      "granted",
    ),
    { shouldDesktop: true, shouldSound: true, suppressedByFocus: false },
  );

  // In "always" mode while staring at the same topic: sound plays, but redundant OS popup is still avoided.
  assert.deepEqual(
    evaluateAlertDelivery(
      pingAlert,
      { ...DEFAULT_NOTIFICATION_PREFS, scope: "always" },
      { windowFocused: true, viewedTopicId: "t-1" },
      "granted",
    ),
    { shouldDesktop: false, shouldSound: true, suppressedByFocus: false },
  );

  // Insecure HTTP / ungranted permission still plays sound without attempting desktop Notification.
  assert.deepEqual(
    evaluateAlertDelivery(
      pingAlert,
      DEFAULT_NOTIFICATION_PREFS,
      { windowFocused: false, viewedTopicId: null },
      "insecure",
    ),
    { shouldDesktop: false, shouldSound: true, suppressedByFocus: false },
  );
});

test("normalizeNotificationPrefs: safely handles malformed or partial stored payloads", () => {
  assert.deepEqual(normalizeNotificationPrefs(null), DEFAULT_NOTIFICATION_PREFS);
  assert.deepEqual(normalizeNotificationPrefs("corrupt"), DEFAULT_NOTIFICATION_PREFS);
  const partial = normalizeNotificationPrefs({
    muted: true,
    soundVolume: "loud-invalid",
    events: { done: false },
  });
  assert.equal(partial.muted, true);
  assert.equal(partial.soundVolume, "medium");
  assert.equal(partial.events.done, false);
  assert.equal(partial.events.ping, true);
});

test("parseDesktopBridgeHash: accepts valid loopback payload and rejects invalid/remote URLs", () => {
  const encode = (obj: unknown) =>
    `#__clowder_desktop=${Buffer.from(JSON.stringify(obj), "utf8").toString("base64url")}`;

  const parsed = parseDesktopBridgeHash(
    encode({
      bridgeUrl: "http://127.0.0.1:54321/",
      token: "secret-token",
      platform: "darwin",
      canOpenSettings: true,
    }),
  );
  assert.deepEqual(parsed, {
    bridgeUrl: "http://127.0.0.1:54321",
    token: "secret-token",
    platform: "darwin",
    canOpenSettings: true,
  });

  assert.equal(parseDesktopBridgeHash(""), null);
  assert.equal(parseDesktopBridgeHash("#other=123"), null);
  assert.equal(parseDesktopBridgeHash("#__clowder_desktop=%%%not-base64"), null);
  assert.equal(
    parseDesktopBridgeHash(
      encode({ bridgeUrl: "https://evil.example", token: "abc", platform: "darwin" }),
    ),
    null,
  );
  assert.equal(
    parseDesktopBridgeHash(encode({ bridgeUrl: "http://127.0.0.1:54321", token: "" })),
    null,
  );
});

test("desktop bridge permission flow bypasses browser Notification API", async () => {
  const origFetch = globalThis.fetch;
  const calls: { url: string; method?: string; token?: string }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, method: init?.method, token: headers["X-Clowder-Desktop-Token"] });
    if (url.endsWith("/permission")) {
      return new Response(JSON.stringify({ state: "default" }), { status: 200 });
    }
    if (url.endsWith("/permission/request")) {
      return new Response(JSON.stringify({ state: "granted" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:59999",
    token: "tok-123",
    platform: "darwin",
    canOpenSettings: true,
  });

  try {
    assert.equal(await refreshDesktopPermissionState(), "default");
    assert.equal(getDesktopPermissionState(), "default");

    assert.equal(await requestDesktopPermission(), "granted");
    assert.equal(getDesktopPermissionState(), "granted");

    assert.equal(calls.length, 2);
    assert.equal(calls[0].token, "tok-123");
    assert.equal(calls[1].method, "POST");
  } finally {
    setDesktopBridgeForTest(null);
    globalThis.fetch = origFetch;
  }
});

test("desktop badge defaults on for old preferences and persists opt-out", (t) => {
  let raw = JSON.stringify({ muted: true });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: () => raw,
    setItem: (_key: string, value: string) => { raw = value; },
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const old = loadNotificationPrefs();
  assert.equal(old.desktopBadgeEnabled, true);
  saveNotificationPrefs({ ...old, desktopBadgeEnabled: false });
  assert.equal(loadNotificationPrefs().desktopBadgeEnabled, false);
  assert.equal(loadNotificationPrefs().muted, true);
});

test("NotificationsSection desktop badge copy reflects alert semantics across platforms and locales", async () => {
  const vite = await createServer({
    root: path.resolve(import.meta.dirname, ".."),
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  try {
    const { NotificationsSection } = await vite.ssrLoadModule(
      "/src/components/general/NotificationsSection.tsx",
    );
    const desktopBridge = await vite.ssrLoadModule("/src/lib/desktopBridge.ts");
    const { I18nContext, createI18nContextValue } = await vite.ssrLoadModule("/src/lib/i18n.ts");

    const renderSection = (locale: "zh-CN" | "en") =>
      renderToStaticMarkup(
        createElement(
          I18nContext.Provider,
          { value: createI18nContextValue(locale, locale) },
          createElement(NotificationsSection, {
            notificationPrefs: DEFAULT_NOTIFICATION_PREFS,
            onChangeNotificationPrefs: () => {},
          }),
        ),
      );

    const expectedZhHint =
      "按未读消息或待办话题合并计数（每话题只计一次），同步控制托盘/菜单栏角标，不影响应用内提醒";
    const expectedEnHint =
      "Counts topics with unread messages or pending items once; also controls tray/menu bar badge without affecting in-app alerts.";

    // Windows desktop app: zh-CN & en
    desktopBridge.setDesktopBridgeForTest({
      bridgeUrl: "http://127.0.0.1:59999",
      token: "tok-win",
      platform: "windows",
      canOpenSettings: false,
    });
    const winZh = renderSection("zh-CN");
    assert.ok(winZh.includes("任务栏提醒角标"));
    assert.ok(winZh.includes(`title="${expectedZhHint}"`));
    assert.ok(winZh.includes(`<span class="general-row-hint">${expectedZhHint}</span>`));
    assert.ok(!winZh.includes("任务栏未读角标"));

    const winEn = renderSection("en");
    assert.ok(winEn.includes("Taskbar alert badge"));
    assert.ok(winEn.includes(`title="${expectedEnHint}"`));
    assert.ok(winEn.includes(`<span class="general-row-hint">${expectedEnHint}</span>`));
    assert.ok(!winEn.includes("Taskbar unread badge"));

    // macOS desktop app: zh-CN & en
    desktopBridge.setDesktopBridgeForTest({
      bridgeUrl: "http://127.0.0.1:59999",
      token: "tok-mac",
      platform: "darwin",
      canOpenSettings: true,
    });
    const macZh = renderSection("zh-CN");
    assert.ok(macZh.includes("应用图标提醒数"));
    assert.ok(macZh.includes(`<span class="general-row-hint">${expectedZhHint}</span>`));
    assert.ok(!macZh.includes("应用图标未读数"));

    const macEn = renderSection("en");
    assert.ok(macEn.includes("App icon alert count"));
    assert.ok(macEn.includes(`<span class="general-row-hint">${expectedEnHint}</span>`));
    assert.ok(!macEn.includes("App icon unread count"));

    // Browser mode: badge row is hidden
    desktopBridge.setDesktopBridgeForTest(null);
    const browserZh = renderSection("zh-CN");
    assert.ok(!browserZh.includes("任务栏提醒角标"));
    assert.ok(!browserZh.includes("应用图标提醒数"));
  } finally {
    const desktopBridge = await vite.ssrLoadModule("/src/lib/desktopBridge.ts").catch(() => null);
    desktopBridge?.setDesktopBridgeForTest(null);
    await vite.close();
  }
});
