import assert from "node:assert/strict";
import test from "node:test";
import type { CommunityCircle, SocialStateView } from "../src/lib/api.ts";
import {
  dedupeSocialTagsAgainstCircles,
  prefetchSocialState,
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
