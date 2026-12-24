import { getActiveLocale, setActiveLocale } from "../src/lib/i18n.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../src/lib/api.ts";
import {
  agentName, buildMemoryProjectMap, errorText, findMemoryAgent, formatMemoryDateTime, isMemoryConfigDirty,
  isMemoryKind, MEMORY_KINDS, MEMORY_SCOPES, memoryDreamActionLabel, memoryDreamErrorNotice, memoryDreamErrorText,
  memoryDreamReasonLabel, memoryKindLabel, memoryProjectAlias,
  memoryScopeLabel, memorySummary, parsePositiveMinutes, readyMemoryAgents,
  findReadyMemoryAgent, toMemoryConfigDraft, withEditingMemoryItem,
} from "../src/lib/memoryViewUtils.ts";
test("memory keeps the seven kinds and three scopes", () => {
  assert.deepEqual(MEMORY_KINDS.map((item) => item.value), [
    "profile", "preference", "rule", "reference", "fact", "procedure", "episode",
  ]);
  assert.deepEqual(MEMORY_SCOPES.map((item) => item.value), ["global", "project", "agent"]);
  assert.equal(memoryKindLabel("preference"), "偏好");
  assert.equal(memoryKindLabel("custom"), "custom");
  assert.equal(memoryScopeLabel("agent"), "成员");
  assert.equal(isMemoryKind("rule"), true);
  assert.equal(isMemoryKind("unknown"), false);
});
test("memory boundary helpers match real input", () => {
  assert.equal(parsePositiveMinutes("30"), 30);
  for (const bad of [0, "-1", "1.5", ""]) assert.equal(parsePositiveMinutes(bad), null);
  assert.match(formatMemoryDateTime("2026-12-17T06:00:00Z"), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(formatMemoryDateTime(""), "");
  assert.equal(errorText(new Error("boom")), "boom");
  assert.equal(errorText("raw"), "raw");
  assert.equal(agentName({ id: "a1", name: "Cat", displayName: "小猫" } as never), "小猫");
  assert.equal(findMemoryAgent([{ id: "a1", name: "Cat" } as never], "missing"), undefined);
  assert.equal(findMemoryAgent([{ id: "a1", name: "Cat" } as never], "a1")?.name, "Cat");
});
test("memory settings draft tracks the four persisted fields", () => {
  const config = {
    enabled: true, dreamEnabled: false, dreamIntervalMinutes: 45, agentId: "a1",
  };
  const draft = toMemoryConfigDraft(config);
  assert.equal(draft.enabled, true);
  assert.equal(draft.dreamIntervalMinutes, "45");
  assert.equal(draft.agentId, "a1");
  assert.equal(isMemoryConfigDirty(draft, config), false);
  assert.equal(isMemoryConfigDirty({ ...draft, agentId: "a2" }, config), true);
  assert.equal(isMemoryConfigDirty({ ...draft, dreamEnabled: true }, config), true);
  assert.equal(isMemoryConfigDirty({ ...draft, dreamIntervalMinutes: "46" }, config), true);
  assert.deepEqual(toMemoryConfigDraft(undefined), {
    enabled: false, dreamEnabled: false, dreamIntervalMinutes: "60", agentId: "",
  });
  assert.equal(isMemoryConfigDirty(toMemoryConfigDraft(undefined), undefined), false);
});
test("editing memory item stays visible when search or scope filters it out", () => {
  const editing = {
    id: "item-2", text: "draft text", kind: "fact", scope: "global",
    projectId: "", agentId: "", updatedAt: "2026-12-17T06:00:00Z",
  };
  const listed = { ...editing, id: "item-1" };
  assert.deepEqual(withEditingMemoryItem([listed], editing), [editing, listed]);
  assert.deepEqual(withEditingMemoryItem([listed, editing], editing), [listed, editing]);
  assert.deepEqual(withEditingMemoryItem([listed], null), [listed]);
});
test("stored projects resolve both legacy id and new path owners for display", () => {
  const windowsProject = { id: "proj-win", name: "Windows 项目", path: "C:\\Work\\Repo" } as never;
  const posixProject = { id: "proj-posix", name: "POSIX 项目", path: "/Users/Me/Repo" } as never;
  const map = buildMemoryProjectMap([windowsProject, posixProject]);
  assert.equal(map.get("proj-win")?.name, "Windows 项目");
  assert.equal(map.get("C:\\Work\\Repo")?.name, "Windows 项目");
  assert.equal(map.get(memoryProjectAlias("C:\\Work\\Repo"))?.name, "Windows 项目");
  assert.equal(map.get("c:\\work\\repo")?.name, "Windows 项目");
  assert.equal(map.get("proj-posix")?.name, "POSIX 项目");
  assert.equal(map.get("/Users/Me/Repo")?.name, "POSIX 项目");
  assert.equal(map.get("/users/me/repo"), undefined);
  assert.equal(memoryProjectAlias("/Users/Me/Repo"), "");
});
test("memory member readiness uses shared agent readiness", () => {
  const agents = [
    { id: "ready", name: "Ready", displayName: "可用猫", available: true },
    { id: "disabled", name: "Disabled", displayName: "停用猫", available: false },
    { id: "unavailable", name: "Unavailable", displayName: "故障猫", available: true, runtimeUnavailable: true },
  ] as never[];
  assert.deepEqual(readyMemoryAgents(agents).map((a) => a.id), ["ready"]);
  assert.equal(findReadyMemoryAgent(agents, "unavailable"), undefined);
  assert.equal(findReadyMemoryAgent(agents, "ready")?.id, "ready");
  assert.equal(memorySummary({ enabled: false, dreamEnabled: true, agentId: "ready", dreamIntervalMinutes: 60 }, agents).state, "off");
  assert.equal(memorySummary(
    { enabled: true, dreamEnabled: false, dreamIntervalMinutes: 60, agentId: "unavailable" },
    agents,
  ).state, "unavailable");
  assert.equal(memorySummary(
    { enabled: true, dreamEnabled: false, dreamIntervalMinutes: 60, agentId: "ready" },
    agents,
  ).agent?.id, "ready");
});

test("memory labels follow locale changes after import", (t) => {
  const previous = getActiveLocale();
  t.after(() => setActiveLocale(previous));
  setActiveLocale("en");
  assert.equal(memoryKindLabel("preference"), "Preference");
  assert.equal(memoryScopeLabel("agent"), "Member");
  assert.equal(memorySummary(undefined, []).state, "loading");
  const busy = memoryDreamErrorNotice(new ApiError(409, "", "memory_dream_busy"));
  assert.equal(busy.kind, "busy");
  assert.match(busy.text, /^Consolidation is already running/i);
  assert.deepEqual(memoryDreamErrorNotice(new Error("offline")), {
    kind: "err", text: "Could not organize memories", detail: "offline",
  });
  assert.match(memoryDreamErrorText(new ApiError(409, "", "memory_dream_conflict")), /changes were kept/i);
  assert.match(memoryDreamErrorText(new ApiError(504, "memory consolidation timed out", "memory_dream_timeout")), /timed out/i);
  assert.match(memoryDreamErrorText(new ApiError(499, "request canceled", "request_canceled")), /canceled/i);
});

test("only a busy 409 is a neutral consolidation notice", () => {
  const busy = memoryDreamErrorNotice(new ApiError(409, "raw error", "memory_dream_busy"));
  assert.equal(busy.kind, "busy");
  assert.match(busy.text, /正在进行/);
  assert.doesNotMatch(busy.text, /整理失败|raw error/);
  for (const [err, expected] of [
    [new ApiError(409, "", "memory_dream_conflict"), /已保留新内容/],
    [new ApiError(409, "other"), /^other$/],
    [new ApiError(504, ""), /^整理超时/],
    [new ApiError(499, ""), /^整理已取消/],
    [new ApiError(500, "internal error", "memory_dream_busy"), /^internal error$/],
    [new Error("offline"), /^offline$/],
  ] as const) {
    const notice = memoryDreamErrorNotice(err);
    assert.equal(notice.kind, "err");
    assert.equal(notice.text, "整理失败");
    assert.match(notice.detail, expected);
  }
});

test("memoryDreamErrorText formats conflicts, timeout and cancel errors clearly in Chinese", () => {
  assert.match(memoryDreamErrorText(new ApiError(409, "", "memory_dream_conflict")), /已保留新内容/);
  assert.match(memoryDreamErrorText(new ApiError(504, "memory consolidation timed out", "memory_dream_timeout")), /整理超时/);
  assert.match(memoryDreamErrorText(new ApiError(499, "request canceled", "request_canceled")), /已取消/);
  assert.equal(memoryDreamErrorText(new ApiError(500, "internal error")), "internal error");
});

test("memoryDreamReasonLabel and memoryDreamActionLabel follow locale", (t) => {
  const previous = getActiveLocale();
  t.after(() => setActiveLocale(previous));
  setActiveLocale("zh-CN");
  assert.equal(memoryDreamReasonLabel("correction"), "写入时更新");
  assert.equal(memoryDreamReasonLabel("manual"), "手动整理");
  assert.equal(memoryDreamReasonLabel("idle"), "空闲整理");
  assert.equal(memoryDreamActionLabel("superseded"), "被新记忆替代");
  assert.equal(memoryDreamActionLabel("duplicate"), "与保留项重复");
  setActiveLocale("en");
  assert.equal(memoryDreamReasonLabel("correction"), "Updated on save");
  assert.equal(memoryDreamReasonLabel("manual"), "Manual organize");
  assert.equal(memoryDreamReasonLabel("idle"), "Idle organize");
  assert.equal(memoryDreamActionLabel("superseded"), "Superseded by newer memory");
  assert.equal(memoryDreamActionLabel("duplicate"), "Duplicate of kept memory");
});
