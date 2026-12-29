import assert from "node:assert/strict";
import test from "node:test";
import type { CommunityCircle, CommunityPost, SocialStateView } from "../src/lib/api.ts";
import {
  buildCatScoutPrompt,
  buildPostExcerpt,
  buildPostParticipants,
  dedupeSocialTagsAgainstCircles,
  filterAndSortSocialPosts,
  prefetchSocialState,
  resolvePostLastActivity,
  resolveSocialAvatar,
  resolveSocialHubTab,
  resolveViewedChatTopicId,
  syncSocialPlazaState,
} from "../src/lib/socialPlaza.ts";
import { clearViewCache, getCached, setCached, VIEW_CACHE_KEYS } from "../src/lib/viewCache.ts";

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
      policy: { scout: "auto", profileRefresh: "ask", cardLike: "auto", catKnock: "ask" },
      blockedDeviceIds: [],
    },
  };
}

test("syncSocialPlazaState resolves local state and circles without waiting for slow remote reconciliation", async (t) => {
  clearViewCache();
  t.after(() => clearViewCache());
  const calls: string[] = [];
  const remote = Promise.withResolvers<SocialStateView>();
  const localState = makeSocialState(true);
  const remoteCircles: CommunityCircle[] = [
    { id: "rsi", name: "RSI", description: "", color: "#1d72c8", sortOrder: 10, active7d: 7, cards7d: 3, members: 12 },
  ];

  const run = syncSocialPlazaState({
    isStale: () => false,
    deps: {
      getSocialState: (isRemote) => {
        calls.push(`state:${isRemote ? "remote" : "local"}`);
        return isRemote ? remote.promise : Promise.resolve(localState);
      },
      listSocialCircles: () => {
        calls.push("circles");
        return Promise.resolve(remoteCircles);
      },
    },
  });

  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, ["state:local", "circles", "state:remote"]);
  assert.equal(getCached<SocialStateView>(VIEW_CACHE_KEYS.socialState)?.config.published, false);
  assert.equal(getCached<CommunityCircle[]>(VIEW_CACHE_KEYS.socialCircles)?.[0]?.active7d, 7);

  remote.resolve({ ...localState, config: { ...localState.config, published: true } });
  assert.equal(await run, true);
  assert.equal(getCached<SocialStateView>(VIEW_CACHE_KEYS.socialState)?.config.published, true);
});

test("syncSocialPlazaState guards stale remote writes, degrades on errors/disabled, and deduplicates prefetch", async (t) => {
  const initial = makeSocialState(true);
  t.after(() => clearViewCache());

  // 1. Stale remote reconciliation must not overwrite newer local mutation.
  clearViewCache();
  let stale = false;
  const remote = Promise.withResolvers<SocialStateView>();
  const run = syncSocialPlazaState({
    isStale: () => stale,
    deps: {
      getSocialState: (isRemote) => (isRemote ? remote.promise : Promise.resolve(initial)),
      listSocialCircles: () => Promise.resolve([]),
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  setCached(VIEW_CACHE_KEYS.socialState, { ...initial, config: { ...initial.config, published: true } });
  stale = true;
  remote.resolve(initial);
  assert.equal(await run, true);
  assert.equal(getCached<SocialStateView>(VIEW_CACHE_KEYS.socialState)?.config.published, true);

  // 2. Background remote failure must not downgrade enabled local state.
  clearViewCache();
  assert.equal(
    await syncSocialPlazaState({
      isStale: () => false,
      deps: {
        getSocialState: (isRemote) => (isRemote ? Promise.reject(new Error("relay timeout")) : Promise.resolve(initial)),
        listSocialCircles: () => Promise.reject(new Error("relay timeout")),
      },
    }),
    true,
  );
  assert.equal(getCached<SocialStateView>(VIEW_CACHE_KEYS.socialState)?.enabled, true);

  // 3. Disabled state skips circles/remote; local error returns false.
  clearViewCache();
  const calls: string[] = [];
  assert.equal(
    await syncSocialPlazaState({
      isStale: () => false,
      deps: {
        getSocialState: (isRemote) => {
          calls.push(isRemote ? "remote" : "local");
          return Promise.resolve(makeSocialState(false));
        },
        listSocialCircles: () => Promise.reject(new Error("should not run")),
      },
    }),
    true,
  );
  assert.deepEqual(calls, ["local"]);

  clearViewCache();
  assert.equal(
    await syncSocialPlazaState({
      isStale: () => false,
      deps: {
        getSocialState: () => Promise.reject(new Error("503")),
        listSocialCircles: () => Promise.resolve([]),
      },
    }),
    false,
  );

  // 4. prefetchSocialState deduplicates concurrent local-only fetches.
  clearViewCache();
  let count = 0;
  const fetcher = async (isRemote?: boolean) => {
    assert.equal(isRemote, false);
    count += 1;
    await new Promise((r) => setTimeout(r, 5));
    return initial;
  };
  const [p1, p2] = await Promise.all([prefetchSocialState(false, fetcher), prefetchSocialState(false, fetcher)]);
  assert.equal(count, 1);
  assert.equal(p1?.enabled, true);
  assert.equal(p2?.enabled, true);
});

test("dedupeSocialTagsAgainstCircles removes circle duplicates ignoring case and spaces", () => {
  const circles = [
    { id: "rsi", name: "RSI" },
    { id: "clowder-eco", name: "猫咖技能与插件" },
    { id: "ui-design", name: "UI 设计" },
  ];
  assert.deepEqual(
    dedupeSocialTagsAgainstCircles(
      ["RSI", "持续学习", "多Agent", "极简工具", "UI设计", "ui-design", "持续学习", " "],
      circles,
      ["rsi", "clowder-eco", "ui-design"],
    ),
    ["持续学习", "多Agent", "极简工具"],
  );
  // Tags matching unselected circles stay visible.
  assert.deepEqual(
    dedupeSocialTagsAgainstCircles(["RSI", "UI设计"], circles, ["clowder-eco"]),
    ["RSI", "UI设计"],
  );
});

test("forum helpers build excerpts, deduplicate participants, resolve activity, and filter/sort posts", () => {
  const posts: CommunityPost[] = [
    {
      id: "p1",
      circleId: "rsi",
      deviceId: "d1",
      authorName: "无限",
      kind: "finding",
      title: "第一个动态",
      body: "第一行\n\n  第二行\t内容  ",
      likesCount: 1,
      commentsCount: 0,
      likedByMe: false,
      heatScore: 0.4,
      createdAt: "2026-12-27T10:00:00Z",
    },
    {
      id: "p2",
      circleId: "rsi",
      deviceId: "d2",
      authorName: "lang",
      kind: "help",
      title: "求助边界",
      body: "",
      likesCount: 4,
      commentsCount: 3,
      likedByMe: true,
      heatScore: 2.1,
      createdAt: "2026-12-27T08:00:00Z",
    },
    {
      id: "p3",
      circleId: "rsi",
      deviceId: "d3",
      authorName: "Felix",
      kind: "skill",
      title: "技能分享",
      body: "单行摘要",
      likesCount: 2,
      commentsCount: 1,
      likedByMe: false,
      heatScore: 1.2,
      createdAt: "2026-12-27T09:00:00Z",
    },
  ];

  assert.equal(buildPostExcerpt(posts[0].body), "第一行 第二行 内容");
  assert.equal(buildPostExcerpt("   \n  "), "");

  const comments = [
    { deviceId: "d2", authorName: "lang", createdAt: "2026-12-27T11:00:00Z" },
    { deviceId: "d1", authorName: "无限", createdAt: "2026-12-27T11:30:00Z" },
    { deviceId: "d3", authorName: "Felix", createdAt: "2026-12-27T12:00:00Z" },
    { deviceId: "d4", authorName: "Yuki", createdAt: "2026-12-27T12:10:00Z" },
    { deviceId: "d5", authorName: "Landy", createdAt: "2026-12-27T12:20:00Z" },
  ];
  assert.deepEqual(
    buildPostParticipants(posts[1], comments).map((p) => p.deviceId),
    ["d2", "d1", "d3", "d4"],
  );
  assert.equal(resolvePostLastActivity(posts[1], comments), "2026-12-27T12:20:00Z");
  assert.equal(resolvePostLastActivity(posts[0], []), "2026-12-27T10:00:00Z");

  // Latest sort respects recent comment activity bumping p2 above p1/p3.
  const latest = filterAndSortSocialPosts(posts, {
    kindFilter: "all",
    sort: "latest",
    lastActivityByPost: { p2: "2026-12-27T12:20:00Z" },
  });
  assert.deepEqual(latest.map((p) => p.id), ["p2", "p1", "p3"]);

  // Hot sort ranks by heatScore descending; kind filter narrows cleanly.
  const hot = filterAndSortSocialPosts(posts, { kindFilter: "all", sort: "hot" });
  assert.deepEqual(hot.map((p) => p.id), ["p2", "p3", "p1"]);

  const helpOnly = filterAndSortSocialPosts(posts, { kindFilter: "help", sort: "latest" });
  assert.deepEqual(helpOnly.map((p) => p.id), ["p2"]);

  // Avatar resolution prioritizes local profile for self and remote > member > friend for peers.
  const lookup = {
    myDeviceId: "d1",
    myAvatar: "data:image/webp;base64,AAA",
    friendAvatarByDeviceId: new Map([
      ["d2", "emoji:🐱"],
      ["d3", "mono:blue"],
    ]),
    memberAvatarByDeviceId: new Map([["d2", "data:image/png;base64,BBB"]]),
  };
  assert.equal(resolveSocialAvatar("d1", "emoji:🦊", lookup), "data:image/webp;base64,AAA");
  assert.equal(resolveSocialAvatar("d2", "emoji:🔥", lookup), "emoji:🔥");
  assert.equal(resolveSocialAvatar("d2", "", lookup), "data:image/png;base64,BBB");
  assert.equal(resolveSocialAvatar("d3", "", lookup), "mono:blue");
  assert.equal(resolveSocialAvatar("unknown", "", lookup), "");
});

test("scout excludes self from both lists in every locale and scope", () => {
  for (const locale of ["zh-CN", "en"] as const) {
    for (const circle of [null, { id: "rsi", name: "RSI" }]) {
      const prompt = buildCatScoutPrompt(circle, locale);
      for (const list of ["feed", "members"]) {
        const scope = circle ? " --circle rsi" : "";
        assert.ok(prompt.includes(`clowder social ${list} --exclude-self${scope}`));
      }
    }
  }
  assert.equal(resolveSocialHubTab("plaza", true), "plaza");
  assert.equal(resolveSocialHubTab("plaza", false), "chats");
  assert.equal(resolveSocialHubTab("friends", false), "friends");
  assert.equal(resolveSocialHubTab("me", false), "me");
});

test("resolveViewedChatTopicId fail-closes until chat canvas actually mounts", () => {
  const base = {
    activeTopicId: "tp-grp-1",
    mountedChatTopicId: null as string | null,
    secondaryView: "friends" as string | null,
    friendsSubTab: "chats" as const,
    creatingNewTopic: false,
    isActiveSocialChat: true,
  };
  // Cold lazy-chunk suspension: FriendsView not mounted yet -> must NOT mark read or suppress alerts.
  assert.equal(resolveViewedChatTopicId(base), null);
  // Stale mounted workspace topic while activeTopicId already switched to social chat -> still null.
  assert.equal(resolveViewedChatTopicId({ ...base, mountedChatTopicId: "tp-work-1" }), null);
  // Once social chat canvas actually mounts -> viewedTopicId activates.
  assert.equal(resolveViewedChatTopicId({ ...base, mountedChatTopicId: "tp-grp-1" }), "tp-grp-1");
  // Switching to Friends / Plaza / Me sub-tab immediately disables active chat viewing.
  for (const subTab of ["friends", "plaza", "me"] as const) {
    assert.equal(
      resolveViewedChatTopicId({ ...base, mountedChatTopicId: "tp-grp-1", friendsSubTab: subTab }),
      null,
    );
  }
  // Workspace chat requires matching mounted canvas and non-draft, non-social topic.
  assert.equal(
    resolveViewedChatTopicId({
      activeTopicId: "tp-work-1",
      mountedChatTopicId: "tp-work-1",
      secondaryView: null,
      friendsSubTab: "chats",
      creatingNewTopic: false,
      isActiveSocialChat: false,
    }),
    "tp-work-1",
  );
  assert.equal(
    resolveViewedChatTopicId({
      activeTopicId: "tp-work-1",
      mountedChatTopicId: "tp-work-1",
      secondaryView: null,
      friendsSubTab: "chats",
      creatingNewTopic: true,
      isActiveSocialChat: false,
    }),
    null,
  );
  assert.equal(
    resolveViewedChatTopicId({
      activeTopicId: "tp-work-1",
      mountedChatTopicId: "tp-work-1",
      secondaryView: "works",
      friendsSubTab: "chats",
      creatingNewTopic: false,
      isActiveSocialChat: false,
    }),
    null,
  );
});
