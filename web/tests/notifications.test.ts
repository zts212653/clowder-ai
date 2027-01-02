import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import type { Topic, Work } from "../src/lib/api.ts";
import {
  parseDesktopBridgeHash,
  setDesktopBridgeForTest,
  stripDesktopReloadParam,
} from "../src/lib/desktopBridge.ts";
import {
  DEFAULT_NOTIFICATION_PREFS,
  detectTopicAlert,
  detectWorkAlert,
  evaluateAlertDelivery,
  getBrandIconSrc,
  getDesktopPermissionState,
  getThemeDarkSnapshot,
  installAudioUnlocker,
  normalizeNotificationPrefs,
  playAlertSound,
  refreshDesktopPermissionState,
  requestDesktopPermission,
  resetBrowserAttentionBadgeForTest,
  setBrowserFaviconTheme,
  shouldCoalesceTopicAlert,
  subscribeThemeDark,
  updateBrowserAttentionBadge,
} from "../src/lib/notifications.ts";
import { isSilentScheduleTopic } from "../src/lib/scheduleTopics.ts";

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
  const verify = detectTopicAlert(working, makeTopic({ status: "error", statusNote: "账号需验证或不具备使用资格" }));
  assert.equal(verify?.title, "需要验证账号 · 核心接口重构");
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

  // Silent schedule suppresses done alert, while ping and error still fire.
  assert.equal(detectTopicAlert(working, idleDone, { suppressedDone: true }), null);
  assert.equal(
    detectTopicAlert(working, makeTopic({ status: "error", statusNote: "boom" }), { suppressedDone: true })?.kind,
    "error",
  );
  assert.equal(
    detectTopicAlert(working, makeTopic({ status: "needs_reply", needsReplyNote: "请确认" }), { suppressedDone: true })?.kind,
    "ping",
  );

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

  // Cross-topic DM settling back to its persisted status never emits spurious done/repeat alerts,
  // while genuine new errors or pings during the DM turn still alert.
  const dmFromIdle = makeTopic({ status: "working", crossTopicDmWorking: true });
  assert.equal(detectTopicAlert(dmFromIdle, makeTopic({ status: "idle" })), null);
  assert.equal(
    detectTopicAlert(
      makeTopic({ status: "working", statusNote: "旧报错", crossTopicDmWorking: true }),
      makeTopic({ status: "error", statusNote: "旧报错" }),
    ),
    null,
  );
  assert.equal(
    detectTopicAlert(
      makeTopic({ status: "working", crossTopicDmWorking: true }),
      makeTopic({ status: "needs_reply", needsReplyNote: "" }),
    ),
    null,
  );
  assert.equal(
    detectTopicAlert(
      makeTopic({ status: "working", statusNote: "旧报错", crossTopicDmWorking: true }),
      makeTopic({ status: "error", statusNote: "跨话题新报错" }),
    )?.kind,
    "error",
  );
  assert.equal(
    detectTopicAlert(
      dmFromIdle,
      makeTopic({ status: "needs_reply", needsReplyNote: "私聊请确认" }),
    )?.kind,
    "ping",
  );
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
  assert.equal(partial.desktopBadgeEnabled, true);
  assert.equal(partial.soundVolume, "medium");
  assert.equal(partial.events.done, false);
  assert.equal(partial.events.ping, true);
  assert.equal(normalizeNotificationPrefs({ desktopBadgeEnabled: false }).desktopBadgeEnabled, false);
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
  assert.equal(stripDesktopReloadParam("?_desktop_reload=1"), "");
  assert.equal(stripDesktopReloadParam("?topic=abc&_desktop_reload=2&stress=long"), "?topic=abc&stress=long");
  assert.equal(stripDesktopReloadParam("?topic=abc"), "?topic=abc");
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

test("setBrowserFaviconTheme switches light/dark favicon links and notifies subscribers", () => {
  const origDoc = globalThis.document;
  const pngLink = {
    href: "/favicon-32x32.png",
    type: "image/png",
    getAttribute: (k: string) => (k === "type" ? "image/png" : k === "href" ? pngLink.href : null),
  };
  const icoLink = {
    href: "/favicon.ico",
    type: "",
    getAttribute: (k: string) => (k === "href" ? icoLink.href : null),
  };
  (globalThis as unknown as { document: unknown }).document = {
    documentElement: { dataset: { theme: "light" } },
    querySelector: (sel: string) => (sel.includes("image/png") ? pngLink : icoLink),
    querySelectorAll: () => [icoLink, pngLink],
  };

  resetBrowserAttentionBadgeForTest();
  let notified = 0;
  const unsub = subscribeThemeDark(() => {
    notified += 1;
  });

  try {
    setBrowserFaviconTheme(false);
    assert.equal(getThemeDarkSnapshot(), false);
    assert.equal(getBrandIconSrc("favicon"), "/favicon-32x32.png");
    assert.equal(getBrandIconSrc("icon192"), "/icon-192.png");
    assert.equal(pngLink.href, "/favicon-32x32.png");
    assert.equal(icoLink.href, "/favicon.ico");
    assert.equal(notified, 1);

    setBrowserFaviconTheme(true);
    assert.equal(getThemeDarkSnapshot(), true);
    assert.equal(getBrandIconSrc("favicon", true), "/favicon-32x32-dark.png");
    assert.equal(getBrandIconSrc("icon192", true), "/icon-192-dark.png");
    assert.equal(pngLink.href, "/favicon-32x32-dark.png");
    assert.equal(icoLink.href, "/favicon-dark.ico");
    assert.equal(notified, 2);

    // Repeating same theme does not re-notify.
    setBrowserFaviconTheme(true);
    assert.equal(notified, 2);

    // Clean badge returns to the active dark favicon.
    updateBrowserAttentionBadge(0, false);
    assert.equal(pngLink.href, "/favicon-32x32-dark.png");

    // Flipping back to light restores light favicon links.
    setBrowserFaviconTheme(false);
    assert.equal(pngLink.href, "/favicon-32x32.png");
    assert.equal(icoLink.href, "/favicon.ico");
  } finally {
    unsub();
    resetBrowserAttentionBadgeForTest();
    (globalThis as unknown as { document: unknown }).document = origDoc;
  }
});

test("alert audio frees the output device once idle and still plays while a suspend is in flight", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const loads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    loads.push(url.href.split("/").pop()!);
    return new Response(readFileSync(url));
  });
  const startedIn: string[] = [];
  let state = "suspended";
  // Like real browsers, state only flips after the call returns.
  const moveTo = async (next: string) => {
    await Promise.resolve();
    state = next;
  };
  class FakeAudioContext {
    destination = {};
    get state() { return state; }
    resume() { return moveTo("running"); }
    suspend() { return moveTo("suspended"); }
    async decodeAudioData(data: ArrayBuffer) {
      assert.equal(Buffer.from(data, 8, 4).toString(), "WAVE");
      return data;
    }
    createGain() { return { gain: { value: 0 }, connect() {} }; }
    createBufferSource() {
      return { buffer: null, connect() {}, start() { if (this.buffer) startedIn.push(state); } };
    }
  }
  const win = Object.assign(new EventTarget(), { AudioContext: FakeAudioContext });
  const origWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { value: win, configurable: true });
  const uninstall = installAudioUnlocker();
  t.after(() => {
    uninstall();
    if (origWindow) Object.defineProperty(globalThis, "window", origWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });

  win.dispatchEvent(new Event("pointerdown"));
  await settle();
  assert.equal(state, "running", "first gesture unlocks audio");
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(state, "suspended", "unlocking alone must not hold the device");

  playAlertSound("done");
  await settle();
  t.mock.timers.tick(1000);
  playAlertSound("ping");
  await settle();
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(state, "running", "a newer chime postpones the release");

  t.mock.timers.tick(500);
  assert.equal(state, "running", "suspend is still in flight");
  playAlertSound("error");
  await settle();
  assert.equal(state, "running");
  playAlertSound("work");
  playAlertSound("done");
  await settle();
  assert.deepEqual(loads, ["done.wav", "ping.wav", "error.wav", "work.wav"]);
  assert.deepEqual(startedIn, Array(5).fill("running"), "each alert plays one recording, including repeats");

  t.mock.timers.tick(1500);
  await settle();
  assert.equal(state, "suspended");
});

test("isSilentScheduleTopic matches new-mode scheduleId and reuse-mode bound topicId only when silent", () => {
  const schedules = [
    { id: "s-silent-new", silent: true, topicMode: "new" as const, topicId: "" },
    { id: "s-silent-reuse", silent: true, topicMode: "reuse" as const, topicId: "t-reuse" },
    { id: "s-loud-reuse", silent: false, topicMode: "reuse" as const, topicId: "t-loud" },
  ];

  assert.equal(isSilentScheduleTopic({ id: "t-new-1", scheduleId: "s-silent-new" }, schedules), true);
  assert.equal(isSilentScheduleTopic({ id: "t-reuse", scheduleId: "" }, schedules), true);
  assert.equal(isSilentScheduleTopic({ id: "t-loud", scheduleId: "s-loud-reuse" }, schedules), false);
  assert.equal(isSilentScheduleTopic({ id: "t-manual", scheduleId: "" }, schedules), false);
});
