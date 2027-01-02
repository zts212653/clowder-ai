import assert from "node:assert/strict";
import test from "node:test";
import {
  formatCompanionOrganizeError,
  isProactiveRoutingNote,
  parseProactiveRoutingNote,
  sortDoneLoops,
  visibleDoneLoopCount,
} from "../src/lib/companionDisplay.ts";

test("formatCompanionOrganizeError redacts secrets and handles empty errors", () => {
  const res = formatCompanionOrganizeError(
    "主猫未配置有效凭证，请前往「设置 → 成员」配置账号或切换已就绪主猫",
    "llm-deepseek: no API key (key=sk-testsecret12345678)",
  );
  assert.equal(
    res.message,
    "主猫未配置有效凭证，请前往「设置 → 成员」配置账号或切换已就绪主猫",
  );
  assert.match(res.diagnostic, /\[REDACTED\]/);
  assert.doesNotMatch(res.diagnostic, /sk-testsecret12345678/);
  assert.deepEqual(formatCompanionOrganizeError("   ", "ignored"), { message: "", diagnostic: "" });
});

test("parseProactiveRoutingNote resolves known loop/topic IDs and hides raw internal IDs", () => {
  const lookup = {
    loopTitles: new Map([["loop_d4a6e01f80ad", "搬家话题空转检查"]]),
    topicTitles: new Map([
      ["11111111-2222-3333-4444-555555555555", "搬家话题"],
      ["aabbcc1122", "短 ID 话题"],
    ]),
  };

  assert.equal(isProactiveRoutingNote("proactive"), true);
  assert.equal(isProactiveRoutingNote("proactive:头疼回访"), true);
  assert.equal(isProactiveRoutingNote("proactive_other"), false);

  assert.deepEqual(parseProactiveRoutingNote("proactive:loop_d4a6e01f80ad", lookup), {
    isProactive: true,
    cue: "搬家话题空转检查",
    plainNote: "",
  });
  assert.deepEqual(parseProactiveRoutingNote("proactive:loop_d4a6e01f80ad"), {
    isProactive: true,
    cue: "",
    plainNote: "",
  });
  assert.deepEqual(parseProactiveRoutingNote("proactive:clowder://loop/loop_d4a6e01f80ad", lookup), {
    isProactive: true,
    cue: "搬家话题空转检查",
    plainNote: "",
  });
  assert.deepEqual(parseProactiveRoutingNote("proactive:[搬家进度](clowder://loop/loop_missing)"), {
    isProactive: true,
    cue: "搬家进度",
    plainNote: "",
  });
  assert.deepEqual(parseProactiveRoutingNote("proactive:topic:11111111-2222-3333-4444-555555555555", lookup), {
    isProactive: true,
    cue: "搬家话题",
    plainNote: "",
  });
  assert.deepEqual(parseProactiveRoutingNote("proactive:aabbcc1122", lookup), {
    isProactive: true,
    cue: "短 ID 话题",
    plainNote: "",
  });
  for (const raw of [
    "proactive:11111111-2222-3333-4444-555555555555",
    "proactive:aabbcc1122",
    "proactive:mem_abcdef123456",
    "proactive",
  ]) {
    assert.deepEqual(parseProactiveRoutingNote(raw), { isProactive: true, cue: "", plainNote: "" });
  }
  assert.deepEqual(parseProactiveRoutingNote("无穷模式第 2 轮", lookup), {
    isProactive: false,
    cue: "",
    plainNote: "无穷模式第 2 轮",
  });
});

test("done loops use the latest update or creation time, preserving ties and the snapshot", () => {
  const loops = [
    { id: "unknown" },
    { id: "first", updatedAt: "2026-12-10T00:00:00Z" },
    { id: "recent", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-12-28T00:00:00Z" },
    { id: "second", createdAt: "2026-12-10T00:00:00Z" },
  ];
  const original = [...loops];
  assert.deepEqual(sortDoneLoops(loops).map((lp) => lp.id), ["recent", "first", "second", "unknown"]);
  assert.deepEqual(loops, original);
});

test("done loop pages include the focused record without exceeding the available history", () => {
  for (const [focus, total, expected] of [
    [-1, 103, 10], [3, 103, 10], [10, 103, 11],
    [72, 103, 73], [150, 103, 103], [-1, 3, 3],
  ] as const) {
    assert.equal(visibleDoneLoopCount(10, focus, total), expected);
  }
});
