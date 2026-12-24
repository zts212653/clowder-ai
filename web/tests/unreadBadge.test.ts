import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { Approval, Topic } from "../src/lib/api.ts";
import {
  countUnreadBadgeTopics,
  formatDocumentTitleWithBadge,
} from "../src/lib/inbox.ts";
import {
  notifyDesktopUIReady,
  parseDesktopBridgeHash,
  setDesktopBadgeCount,
  setDesktopBridgeForTest,
} from "../src/lib/desktopBridge.ts";
import {
  resetBrowserAttentionBadgeForTest,
  summarizeBrowserAttention,
  updateBrowserAttentionBadge,
} from "../src/lib/notifications.ts";

function makeTopic(overrides: Partial<Topic>): Topic {
  return {
    id: "t-1",
    title: "默认话题",
    status: "idle",
    projects: [],
    createdAt: "2026-12-19T08:00:00Z",
    updatedAt: "2026-12-19T08:00:00Z",
    ...overrides,
  };
}

function makeApproval(overrides: Partial<Approval>): Approval {
  return {
    id: "apr-1",
    topicId: "t-1",
    topicTitle: "默认话题",
    kind: "action",
    actionType: "schedule.create",
    title: "新建定时任务",
    allowNote: true,
    status: "pending",
    execStatus: "none",
    wakePolicy: "on_reject",
    createdAt: "2026-12-19T08:10:00Z",
    updatedAt: "2026-12-19T08:10:00Z",
    ...overrides,
  };
}

test("countUnreadBadgeTopics deduplicates unread topics and inbox pending items per topic", () => {
  const approvals = [
    makeApproval({ id: "apr-1", topicId: "t-1" }),
    makeApproval({ id: "apr-2", topicId: "t-1", kind: "decision" }),
    makeApproval({ id: "apr-3", topicId: "t-2", status: "approved" }),
  ];
  const topics = [
    // Has both pending approvals and unread messages -> counts once.
    makeTopic({ id: "t-1", status: "needs_reply", unreadCount: 4 }),
    // Plain unread topic -> counts once.
    makeTopic({ id: "t-2", status: "idle", unreadCount: 3 }),
    // Error topic without unread -> counts once.
    makeTopic({ id: "t-3", status: "error", unreadCount: 0 }),
    // Needs reply topic without unread -> counts once.
    makeTopic({ id: "t-4", status: "needs_reply", unreadCount: 0 }),
    // Archived unread topic -> ignored.
    makeTopic({ id: "t-5", status: "idle", archived: true, unreadCount: 9 }),
    // Clean idle topic -> ignored.
    makeTopic({ id: "t-6", status: "idle", unreadCount: 0 }),
  ];

  assert.equal(countUnreadBadgeTopics(approvals, topics), 4);
});

test("countUnreadBadgeTopics skips plain unread on actively viewed topic but keeps inbox attention", () => {
  const approvals = [makeApproval({ id: "apr-1", topicId: "t-inbox" })];
  const topics = [
    makeTopic({ id: "t-plain", status: "idle", unreadCount: 2 }),
    makeTopic({ id: "t-inbox", status: "needs_reply", unreadCount: 1 }),
  ];

  // When unfocused (activeViewedTopicId = null), both count.
  assert.equal(countUnreadBadgeTopics(approvals, topics, { activeViewedTopicId: null }), 2);

  // When actively viewing t-plain, its transient unread is excluded (no flicker).
  assert.equal(countUnreadBadgeTopics(approvals, topics, { activeViewedTopicId: "t-plain" }), 1);

  // When actively viewing t-inbox, explicit inbox attention still counts until resolved.
  assert.equal(countUnreadBadgeTopics(approvals, topics, { activeViewedTopicId: "t-inbox" }), 2);
});

test("formatDocumentTitleWithBadge formats zero, normal, capped counts, and custom brand titles", () => {
  assert.equal(formatDocumentTitleWithBadge(0), "Clowder AI");
  assert.equal(formatDocumentTitleWithBadge(-2), "Clowder AI");
  assert.equal(formatDocumentTitleWithBadge(Number.NaN), "Clowder AI");
  assert.equal(formatDocumentTitleWithBadge(1), "(1) Clowder AI");
  assert.equal(formatDocumentTitleWithBadge(8), "(8) Clowder AI");
  assert.equal(formatDocumentTitleWithBadge(99), "(99) Clowder AI");
  assert.equal(formatDocumentTitleWithBadge(100), "(99+) Clowder AI");
  assert.equal(formatDocumentTitleWithBadge(0, "猫咖 · Clowder"), "猫咖 · Clowder");
  assert.equal(formatDocumentTitleWithBadge(3, "猫咖 · Clowder"), "(3) 猫咖 · Clowder");
  assert.equal(formatDocumentTitleWithBadge(2, "Clowder"), "(2) Clowder");
  assert.equal(formatDocumentTitleWithBadge(5, "   "), "(5) Clowder AI");
});

function installFakeBrowserDocument(t: test.TestContext) {
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const prevImage = Object.getOwnPropertyDescriptor(globalThis, "Image");

  const faviconLink = {
    href: "/favicon-32x32.png",
    getAttribute(name: string) {
      return name === "href" ? "/favicon-32x32.png" : null;
    },
  };
  const drawnDots: string[] = [];
  const fakeDoc = {
    title: "Clowder AI",
    querySelector(selector: string) {
      if (selector.includes('link[rel="icon"]')) return faviconLink;
      return null;
    },
    createElement(tag: string) {
      assert.equal(tag, "canvas");
      let fillStyle = "";
      return {
        width: 0,
        height: 0,
        getContext() {
          return {
            drawImage() {},
            beginPath() {},
            arc() {},
            set fillStyle(val: string) {
              fillStyle = val;
            },
            get fillStyle() {
              return fillStyle;
            },
            fill() {
              drawnDots.push(fillStyle);
            },
          };
        },
        toDataURL() {
          return `data:image/png;base64,badge-${drawnDots[drawnDots.length - 1] ?? "none"}`;
        },
      };
    },
  };

  class FakeImage {
    crossOrigin = "";
    complete = true;
    naturalWidth = 32;
    onload: (() => void) | null = null;
    set src(_value: string) {
      this.onload?.();
    }
  }

  Object.defineProperty(globalThis, "document", { configurable: true, value: fakeDoc });
  Object.defineProperty(globalThis, "Image", { configurable: true, value: FakeImage });
  resetBrowserAttentionBadgeForTest();

  t.after(() => {
    resetBrowserAttentionBadgeForTest();
    if (prevDoc) Object.defineProperty(globalThis, "document", prevDoc);
    else Reflect.deleteProperty(globalThis, "document");
    if (prevImage) Object.defineProperty(globalThis, "Image", prevImage);
    else Reflect.deleteProperty(globalThis, "Image");
  });

  return { fakeDoc, faviconLink, drawnDots };
}

test("document.title stays single-sourced and is never overwritten by favicon attention updates", (t) => {
  const { fakeDoc, faviconLink } = installFakeBrowserDocument(t);

  const syncTitleAndFavicon = (
    approvals: Approval[],
    topics: Topic[],
    brandTitle: string,
  ) => {
    const unreadBadgeCount = countUnreadBadgeTopics(approvals, topics);
    fakeDoc.title = formatDocumentTitleWithBadge(unreadBadgeCount, brandTitle);
    const { urgentCount, hasError } = summarizeBrowserAttention(topics);
    updateBrowserAttentionBadge(urgentCount, hasError);
  };

  // 1. Plain unread topics only (urgentCount = 0): title keeps unread count; favicon stays clean.
  syncTitleAndFavicon(
    [],
    [
      makeTopic({ id: "t-1", status: "idle", unreadCount: 2 }),
      makeTopic({ id: "t-2", status: "working", unreadCount: 1 }),
    ],
    "猫咖 · Clowder",
  );
  assert.equal(fakeDoc.title, "(2) 猫咖 · Clowder");
  assert.equal(faviconLink.href, "/favicon-32x32.png");

  // 2. Pending approval only on a non-urgent topic (urgentCount = 0): title reflects pending item.
  syncTitleAndFavicon(
    [makeApproval({ id: "apr-1", topicId: "t-apr", status: "pending" })],
    [makeTopic({ id: "t-apr", status: "idle", unreadCount: 0 })],
    "Clowder",
  );
  assert.equal(fakeDoc.title, "(1) Clowder");
  assert.equal(faviconLink.href, "/favicon-32x32.png");

  // 3. Mixed needs_reply + error + plain unread: title uses full deduped count (4),
  //    not urgentCount (2), while favicon draws the error status dot.
  syncTitleAndFavicon(
    [makeApproval({ id: "apr-2", topicId: "t-urgent-1", status: "pending" })],
    [
      makeTopic({ id: "t-urgent-1", status: "needs_reply", unreadCount: 3 }),
      makeTopic({ id: "t-err-1", status: "error", unreadCount: 0 }),
      makeTopic({ id: "t-plain-1", status: "idle", unreadCount: 1 }),
      makeTopic({ id: "t-plain-2", status: "idle", unreadCount: 5 }),
      makeTopic({ id: "t-arch", status: "error", archived: true, unreadCount: 9 }),
    ],
    "Clowder AI",
  );
  assert.equal(fakeDoc.title, "(4) Clowder AI");
  assert.equal(faviconLink.href, "data:image/png;base64,badge-#d94343");

  // Re-running favicon update alone (e.g. second useEffect firing later) must not touch document.title.
  updateBrowserAttentionBadge(1, false);
  assert.equal(fakeDoc.title, "(4) Clowder AI");
  assert.equal(faviconLink.href, "data:image/png;base64,badge-#c47f17");

  // 4. Custom brandTitle update preserves unread count and brand copy.
  fakeDoc.title = formatDocumentTitleWithBadge(4, "猫咖 · Clowder");
  updateBrowserAttentionBadge(0, false);
  assert.equal(fakeDoc.title, "(4) 猫咖 · Clowder");
  assert.equal(faviconLink.href, "/favicon-32x32.png");

  // 5. Clearing all unread & pending items restores clean brandTitle and clean favicon.
  syncTitleAndFavicon(
    [],
    [makeTopic({ id: "t-clean", status: "idle", unreadCount: 0 })],
    "猫咖 · Clowder",
  );
  assert.equal(fakeDoc.title, "猫咖 · Clowder");
  assert.equal(faviconLink.href, "/favicon-32x32.png");
});

test("document.title writes stay confined to useDesktopWindowAndBadges.ts", () => {
  const srcRoot = path.resolve(import.meta.dirname, "../src");
  const writers: string[] = [];

  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) continue;
      const content = fs.readFileSync(fullPath, "utf8");
      const matches = content.match(/\bdocument\.title\s*=/g);
      if (matches) {
        const rel = path.relative(srcRoot, fullPath).replaceAll(path.sep, "/");
        for (let i = 0; i < matches.length; i++) writers.push(rel);
      }
    }
  };

  walk(srcRoot);
  assert.deepEqual(writers, ["hooks/useDesktopWindowAndBadges.ts"]);

  const hookSource = fs.readFileSync(
    path.join(srcRoot, "hooks/useDesktopWindowAndBadges.ts"),
    "utf8",
  );
  assert.match(
    hookSource,
    /document\.title\s*=\s*formatDocumentTitleWithBadge\(unreadBadgeCount,\s*brandTitle\)/,
  );
});

test("desktopBridge supportsBadge bootstrap flag and POST /badge payload", async () => {
  const payload = Buffer.from(
    JSON.stringify({
      bridgeUrl: "http://127.0.0.1:49211",
      token: "tok_badge",
      platform: "darwin",
      canOpenSettings: true,
      supportsBadge: true,
    }),
    "utf8",
  )
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const parsed = parseDesktopBridgeHash(`#__clowder_desktop=${payload}`);
  assert.ok(parsed);
  assert.equal(parsed.supportsBadge, true);

  setDesktopBridgeForTest(parsed);
  const calls: Array<{ url: string; method?: string; body?: string; token?: string }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url: String(input),
      method: init?.method,
      body: typeof init?.body === "string" ? init.body : undefined,
      token: hdrs["X-Clowder-Desktop-Token"],
    });
    return new Response(JSON.stringify({ ok: true, count: 8, label: "8" }), { status: 200 });
  }) as typeof fetch;

  try {
    assert.equal(await setDesktopBadgeCount(8.9), true);
    assert.equal(await setDesktopBadgeCount(-4), true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "http://127.0.0.1:49211/badge");
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].token, "tok_badge");
    assert.equal(calls[0].body, JSON.stringify({ count: 8 }));
    assert.equal(calls[1].body, JSON.stringify({ count: 0 }));
  } finally {
    globalThis.fetch = origFetch;
    setDesktopBridgeForTest(null);
  }
});

test("desktopBridge notifyDesktopUIReady posts authenticated /ui-ready and no-ops in browser mode", async () => {
  const calls: Array<{ url: string; method?: string; token?: string }> = [];
  const origFetch = globalThis.fetch;
  let nextStatus = 200;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url: String(input),
      method: init?.method,
      token: hdrs["X-Clowder-Desktop-Token"],
    });
    return new Response(JSON.stringify({ ok: nextStatus === 200 }), { status: nextStatus });
  }) as typeof fetch;

  try {
    setDesktopBridgeForTest(null);
    assert.equal(await notifyDesktopUIReady(), false);
    assert.equal(calls.length, 0);

    setDesktopBridgeForTest({
      bridgeUrl: "http://127.0.0.1:49212",
      token: "tok_ready",
      platform: "darwin",
      canOpenSettings: true,
    });
    assert.equal(await notifyDesktopUIReady(), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://127.0.0.1:49212/ui-ready");
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].token, "tok_ready");

    nextStatus = 500;
    assert.equal(await notifyDesktopUIReady(), false);
  } finally {
    globalThis.fetch = origFetch;
    setDesktopBridgeForTest(null);
  }
});
