import assert from "node:assert/strict";
import test from "node:test";
import {
  formatCompanionOrganizeError,
  isProactiveRoutingNote,
  parseProactiveRoutingNote,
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
    topicTitles: new Map([["11111111-2222-3333-4444-555555555555", "搬家话题"]]),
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
  for (const raw of [
    "proactive:11111111-2222-3333-4444-555555555555",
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
