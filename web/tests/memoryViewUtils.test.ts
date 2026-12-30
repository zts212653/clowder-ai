import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMemoryProjectMap,
  findReadyMemoryAgent,
  memoryDreamActionLabel,
  memoryProjectAlias,
  memoryScopeLabel,
  memorySummary,
  readyMemoryAgents,
} from "../src/lib/memoryViewUtils.ts";
import { makeAgent } from "./_helpers.ts";

test("dream action and scope labels cover merge, update, and cross-scope runs", () => {
  assert.notEqual(memoryDreamActionLabel("merge"), memoryDreamActionLabel("duplicate"));
  assert.notEqual(memoryDreamActionLabel("merged"), memoryDreamActionLabel("duplicate"));
  assert.notEqual(memoryDreamActionLabel("update"), memoryDreamActionLabel("duplicate"));
  assert.notEqual(memoryScopeLabel("all"), "all");
});

test("stored projects resolve both legacy id and OS-appropriate path casing", () => {
  const win = { id: "proj-win", name: "Windows 项目", path: "C:\\Work\\Repo" } as never;
  const posix = { id: "proj-posix", name: "POSIX 项目", path: "/Users/Me/Repo" } as never;
  const map = buildMemoryProjectMap([win, posix]);
  assert.equal(map.get("proj-win")?.name, "Windows 项目");
  assert.equal(map.get(memoryProjectAlias("C:\\Work\\Repo"))?.name, "Windows 项目");
  assert.equal(map.get("c:\\work\\repo")?.name, "Windows 项目");
  assert.equal(map.get("/Users/Me/Repo")?.name, "POSIX 项目");
  assert.equal(map.get("/users/me/repo"), undefined);
});

test("memory member readiness uses shared agent readiness", () => {
  const agents = [
    makeAgent({ id: "ready", displayName: "可用猫", available: true }),
    makeAgent({ id: "disabled", displayName: "停用猫", available: false }),
    makeAgent({ id: "unavailable", displayName: "故障猫", available: true, runtimeUnavailable: true }),
  ];
  assert.deepEqual(readyMemoryAgents(agents).map((a) => a.id), ["ready"]);
  assert.equal(findReadyMemoryAgent(agents, "unavailable"), undefined);
  assert.equal(findReadyMemoryAgent(agents, "ready")?.id, "ready");
  assert.equal(memorySummary({ enabled: false, dreamEnabled: true, agentId: "ready", dreamIntervalMinutes: 60 }, agents).state, "off");
  assert.equal(memorySummary({ enabled: true, dreamEnabled: false, agentId: "unavailable", dreamIntervalMinutes: 60 }, agents).state, "unavailable");
  assert.equal(memorySummary({ enabled: true, dreamEnabled: false, agentId: "ready", dreamIntervalMinutes: 60 }, agents).agent?.id, "ready");
});
