import assert from "node:assert/strict";
import test from "node:test";
import {
  resetGlobalEventsForTest,
  subscribeGlobalEvents,
  type CommunityCircle,
  type CommunityProfileInput,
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
  resolveSeedCircles,
  SOCIAL_LIMITS,
  validateProfileInput,
} from "../src/lib/socialPlaza.ts";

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

test("isSocialPlazaAvailable enforces !remoteMode and socialState.enabled", () => {
  assert.equal(isSocialPlazaAvailable(false, makeSocialState(true)), true);
  assert.equal(isSocialPlazaAvailable(true, makeSocialState(true)), false);
  assert.equal(isSocialPlazaAvailable(false, makeSocialState(false)), false);
  assert.equal(isSocialPlazaAvailable(false, null), false);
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
