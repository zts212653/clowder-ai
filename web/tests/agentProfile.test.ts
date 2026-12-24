import assert from "node:assert/strict";
import { getActiveLocale, setActiveLocale } from "../src/lib/i18n.ts";
import test from "node:test";
import {
  formatAgentProfilePromptPreview,
  formatAgentProfileUpdatedAt,
  formatCompanionCadence,
  formatCompanionLastOrganized,
  hasAgentProfileContent,
  normalizeAgentProfile,
  resolveCompanionMainAgentName,
} from "../src/lib/agentProfile.ts";

test("normalizeAgentProfile defaults autoUpdate to true and empty fields", () => {
  const norm = normalizeAgentProfile(undefined);
  assert.deepEqual(norm, {
    summary: "",
    strengths: "",
    cautions: "",
    personality: "",
    moments: "",
    autoUpdate: true,
    sources: [],
    updatedAt: "",
  });
  assert.equal(hasAgentProfileContent(norm), false);
  assert.equal(hasAgentProfileContent({ personality: "熟了会接梗吐槽" }), true);
  assert.equal(hasAgentProfileContent({ moments: "管额度叫猫粮" }), true);
});

test("formatAgentProfilePromptPreview matches backend self and teammate injection format", () => {
  const emptyPreview = formatAgentProfilePromptPreview(
    { id: "devin", displayName: "丁丁", adapter: "devin", model: "" },
    normalizeAgentProfile(undefined),
  );
  assert.match(emptyPreview, /\| `devin` \| 丁丁 \| `devin` \|/);
  assert.match(emptyPreview, /画像为空/);

  const populated = formatAgentProfilePromptPreview(
    { id: "codex", displayName: "砚砚", adapter: "codex", model: "gpt-6.3-astra", reasoningEffort: "low" },
    {
      summary: "审校|把关手",
      strengths: "擅长边界审查\n实验解读",
      cautions: "防过度设计",
      personality: "嘴硬心软、熟了会接梗",
      moments: "管额度叫猫粮\n抓到边界 bug 最开心",
      autoUpdate: false,
      sources: ["PR #14"],
      updatedAt: "2026-12-19T00:00:00Z",
    },
  );
  assert.match(populated, /【仅注入给自己】/);
  assert.match(populated, /- 你的性格与口吻：嘴硬心软、熟了会接梗/);
  assert.match(populated, /  - 管额度叫猫粮/);
  assert.match(populated, /  - 抓到边界 bug 最开心/);
  assert.match(populated, /所有队友的名册/);
  assert.match(populated, /自己和话题统筹可见.*没有可调用的统筹.*clowder agent list/);
  assert.match(populated, /\| `codex` \| 砚砚 \| `codex × gpt-6\.3-astra \(low\)` \| 审校\\\|把关手 \|/);
  assert.match(populated, /- \*\*砚砚\*\*（`codex`）：/);
  assert.match(populated, /  - 擅长：擅长边界审查 实验解读/);
  assert.match(populated, /  - 注意：防过度设计/);
});

test("English preview separates private, roster and lead-only details even without private fields", (t) => {
  const locale = getActiveLocale();
  t.after(() => setActiveLocale(locale));
  setActiveLocale("en");
  const agent = { id: "rd", displayName: "RD", adapter: "codex", model: "" };
  const profile = { summary: "Coding", strengths: "Testing", cautions: "Review" };
  for (const personality of ["", "Friendly"]) {
    const text = formatAgentProfilePromptPreview(agent, normalizeAgentProfile({ ...profile, personality }));
    assert.equal(text.includes("[Self-only]"), Boolean(personality));
    assert.match(text, /all teammates.*rosters[\s\S]*Coding/);
    assert.match(text, /Self and topic lead.*no lead is available.*clowder agent list[\s\S]*Testing[\s\S]*Review/);
  }
});

test("formatAgentProfileUpdatedAt formats empty, invalid, same-day, yesterday, and older timestamps", () => {
  const now = new Date(2026, 11, 19, 17, 0, 0);
  const sameDay = new Date(2026, 11, 19, 16, 32, 0).toISOString();
  const yesterday = new Date(2026, 11, 18, 9, 5, 0).toISOString();
  const older = new Date(2026, 11, 10, 8, 4, 0).toISOString();

  assert.equal(formatAgentProfileUpdatedAt(undefined, "zh-CN", now), "暂无实证沉淀");
  assert.equal(formatAgentProfileUpdatedAt("invalid", "zh-CN", now), "暂无实证沉淀");
  assert.equal(formatAgentProfileUpdatedAt(sameDay, "zh-CN", now), "更新于 今天 16:32");
  assert.equal(formatAgentProfileUpdatedAt(yesterday, "zh-CN", now), "更新于 昨天 09:05");
  assert.equal(formatAgentProfileUpdatedAt(older, "zh-CN", now), "更新于 12-10 08:04");

  assert.equal(formatAgentProfileUpdatedAt(undefined, "en", now), "No observations yet");
  assert.equal(formatAgentProfileUpdatedAt(sameDay, "en", now), "Updated today 16:32");
  assert.equal(formatAgentProfileUpdatedAt(yesterday, "en", now), "Updated yesterday 09:05");
  assert.equal(formatAgentProfileUpdatedAt(older, "en", now), "Updated 12-10 08:04");
});

test("formatCompanionCadence formats hours and days in zh/en", () => {
  assert.equal(formatCompanionCadence(2, "zh-CN"), "每 2 小时");
  assert.equal(formatCompanionCadence(4, "zh-CN"), "每 4 小时");
  assert.equal(formatCompanionCadence(undefined, "zh-CN"), "每 4 小时");
  assert.equal(formatCompanionCadence(24, "zh-CN"), "每日 1 次");
  assert.equal(formatCompanionCadence(48, "zh-CN"), "每 2 天");

  assert.equal(formatCompanionCadence(2, "en"), "Every 2h");
  assert.equal(formatCompanionCadence(4, "en"), "Every 4h");
  assert.equal(formatCompanionCadence(24, "en"), "Daily");
  assert.equal(formatCompanionCadence(48, "en"), "Every 2d");
});

test("formatCompanionLastOrganized formats empty, invalid, same-day, yesterday, and older timestamps", () => {
  const now = new Date(2026, 11, 19, 17, 0, 0);
  const sameDay = new Date(2026, 11, 19, 16, 32, 0).toISOString();
  const yesterday = new Date(2026, 11, 18, 9, 5, 0).toISOString();
  const older = new Date(2026, 11, 10, 8, 4, 0).toISOString();

  assert.equal(formatCompanionLastOrganized(undefined, "zh-CN", now), "尚未整理");
  assert.equal(formatCompanionLastOrganized("invalid", "zh-CN", now), "尚未整理");
  assert.equal(formatCompanionLastOrganized(sameDay, "zh-CN", now), "上次 16:32");
  assert.equal(formatCompanionLastOrganized(yesterday, "zh-CN", now), "上次 昨天 09:05");
  assert.equal(formatCompanionLastOrganized(older, "zh-CN", now), "上次 12-10 08:04");

  assert.equal(formatCompanionLastOrganized(undefined, "en", now), "Not yet");
  assert.equal(formatCompanionLastOrganized("invalid", "en", now), "Not yet");
  assert.equal(formatCompanionLastOrganized(sameDay, "en", now), "Last 16:32");
  assert.equal(formatCompanionLastOrganized(yesterday, "en", now), "Last yesterday 09:05");
  assert.equal(formatCompanionLastOrganized(older, "en", now), "Last 12-10 08:04");
});

test("resolveCompanionMainAgentName resolves matching agent display name with fallback", () => {
  const list = [
    { id: "deepseek", displayName: "DeepSeek RD" },
    { id: "pi", displayName: "Pi PM" },
  ];
  assert.equal(resolveCompanionMainAgentName(list, "deepseek", "zh-CN"), "DeepSeek RD");
  assert.equal(resolveCompanionMainAgentName(list, "missing", "zh-CN"), "主猫");
  assert.equal(resolveCompanionMainAgentName(list, undefined, "en"), "Main Cat");
});
