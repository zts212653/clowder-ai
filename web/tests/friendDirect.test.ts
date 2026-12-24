import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, FriendView } from "../src/lib/api.ts";
import { tokenizeComposerHighlights } from "../src/lib/composerHighlight.ts";
import {
  buildFriendDirectTargets,
  clearFriendTargetsInDraft,
  extractFriendDeviceIdFromTopic,
  inspectFriendDirectDraft,
  toggleFriendTargetInDraft,
} from "../src/lib/friendDirect.ts";

const localAgents: Agent[] = [
  {
    id: "banban",
    name: "斑斑",
    displayName: "斑斑",
    avatar: "",
    color: "#2383e2",
    adapter: "antigravity",
    model: "gemini-4-neon",
    reasoningEffort: "high",
    aliases: ["ban"],
    available: true,
    createdAt: "",
    updatedAt: "",
  },
  {
    id: "yanyan",
    name: "砚砚",
    displayName: "砚砚",
    avatar: "",
    color: "#0f7b6c",
    adapter: "codex",
    model: "gpt-6.3-astra",
    reasoningEffort: "high",
    aliases: [],
    available: true,
    createdAt: "",
    updatedAt: "",
  },
];

function makeFriend(overrides: Partial<FriendView> = {}): FriendView {
  return {
    deviceId: "dev-azhe",
    friendId: "AZHE-1234",
    fingerprint: "fp",
    name: "阿哲",
    lanAddrs: [],
    manualLanAddrs: [],
    cats: [
      { id: "meiqiu", name: "煤球", role: "代码审查", color: "#475569", isDefault: false },
      { id: "xiaoju", name: "小橘", role: "日常接待", color: "#d97724", isDefault: true },
    ],
    status: "lan",
    latencyMs: 18,
    addedAt: "2026-12-22T00:00:00Z",
    ...overrides,
  };
}

test("extractFriendDeviceIdFromTopic parses canonical and legacy friend topic keys", () => {
  assert.equal(extractFriendDeviceIdFromTopic({ externalKey: "clowder:friend:dev-azhe" }), "dev-azhe");
  assert.equal(extractFriendDeviceIdFromTopic({ externalKey: "friend:dev-azhe" }), "dev-azhe");
  assert.equal(extractFriendDeviceIdFromTopic({ externalKey: "clowder:companion:daily" }), "");
  assert.equal(extractFriendDeviceIdFromTopic(null), "");
});

test("buildFriendDirectTargets orders default cat first and falls back when unsynced", () => {
  const targets = buildFriendDirectTargets(makeFriend());
  assert.equal(targets.length, 2);
  assert.equal(targets[0].catName, "小橘");
  assert.equal(targets[0].handle, "阿哲·小橘");
  assert.equal(targets[0].catQuery, "");
  assert.equal(targets[1].catName, "煤球");
  assert.equal(targets[1].catQuery, "meiqiu");

  const unsynced = buildFriendDirectTargets(makeFriend({ cats: [] }));
  assert.equal(unsynced.length, 1);
  assert.equal(unsynced[0].handle, "阿哲");
  assert.equal(unsynced[0].isDefault, true);
  assert.equal(unsynced[0].catQuery, "");
});

test("inspectFriendDirectDraft activates only when remote cat is mentioned without local mention", () => {
  const targets = buildFriendDirectTargets(makeFriend());

  // Pure remote direct-send strips leading @token cleanly.
  const direct = inspectFriendDirectDraft("@阿哲·小橘 帮我查下 8080 端口", targets, localAgents);
  assert.equal(direct.isDirect, true);
  assert.equal(direct.target?.handle, "阿哲·小橘");
  assert.equal(direct.outboundText, "帮我查下 8080 端口");
  assert.equal(direct.hasLocalMention, false);

  // Co-mentioning a local cat falls back to local conversation (not direct-send).
  const mixed = inspectFriendDirectDraft("@斑斑 帮我把配置发给 @阿哲·小橘", targets, localAgents);
  assert.equal(mixed.isDirect, false);
  assert.equal(mixed.target, null);
  assert.equal(mixed.hasLocalMention, true);

  // Mentioning @all also keeps it local.
  const withAll = inspectFriendDirectDraft("@all 请参考 @阿哲·小橘 的回复", targets, localAgents);
  assert.equal(withAll.isDirect, false);
  assert.equal(withAll.hasLocalMention, true);

  // Code span / URL / email must not trigger direct-send.
  const inCode = inspectFriendDirectDraft("说明里写了 `@阿哲·小橘` 示例", targets, localAgents);
  assert.equal(inCode.isDirect, false);

  // Token-only draft produces empty outboundText so Composer disables send.
  const emptyBody = inspectFriendDirectDraft("@阿哲·小橘   ", targets, localAgents);
  assert.equal(emptyBody.isDirect, true);
  assert.equal(emptyBody.outboundText, "");
});

test("same-named remote cat does not collide with local cat when using friend-qualified handle", () => {
  const sameNameFriend = makeFriend({
    cats: [{ id: "remote-banban", name: "斑斑", isDefault: true }],
  });
  const targets = buildFriendDirectTargets(sameNameFriend);
  assert.equal(targets[0].handle, "阿哲·斑斑");

  const direct = inspectFriendDirectDraft("@阿哲·斑斑 你好", targets, localAgents);
  assert.equal(direct.isDirect, true);
  assert.equal(direct.target?.id, "remote-banban");

  const localOnly = inspectFriendDirectDraft("@斑斑 你好", targets, localAgents);
  assert.equal(localOnly.isDirect, false);
});

test("toggleFriendTargetInDraft and clearFriendTargetsInDraft swap cleanly without stacking", () => {
  const targets = buildFriendDirectTargets(makeFriend());
  const [xiaoju, meiqiu] = targets;

  const added = toggleFriendTargetInDraft("帮我看下日志", xiaoju, targets);
  assert.equal(added, "@阿哲·小橘 帮我看下日志");

  const switched = toggleFriendTargetInDraft(added, meiqiu, targets);
  assert.equal(switched, "@阿哲·煤球 帮我看下日志");

  const removed = toggleFriendTargetInDraft(switched, meiqiu, targets);
  assert.equal(removed, "帮我看下日志");

  assert.equal(clearFriendTargetsInDraft("@阿哲·小橘 测试内容", targets), "测试内容");
});

test("tokenizeComposerHighlights produces atomic friend chip alongside local mention chips", () => {
  const targets = buildFriendDirectTargets(makeFriend());
  const segs = tokenizeComposerHighlights("@阿哲·小橘 查下状态", localAgents, [], undefined, [], undefined, undefined, targets);
  const friendChip = segs.find((s) => s.kind === "friend");
  assert.ok(friendChip, "expected friend chip segment");
  assert.equal(friendChip.isChip, true);
  assert.equal(friendChip.text, "@阿哲·小橘");
  assert.equal(friendChip.friendTarget?.displayLabel, "阿哲 · 小橘");
});
