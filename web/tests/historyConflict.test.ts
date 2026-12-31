import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_PROFILE_CAUTIONS_MAX,
  AGENT_PROFILE_MOMENTS_MAX,
  AGENT_PROFILE_PERSONALITY_MAX,
  AGENT_PROFILE_STRENGTHS_MAX,
  AGENT_PROFILE_SUMMARY_MAX,
  formatAgentProfilePromptPreview,
  hasAgentProfileContent,
  normalizeAgentProfile,
} from "../src/lib/agentProfile.ts";
import { ApiError, req } from "../src/lib/api/client.ts";
import {
  buildVisibleAgentsPatch,
  countRunes,
  createLatestRequestGuard,
  describeMemoryPatchTarget,
  describeProfilePatchTarget,
  formatMemorySnapshotPreview,
  formatProfileSnapshotText,
  formatSnapshotTimestamp,
  historyReasonText,
  parseMemoryConflict,
  parseProfileConflict,
  resolveConflictLabels,
  togglePinnedField,
} from "../src/lib/historyConflict.ts";

test("normalizeAgentProfile defaults autoUpdate, version and pinnedFields", () => {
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
    version: 0,
    pinnedFields: [],
  });
  assert.equal(hasAgentProfileContent(norm), false);
  assert.equal(hasAgentProfileContent({ personality: "熟了会接梗吐槽" }), true);
});

test("profile field rune limits match internal/store/types.go", () => {
  assert.equal(AGENT_PROFILE_SUMMARY_MAX, 40);
  assert.equal(AGENT_PROFILE_STRENGTHS_MAX, 160);
  assert.equal(AGENT_PROFILE_CAUTIONS_MAX, 160);
  assert.equal(AGENT_PROFILE_PERSONALITY_MAX, 120);
  assert.equal(AGENT_PROFILE_MOMENTS_MAX, 240);
});

test("formatAgentProfilePromptPreview aligns zh/en roster format and active-lead-only details", () => {
  const agent = { id: "codex", displayName: "砚砚", adapter: "codex", model: "gpt-6.3-astra", reasoningEffort: "low" };
  const emptyZh = formatAgentProfilePromptPreview(agent, normalizeAgentProfile(undefined), "zh-CN");
  assert.match(emptyZh, /^- `codex` \*\*砚砚\*\* · `codex × gpt-6\.3-astra \(low\)`\n（画像为空/);

  const profile = normalizeAgentProfile({
    summary: "审校把关手",
    strengths: "边界审查\n实验解读",
    cautions: "防过度设计",
    personality: "嘴硬心软",
    moments: "管额度叫猫粮",
  });
  const zh = formatAgentProfilePromptPreview(agent, profile, "zh-CN");
  assert.match(zh, /【仅注入给自己】[\s\S]*- 你的性格与口吻：嘴硬心软[\s\S]*  - 管额度叫猫粮/);
  assert.match(zh, /所有队友的名册[\s\S]*- `codex` \*\*砚砚\*\* · `codex × gpt-6\.3-astra \(low\)`｜审校把关手/);
  assert.match(zh, /【仅自己和有效话题统筹可见】无统筹话题或非统筹成员默认只看一句话分工.*clowder agent list[\s\S]*  - 擅长：边界审查 实验解读[\s\S]*  - 注意：防过度设计/);

  const en = formatAgentProfilePromptPreview({ ...agent, displayName: "Yan", reasoningEffort: "" }, profile, "en");
  assert.match(en, /\[Self-only\][\s\S]*- Your personality & tone: 嘴硬心软/);
  assert.match(en, /all teammates’ rosters[\s\S]*- `codex` \*\*Yan\*\* · `codex × gpt-6\.3-astra`｜审校把关手/);
  assert.match(en, /\[Self and active topic lead only\] Without an active lead \(or for non-leads\).*clowder agent list[\s\S]*  - Strengths: 边界审查 实验解读[\s\S]*  - Cautions: 防过度设计/);
});

test("createLatestRequestGuard discards stale responses and resets on key change", () => {
  const g = createLatestRequestGuard("a");
  const t1 = g.begin();
  const t2 = g.begin();
  assert.equal(g.isCurrent(t1), false);
  assert.equal(g.isCurrent(t2), true);
  g.reset("b");
  assert.equal(g.isCurrent(t2), false);
  const t3 = g.begin();
  assert.equal(g.isCurrent(t3), true);
});

test("togglePinnedField normalizes and toggles idempotently", () => {
  assert.deepEqual(togglePinnedField([], "Summary"), ["summary"]);
  assert.deepEqual(togglePinnedField(["summary", "moments"], "summary"), ["moments"]);
  assert.deepEqual(togglePinnedField(["summary"], "  "), ["summary"]);
});

test("buildVisibleAgentsPatch always includes expectedVersion", () => {
  assert.deepEqual(buildVisibleAgentsPatch(["*"], 7), { visibleAgents: ["*"], expectedVersion: 7 });
});

test("resolveConflictLabels and historyReasonText return clear zh/en strings", () => {
  assert.equal(resolveConflictLabels("patch", "zh-CN").keep, "采用最新版本");
  assert.equal(resolveConflictLabels("patch", "zh-CN").overwrite, "先存快照再保存我的修改");
  assert.equal(resolveConflictLabels("restore", "zh-CN").overwrite, "先存快照再恢复");
  assert.equal(resolveConflictLabels("restore", "en").overwrite, "Snapshot & restore");
  assert.equal(historyReasonText("manual", "zh-CN"), "手动编辑前快照");
  assert.equal(historyReasonText("auto", "zh-CN"), "系统自动更新前快照");
  assert.equal(historyReasonText("system", "en"), "Before automatic update");
  assert.equal(historyReasonText("before_restore", "en"), "Backup before restore");
});

test("describeProfilePatchTarget and describeMemoryPatchTarget distinguish clear and metadata patches", () => {
  assert.equal(describeProfilePatchTarget({ clear: true }, "fallback", "zh-CN"), "清空画像内容");
  assert.equal(describeProfilePatchTarget({ autoUpdate: false }, "fallback", "zh-CN"), "允许主猫自动更新：锁定");
  assert.equal(describeProfilePatchTarget({ pinnedFields: ["summary"] }, "fallback", "en"), "Pinned fields: summary");
  assert.equal(describeProfilePatchTarget({ summary: "x" }, "my edits", "en"), "my edits");

  assert.equal(describeMemoryPatchTarget({ pinned: true }, "fallback", "zh-CN"), "固定此记忆：开启");
  assert.equal(describeMemoryPatchTarget({ syncCli: false }, "fallback", "en"), "Sync to external CLIs: Off");
  assert.equal(describeMemoryPatchTarget({ content: "" }, "fallback", "zh-CN"), "清空记忆内容");
  assert.equal(describeMemoryPatchTarget({ content: "updated" }, "updated", "en"), "updated");
});

test("formatProfileSnapshotText and formatMemorySnapshotPreview handle populated and empty values", () => {
  assert.equal(
    formatProfileSnapshotText({ summary: "审校", strengths: "", cautions: "", personality: "严谨", moments: "" }, "zh-CN"),
    "分工: 审校\n性格: 严谨",
  );
  assert.equal(
    formatProfileSnapshotText({ summary: "", strengths: "", cautions: "", personality: "", moments: "" }, "en"),
    "(Empty)",
  );
  assert.equal(formatMemorySnapshotPreview({ content: "  偏好简短  " }, "zh-CN"), "偏好简短");
  assert.equal(formatMemorySnapshotPreview({ content: "   " }, "zh-CN"), "（空内容）");
});

test("parseProfileConflict and parseMemoryConflict only accept HTTP 409 with numeric currentVersion", () => {
  const err409 = new ApiError(409, "conflict", "version_conflict", undefined, undefined, {
    currentVersion: 5,
    currentProfile: { summary: "S", strengths: "", cautions: "", autoUpdate: true, sources: [] },
    currentContent: "最新记忆",
  });
  assert.deepEqual(parseProfileConflict(err409)?.currentVersion, 5);
  assert.equal(parseProfileConflict(err409)?.currentProfile?.summary, "S");
  assert.deepEqual(parseMemoryConflict(err409), { currentVersion: 5, currentContent: "最新记忆" });

  assert.equal(parseProfileConflict(new ApiError(500, "err", undefined, undefined, undefined, { currentVersion: 5 })), null);
  assert.equal(parseMemoryConflict(new ApiError(409, "bad", undefined, undefined, undefined, { currentVersion: "5" })), null);
  assert.equal(countRunes("猫咖🐾"), 3);
  assert.equal(formatSnapshotTimestamp(undefined), "—");
});

test("api req clears timeout timer immediately when caller AbortSignal aborts before fetch settles", async (t) => {
  let activeTimers = 0;
  const origSet = globalThis.setTimeout, origClear = globalThis.clearTimeout;
  t.mock.method(globalThis, "setTimeout", ((...a: Parameters<typeof setTimeout>) => { activeTimers += 1; return origSet(...a); }) as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((id?: ReturnType<typeof setTimeout>) => { if (id !== undefined) activeTimers -= 1; return origClear(id); }) as typeof clearTimeout);
  const pending = Promise.withResolvers<Response>();
  t.mock.method(globalThis, "fetch", () => pending.promise);

  const ac = new AbortController();
  const p = req("/api/v1/health", { timeoutMs: 15_000, signal: ac.signal }, "");
  assert.equal(activeTimers, 1);
  ac.abort(new DOMException("cancelled", "AbortError"));
  assert.equal(activeTimers, 0);
  pending.reject(ac.signal.reason);
  await assert.rejects(p);
});
