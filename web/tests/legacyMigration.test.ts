import { shouldShowSettingsLegacyMigration as show } from "../src/components/general/legacyMigrationVisibility.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildLegacySummaryLines } from "../src/ui/legacyMigrationSummary.ts";
import { classifyMarkdownHref, markdownUrlTransform } from "../src/lib/fileRef.ts";

const zh = (z: string, _e: string) => z;

test("buildLegacySummaryLines switches CTA only when no core/other data remains and optional items exist", () => {
  // Official-only legacy install (G drive shape: 0 cats, 0 providers, 0 rec, 22 optional, 41 skipped).
  const officialOnly = buildLegacySummaryLines(
    {
      cats: 0, providers: 0, skills: 0, skillsOptional: 20, skillsSkipped: 36,
      mcps: 0, mcpsOptional: 2, mcpsSkipped: 5, memories: 0, transcripts: 0,
    },
    zh,
  );
  assert.equal(officialOnly.isZeroRecommended, true);
  assert.equal(officialOnly.showReviewOptionsCTA, true);
  assert.match(officialOnly.secondary, /已过滤旧版专属项/);
  assert.match(officialOnly.secondary, /另有 22 项可选/);
  assert.match(officialOnly.secondary, /已跳过 41 项/);

  // Memories-only install with 0 optional and 0 skipped must NOT claim filtered built-ins or switch CTA.
  const memoriesOnly = buildLegacySummaryLines(
    {
      cats: 0, providers: 0, skills: 0, skillsOptional: 0, skillsSkipped: 0,
      mcps: 0, mcpsOptional: 0, mcpsSkipped: 0, memories: 12, transcripts: 0,
    },
    zh,
  );
  assert.equal(memoriesOnly.showReviewOptionsCTA, false);
  assert.doesNotMatch(memoriesOnly.secondary, /已过滤旧版专属项/);
  assert.match(memoriesOnly.secondary, /12 份记忆/);

  // Mixed install reports natural member wording ("6 位成员").
  const mixed = buildLegacySummaryLines(
    {
      cats: 6, providers: 2, skills: 1, skillsOptional: 20, skillsSkipped: 36,
      mcps: 1, mcpsOptional: 2, mcpsSkipped: 5, memories: 2, transcripts: 3,
    },
    zh,
  );
  assert.equal(mixed.showReviewOptionsCTA, false);
  assert.match(mixed.primary, /6 位成员/);
  assert.match(mixed.primary, /2 个服务商/);
  assert.match(mixed.primary, /推荐 1 个技能/);
  assert.match(mixed.primary, /推荐 1 个外部 MCP/);
});

test("classifyMarkdownHref and markdownUrlTransform support safe clowder://member links", () => {
  assert.equal(markdownUrlTransform("clowder://member/agent-123"), "clowder://member/agent-123");
  assert.deepEqual(classifyMarkdownHref("clowder://member/agent-123"), {
    kind: "member",
    memberId: "agent-123",
  });
  for (const bad of [
    "clowder://member/../etc/passwd",
    "clowder://member/",
    "clowder://member/agent-1?foo=bar",
    "clowder://member/agent%2F1",
    `clowder://member/${"a".repeat(130)}`,
  ]) {
    assert.equal(markdownUrlTransform(bad), "", `must reject ${bad}`);
    assert.notEqual(classifyMarkdownHref(bad).kind, "member", `must not classify ${bad} as member`);
  }
});

test("settings shows migration for data, history or explicit requests only", () => {
  const empty = { found: false, dismissed: false, activeSource: null, candidates: [] };
  assert.equal(show(undefined, false), false);
  assert.equal(show(empty, false), false);
  assert.equal(show({ ...empty, lastTopicId: " " }, false), false);
  assert.equal(show({ ...empty, found: true, dismissed: true }, false), true);
  assert.equal(show({ ...empty, lastTopicId: "previous" }, false), true);
  assert.equal(show(undefined, true), true);
  assert.equal(show(empty, true), true);
});
