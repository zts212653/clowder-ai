import assert from "node:assert/strict";
import test from "node:test";
import {
  canTakeoverSkillVariant,
  collectFailedSkillAgents,
  filterDiscoveredSkillGroups,
  formatSkillSize,
  pruneAuthorizedTakeoverRetries,
  resolveAuthorizedTakeoverRetryAgents,
  safeSkillVariantAgents,
} from "../src/components/library/skillsDedupHelpers.ts";

test("safeSkillVariantAgents handles null and undefined gracefully", () => {
  assert.deepEqual(safeSkillVariantAgents(undefined), []);
  assert.deepEqual(safeSkillVariantAgents(null), []);
  assert.deepEqual(safeSkillVariantAgents({ agents: null as unknown as string[] }), []);
  assert.deepEqual(safeSkillVariantAgents({ agents: ["claude", "codex"] }), ["claude", "codex"]);
});

test("canTakeoverSkillVariant blocks zero selection, read-only library, incomplete compare, and busy", () => {
  const extGroup = { inLibrary: false, agents: ["claude", "codex"] };
  const okVar = { compareIncomplete: false, sameAsLibrary: false };
  assert.equal(canTakeoverSkillVariant(extGroup, okVar, ["claude"], false), true);
  assert.equal(canTakeoverSkillVariant(extGroup, okVar, [], false), false);
  assert.equal(canTakeoverSkillVariant(extGroup, okVar, ["unknown"], false), false);
  assert.equal(canTakeoverSkillVariant(extGroup, okVar, ["claude"], true), false);
  assert.equal(canTakeoverSkillVariant({ ...extGroup, inLibrary: true }, okVar, ["claude"], false), false);
  assert.equal(canTakeoverSkillVariant(extGroup, { compareIncomplete: true }, ["claude"], false), false);
  assert.equal(canTakeoverSkillVariant(extGroup, { sameAsLibrary: true }, ["claude"], false), false);
});

test("collectFailedSkillAgents matches skill item name and path", () => {
  const targets = [
    { id: "claude", name: "Claude Code", installed: true, canInstructions: true, canMcp: true, canSkills: true },
    { id: "codex", name: "Codex", installed: true, canInstructions: true, canMcp: true, canSkills: true },
  ];
  const problems = [
    { scope: "claude", kind: "skill", item: "demo-skill", error: "perm" },
    { scope: "codex", kind: "skill", path: "C:\\Users\\a\\.codex\\skills\\other-skill", error: "busy" },
    { scope: "codex", kind: "mcp", item: "demo-skill", error: "wrong kind" },
  ];
  assert.deepEqual([...collectFailedSkillAgents(problems, targets, "demo-skill")], ["claude"]);
  assert.deepEqual([...collectFailedSkillAgents(problems, targets, "other-skill")], ["codex"]);
  assert.deepEqual([...collectFailedSkillAgents(problems, targets, "demo-skill", ["codex"])], []);
});

test("formatSkillSize formats bytes cleanly", () => {
  assert.equal(formatSkillSize(0), "0 B");
  assert.equal(formatSkillSize(512), "512 B");
  assert.equal(formatSkillSize(2048), "2.0 KB");
  assert.equal(formatSkillSize(2 * 1024 * 1024), "2.0 MB");
});

test("filterDiscoveredSkillGroups filters by query and agent while excluding library diffs", () => {
  const groups = [
    { name: "visual-design", agents: ["claude", "codex"], variants: [{ id: "v1", agents: ["claude", "codex"], description: "UI layout rules", hasSkillMd: true, fileCount: 2, totalBytes: 120 }] },
    { name: "db-tools", agents: ["codex"], variants: [{ id: "v2", agents: ["codex"], description: "SQLite helper", hasSkillMd: true, fileCount: 1, totalBytes: 60 }] },
    { name: "in-lib-diff", inLibrary: true, agents: ["claude"], variants: [{ id: "v3", agents: ["claude"], description: "visual-design mirror", hasSkillMd: true, fileCount: 1, totalBytes: 40 }] },
  ];
  assert.deepEqual(filterDiscoveredSkillGroups(groups, "visual-design", "all").map((g) => g.name), ["visual-design"]);
  assert.deepEqual(filterDiscoveredSkillGroups(groups, "sqlite", "all").map((g) => g.name), ["db-tools"]);
  assert.deepEqual(filterDiscoveredSkillGroups(groups, "", "claude").map((g) => g.name), ["visual-design"]);
  assert.deepEqual(filterDiscoveredSkillGroups(groups, "", "codex").map((g) => g.name), ["visual-design", "db-tools"]);
});

test("resolveAuthorizedTakeoverRetryAgents only returns explicitly authorized failed agents", () => {
  const targets = [
    { id: "claude", name: "Claude Code", installed: true, canInstructions: true, canMcp: true, canSkills: true },
    { id: "codex", name: "Codex", installed: true, canInstructions: true, canMcp: true, canSkills: true },
    { id: "gemini", name: "Gemini", installed: true, canInstructions: true, canMcp: true, canSkills: true },
  ];
  const problems = [
    { scope: "codex", kind: "skill", code: "skill_unmanaged", item: "demo-skill", error: "locked" },
    { scope: "gemini", kind: "skill", code: "skill_unmanaged", item: "demo-skill", error: "plain conflict" },
  ];
  // ① 无授权记录的普通 skill_unmanaged 冲突返回空列表，不得触发接管
  assert.deepEqual(resolveAuthorizedTakeoverRetryAgents({}, problems, targets, "demo-skill"), []);
  // ② 有本次授权记录的失败端返回精准目标
  assert.deepEqual(
    resolveAuthorizedTakeoverRetryAgents({ "demo-skill": ["codex"] }, problems, targets, "demo-skill"),
    ["codex"],
  );
  // ③ 混合「已授权失败端 + 未授权普通冲突端」只返回已授权端
  assert.deepEqual(
    resolveAuthorizedTakeoverRetryAgents({ "demo-skill": ["codex", "claude"] }, problems, targets, "demo-skill"),
    ["codex"],
  );
});

test("pruneAuthorizedTakeoverRetries narrows and revokes stale authorizations", () => {
  const targets = [
    { id: "claude", name: "Claude Code", installed: true, canInstructions: true, canMcp: true, canSkills: true },
    { id: "codex", name: "Codex", installed: true, canInstructions: true, canMcp: true, canSkills: true },
  ];
  const skills = [
    { name: "demo-skill", agents: ["codex"], allAgents: false },
  ];
  const initial = { "demo-skill": ["codex", "claude"], "removed-skill": ["codex"] };
  const problems = [
    { scope: "codex", kind: "skill", code: "skill_unmanaged", item: "demo-skill", error: "locked" },
    { scope: "claude", kind: "skill", code: "skill_unmanaged", item: "demo-skill", error: "unassigned" },
  ];
  const narrowed = pruneAuthorizedTakeoverRetries(initial, skills, problems, targets);
  assert.deepEqual(narrowed, { "demo-skill": ["codex"] });
  // 无变更时保持原引用
  assert.equal(pruneAuthorizedTakeoverRetries(narrowed, skills, problems, targets), narrowed);
  // 冲突清零后自动撤销
  assert.deepEqual(pruneAuthorizedTakeoverRetries(narrowed, skills, [], targets), {});
  // 取消分发端后自动撤销
  assert.deepEqual(
    pruneAuthorizedTakeoverRetries(narrowed, [{ name: "demo-skill", agents: [], allAgents: false }], problems, targets),
    {},
  );
});
