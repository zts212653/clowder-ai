import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import {
  resetGlobalEventsForTest,
  subscribeGlobalEvents,
  type CommunityCircle,
  type CommunityPost,
  type CommunityProfileInput,
  type FriendsSnapshot,
  type FriendView,
  type SocialStateView,
} from "../src/lib/api.ts";
import {
  buildCatScoutPrompt,
  buildKnockIntroPlaceholder,
  filterCirclesByQuery,
  filterFriendsByQuery,
  formatSocialTagsInput,
  getGateModeLabel,
  getPostKindLabel,
  getSeedCirclesFallback,
  isSocialPlazaAvailable,
  parseSocialTagsInput,
  prefetchSocialState,
  resolveSeedCircles,
  resolveSocialPlazaMode,
  SOCIAL_LIMITS,
  socialPlazaCacheKey,
  syncSocialPlazaState,
  validateProfileInput,
} from "../src/lib/socialPlaza.ts";
import { clearViewCache, getCached, setCached, VIEW_CACHE_KEYS } from "../src/lib/viewCache.ts";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  closed = false;
  private listeners = new Map<string, Set<(e: Event) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (e: Event) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  emit(type: string, data?: string): void {
    const ev = { data } as unknown as Event;
    for (const fn of Array.from(this.listeners.get(type) ?? [])) {
      fn(ev);
    }
  }

  close(): void {
    this.closed = true;
  }
}

function makeSocialState(enabled: boolean): SocialStateView {
  return {
    enabled,
    config: {
      published: false,
      draft: {
        displayName: "",
        bio: "",
        nowText: "",
        lookingFor: "",
        tags: [],
        circles: ["rsi", "clowder-eco", "ui-design"],
        gateMode: "cat_screen",
      },
      joinedCircles: ["rsi", "clowder-eco", "ui-design"],
      policy: {
        scout: "auto",
        profileRefresh: "ask",
        cardLike: "auto",
        catKnock: "ask",
      },
      blockedDeviceIds: [],
    },
  };
}

test("resolveSocialPlazaMode separates loading from explicit disabled and remoteMode", () => {
  assert.equal(resolveSocialPlazaMode(false, null, false), "loading");
  assert.equal(resolveSocialPlazaMode(false, null, true), "friends_only");
  assert.equal(resolveSocialPlazaMode(false, makeSocialState(true), false), "plaza");
  assert.equal(resolveSocialPlazaMode(false, makeSocialState(false), false), "friends_only");
  assert.equal(resolveSocialPlazaMode(true, null, false), "friends_only");
  assert.equal(resolveSocialPlazaMode(true, makeSocialState(true), false), "friends_only");

  assert.equal(isSocialPlazaAvailable(false, makeSocialState(true)), true);
  assert.equal(isSocialPlazaAvailable(true, makeSocialState(true)), false);
  assert.equal(isSocialPlazaAvailable(false, makeSocialState(false)), false);
  assert.equal(isSocialPlazaAvailable(false, null), false);
});

test("syncSocialPlazaState resolves local state and circles without waiting for slow remote reconciliation", async () => {
  clearViewCache();
  try {
    const calls: string[] = [];
    let resolveRemote!: (v: SocialStateView) => void;
    const remotePending = new Promise<SocialStateView>((resolve) => { resolveRemote = resolve; });
    const localState = makeSocialState(true);
    const remoteCircles: CommunityCircle[] = [
      { id: "rsi", name: "RSI", description: "", color: "#1d72c8", sortOrder: 10, active7d: 7, cards7d: 3, members: 12 },
    ];

    const run = syncSocialPlazaState({
      isStale: () => false,
      deps: {
        getSocialState: (remote) => {
          calls.push(`state:${remote ? "remote" : "local"}`);
          return remote ? remotePending : Promise.resolve(localState);
        },
        listSocialCircles: () => {
          calls.push("circles");
          return Promise.resolve(remoteCircles);
        },
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(calls, ["state:local", "circles", "state:remote"]);
    assert.equal(getCached<SocialStateView>(VIEW_CACHE_KEYS.socialState)?.enabled, true);
    assert.equal(getCached<SocialStateView>(VIEW_CACHE_KEYS.socialState)?.config.published, false);
    assert.equal(getCached<CommunityCircle[]>(VIEW_CACHE_KEYS.socialCircles)?.[0]?.active7d, 7);

    resolveRemote({ ...localState, config: { ...localState.config, published: true } });
    assert.equal(await run, true);
    assert.equal(getCached<SocialStateView>(VIEW_CACHE_KEYS.socialState)?.config.published, true);
  } finally {
    clearViewCache();
  }
});

test("syncSocialPlazaState guards stale remote writes, degrades on disabled/local errors, and deduplicates prefetch", async () => {
  const initial = makeSocialState(true);
  try {
    // 1) Stale remote reconciliation must not overwrite newer local mutation.
    clearViewCache();
    let stale = false;
    let resolveRemote!: (v: SocialStateView) => void;
    const remotePending = new Promise<SocialStateView>((resolve) => { resolveRemote = resolve; });
    const run = syncSocialPlazaState({
      isStale: () => stale,
      deps: {
        getSocialState: (remote) => (remote ? remotePending : Promise.resolve(initial)),
        listSocialCircles: () => Promise.resolve([]),
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    setCached(VIEW_CACHE_KEYS.socialState, { ...initial, config: { ...initial.config, published: true } });
    stale = true;
    resolveRemote(initial);
    assert.equal(await run, true);
    assert.equal(getCached<SocialStateView>(VIEW_CACHE_KEYS.socialState)?.config.published, true);

    // 2) Background remote error must not downgrade enabled local state.
    clearViewCache();
    const okOnRemoteErr = await syncSocialPlazaState({
      isStale: () => false,
      deps: {
        getSocialState: (remote) => (remote ? Promise.reject(new Error("relay timeout")) : Promise.resolve(initial)),
        listSocialCircles: () => Promise.reject(new Error("relay timeout")),
      },
    });
    assert.equal(okOnRemoteErr, true);
    assert.equal(getCached<SocialStateView>(VIEW_CACHE_KEYS.socialState)?.enabled, true);

    // 3) Explicitly disabled state skips circles and remote reconciliation; local failure returns false.
    clearViewCache();
    const disabledCalls: string[] = [];
    assert.equal(
      await syncSocialPlazaState({
        isStale: () => false,
        deps: {
          getSocialState: (remote) => {
            disabledCalls.push(remote ? "remote" : "local");
            return Promise.resolve(makeSocialState(false));
          },
          listSocialCircles: () => Promise.reject(new Error("should not run")),
        },
      }),
      true,
    );
    assert.deepEqual(disabledCalls, ["local"]);
    assert.equal(getCached<SocialStateView>(VIEW_CACHE_KEYS.socialState)?.enabled, false);

    clearViewCache();
    assert.equal(
      await syncSocialPlazaState({
        isStale: () => false,
        deps: {
          getSocialState: () => Promise.reject(new Error("503 unavailable")),
          listSocialCircles: () => Promise.resolve([]),
        },
      }),
      false,
    );

    // 4) prefetchSocialState deduplicates concurrent local-only fetches.
    clearViewCache();
    let prefetchCount = 0;
    const fetcher = async (remote?: boolean) => {
      assert.equal(remote, false);
      prefetchCount += 1;
      await new Promise((r) => setTimeout(r, 5));
      return initial;
    };
    const [p1, p2] = await Promise.all([prefetchSocialState(false, fetcher), prefetchSocialState(false, fetcher)]);
    assert.equal(prefetchCount, 1);
    assert.equal(p1?.enabled, true);
    assert.equal(p2?.enabled, true);
  } finally {
    clearViewCache();
  }
});

test("FriendsView unifies SocialRailPane across plaza, disabled/intranet, and remote modes without cold flash", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  try {
    const viewCacheMod = (await server.ssrLoadModule("/src/lib/viewCache.ts")) as typeof import("../src/lib/viewCache.ts");
    const friendsMod = (await server.ssrLoadModule("/src/components/FriendsView.tsx")) as typeof import("../src/components/FriendsView.tsx");
    const snapshot: FriendsSnapshot = {
      activated: true, deviceId: "dev-self", friendId: "AAAA-BBBB-CCCC-DDDD", fingerprint: "fp-self",
      profile: { displayName: "政东", lanEnabled: true, lanPort: 9912 },
      exposedCats: [], effectiveLanPort: 9912, detectedLanAddrs: [], lanListening: true,
      relayUrl: "https://relay.example.com", relayConnected: true,
      friends: [], incomingRequests: [], outgoingRequests: [],
    };
    const renderView = (remoteMode = false, snap: FriendsSnapshot = snapshot) =>
      renderToStaticMarkup(
        createElement(friendsMod.FriendsView, {
          remoteMode, agents: [], snapshot: snap, onSnapshotChange: () => {}, onOpenFriendTopic: () => {},
        }),
      );

    // Cold mount (snapshot ready, socialState uncached): neutral shell, never flashes profile pane.
    viewCacheMod.clearViewCache();
    const coldHtml = renderView(false);
    assert.match(coldHtml, /aria-busy="true"/);
    assert.doesNotMatch(coldHtml, /本机对外名片/);

    // Warm/remount cache hit: frame-0 unified rail with plaza section + cached posts.
    const cachedPost: CommunityPost = {
      id: "post-1", circleId: "rsi", deviceId: "dev-peer", authorName: "Felix", kind: "finding",
      title: "缓存首帧直出测试动态", body: "切回好友页不应闪现老版 UI。",
      likesCount: 2, commentsCount: 0, likedByMe: false, heatScore: 10, createdAt: "2026-12-25T00:00:00Z",
    };
    viewCacheMod.setCached(viewCacheMod.VIEW_CACHE_KEYS.socialState, makeSocialState(true));
    viewCacheMod.setCached(socialPlazaCacheKey("", ""), { posts: [cachedPost], members: [] });
    const warmHtml = renderView(false);
    assert.match(warmHtml, /social-rail/);
    assert.match(warmHtml, /广场与圈子/);
    assert.match(warmHtml, /缓存首帧直出测试动态/);
    assert.doesNotMatch(warmHtml, /正在同步广场内容/);

    // Disabled/intranet mode: reuses SocialRailPane without plaza section, lands on MyProfilePane, keeps friend requests.
    const withRequest: FriendsSnapshot = {
      ...snapshot,
      incomingRequests: [{
        deviceId: "dev-req", friendId: "1111-2222-3333-4444", fingerprint: "fp-req",
        name: "内网同事", avatar: "", note: "内网直连一下", cats: [],
        requestedAt: "2026-12-25T00:00:00Z", delivery: "lan",
      }],
    };
    viewCacheMod.setCached(viewCacheMod.VIEW_CACHE_KEYS.socialState, makeSocialState(false));
    const disabledHtml = renderView(false, withRequest);
    assert.match(disabledHtml, /social-rail/);
    assert.match(disabledHtml, /猫猫好友/);
    assert.match(disabledHtml, /新的好友/);
    assert.match(disabledHtml, /本机对外名片/);
    assert.doesNotMatch(disabledHtml, /广场与圈子/);
    assert.doesNotMatch(disabledHtml, /social-pub-dot/);

    // Remote/mobile mode: reuses SocialRailPane without header or plaza section.
    viewCacheMod.setCached(viewCacheMod.VIEW_CACHE_KEYS.socialState, makeSocialState(true));
    const remoteHtml = renderView(true);
    assert.match(remoteHtml, /social-rail/);
    assert.doesNotMatch(remoteHtml, /social-rail-head/);
    assert.doesNotMatch(remoteHtml, /广场与圈子/);
  } finally {
    await server.close();
  }
});

test("resolveSeedCircles falls back to the 3 curated seed circles and sorts remote circles", () => {
  const fallback = resolveSeedCircles([], "zh");
  assert.deepEqual(
    fallback.map((c) => c.id),
    ["rsi", "clowder-eco", "ui-design"],
  );

  const unsorted: CommunityCircle[] = [
    { id: "ui-design", name: "UI 设计", description: "", color: "#b85f2e", sortOrder: 30, active7d: 5, cards7d: 2, members: 8 },
    { id: "rsi", name: "RSI", description: "", color: "#1d72c8", sortOrder: 10, active7d: 12, cards7d: 4, members: 15 },
  ];
  assert.deepEqual(
    resolveSeedCircles(unsorted, "zh").map((c) => c.id),
    ["rsi", "ui-design"],
  );
});

test("parseSocialTagsInput deduplicates case-insensitively, skips oversized tags, and caps at 6", () => {
  const longTag = "a".repeat(SOCIAL_LIMITS.tag + 1);
  const parsed = parseSocialTagsInput(
    `RSI, rsi，Skill、UI  ${longTag} Alpha Beta Gamma Delta`,
  );
  assert.deepEqual(parsed, ["RSI", "Skill", "UI", "Alpha", "Beta", "Gamma"]);
  assert.equal(formatSocialTagsInput(parsed), "RSI, Skill, UI, Alpha, Beta, Gamma");
});

test("validateProfileInput checks required displayName and rune length limits", () => {
  const base: CommunityProfileInput = {
    displayName: "测试用户",
    bio: "工具构建者",
    nowText: "正在做猫猫社交一期",
    lookingFor: "同路人",
    tags: ["RSI"],
    circles: ["rsi"],
    gateMode: "cat_screen",
  };
  assert.equal(validateProfileInput(base, "zh"), null);
  assert.ok(validateProfileInput({ ...base, displayName: "   " }, "zh"));
  assert.ok(validateProfileInput({ ...base, displayName: "a".repeat(SOCIAL_LIMITS.displayName + 1) }, "en"));
  assert.ok(validateProfileInput({ ...base, bio: "测".repeat(SOCIAL_LIMITS.bio + 1) }, "zh"));
  assert.ok(validateProfileInput({ ...base, nowText: "测".repeat(SOCIAL_LIMITS.nowText + 1) }, "zh"));
  assert.ok(validateProfileInput({ ...base, lookingFor: "测".repeat(SOCIAL_LIMITS.lookingFor + 1) }, "zh"));
});

test("filterCirclesByQuery and filterFriendsByQuery match case-insensitively across fields", () => {
  const circles = getSeedCirclesFallback("zh");
  assert.deepEqual(
    filterCirclesByQuery(circles, "rsi").map((c) => c.id),
    ["rsi"],
  );
  assert.equal(filterCirclesByQuery(circles, "").length, 3);

  const friends: FriendView[] = [
    {
      deviceId: "d1",
      friendId: "AAAA-BBBB-CCCC-DDDD",
      fingerprint: "fp1",
      name: "Alice",
      deviceName: "Mac Mini",
      lanAddrs: [],
      manualLanAddrs: [],
      cats: [],
      addedAt: "2026-12-24T00:00:00Z",
      status: "relay",
    },
    {
      deviceId: "d2",
      friendId: "1111-2222-3333-4444",
      fingerprint: "fp2",
      name: "Bob",
      deviceName: "Linux Box",
      lanAddrs: [],
      manualLanAddrs: [],
      cats: [],
      addedAt: "2026-12-24T00:00:00Z",
      status: "lan",
    },
  ];
  assert.deepEqual(
    filterFriendsByQuery(friends, "mini").map((f) => f.deviceId),
    ["d1"],
  );
  assert.deepEqual(
    filterFriendsByQuery(friends, "1111-2222").map((f) => f.deviceId),
    ["d2"],
  );
});

test("buildCatScoutPrompt references real clowder social CLI commands for both plaza and circle", () => {
  const allZh = buildCatScoutPrompt(null, "zh");
  assert.match(allZh, /clowder social feed/);
  assert.match(allZh, /clowder social members/);

  const circleEn = buildCatScoutPrompt({ id: "ui-design", name: "UI Design" }, "en");
  assert.match(circleEn, /--circle ui-design/);
  assert.match(circleEn, /UI Design/);
});

test("labels and knock placeholder localize cleanly", () => {
  assert.equal(getPostKindLabel("help", "zh"), "求助");
  assert.equal(getPostKindLabel("skill", "en"), "Skill");
  assert.equal(getGateModeLabel("open", "en"), "Open knocks");
  assert.equal(getGateModeLabel("cat_screen", "zh"), "开放敲门");
  assert.equal(getGateModeLabel("closed", "zh"), "仅展示名片");
  assert.match(buildKnockIntroPlaceholder("Lin", ["RSI", "Eval"], "en"), /RSI \/ Eval/);
  assert.match(buildKnockIntroPlaceholder("林牧", [], "zh"), /林牧/);
});

test("subscribeGlobalEvents dispatches social_updated events", () => {
  const orig = (globalThis as Record<string, unknown>).EventSource;
  FakeEventSource.instances = [];
  (globalThis as Record<string, unknown>).EventSource = FakeEventSource;
  try {
    resetGlobalEventsForTest();
    const received: Array<{ published?: boolean }> = [];
    const unsub = subscribeGlobalEvents({
      onSocialUpdated: (ev) => received.push(ev),
    });
    assert.equal(FakeEventSource.instances.length, 1);
    FakeEventSource.instances[0].emit("social_updated", JSON.stringify({ published: true }));
    assert.deepEqual(received, [{ published: true }]);
    unsub();
    assert.equal(FakeEventSource.instances[0].closed, true);
  } finally {
    resetGlobalEventsForTest();
    (globalThis as Record<string, unknown>).EventSource = orig;
    FakeEventSource.instances = [];
  }
});
