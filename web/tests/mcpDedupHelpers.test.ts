import assert from "node:assert/strict";
import test from "node:test";
import {
  canTakeoverVariant,
  collectFailedMcpAgents,
  safeVariantAgents,
  summarizeBatchAddResults,
} from "../src/components/library/mcpDedupHelpers.ts";

test("safeVariantAgents handles null and undefined gracefully without throwing", () => {
  assert.deepEqual(safeVariantAgents(null), []);
  assert.deepEqual(safeVariantAgents(undefined), []);
  assert.deepEqual(safeVariantAgents({ agents: null as unknown as string[] }), []);
  assert.deepEqual(safeVariantAgents({ agents: ["claude", "codex"] }), ["claude", "codex"]);
});

test("canTakeoverVariant enforces zero-selection, read-only library, and incomplete-parse guards", () => {
  const extGroup = { inLibrary: false, agents: ["claude", "codex"] };
  const libGroup = { inLibrary: true, agents: ["claude"] };
  const cleanVar = { parseIncomplete: false, sameAsLibrary: false };
  const incVar = { parseIncomplete: true, sameAsLibrary: false };

  assert.equal(canTakeoverVariant(extGroup, cleanVar, ["claude"], false), true);
  assert.equal(canTakeoverVariant(extGroup, cleanVar, [], false), false);
  assert.equal(canTakeoverVariant(extGroup, cleanVar, ["gemini"], false), false);
  assert.equal(canTakeoverVariant(extGroup, incVar, ["claude"], false), false);
  assert.equal(canTakeoverVariant(libGroup, cleanVar, ["claude"], false), false);
  assert.equal(canTakeoverVariant(extGroup, cleanVar, ["claude"], true), false);
});

test("collectFailedMcpAgents matches both resource name and target config file path", () => {
  const targets = [
    {
      id: "codex",
      name: "Codex",
      installed: true,
      canInstructions: true,
      canMcp: true,
      canSkills: true,
      mcpPath: "C:\\Users\\Alice\\.codex\\config.toml",
    },
    {
      id: "claude",
      name: "Claude",
      installed: true,
      canInstructions: true,
      canMcp: true,
      canSkills: true,
      mcpPath: "/home/alice/.claude.json",
    },
  ];
  const problems = [
    {
      scope: "codex",
      kind: "mcp",
      item: "c:/users/alice/.codex/config.toml",
      error: "permission denied",
    },
    {
      scope: "claude",
      kind: "mcp",
      item: "clowder-browser",
      error: "backup failed",
    },
  ];

  const forBrowser = collectFailedMcpAgents(problems, targets, "clowder-browser", ["codex", "claude"]);
  assert.deepEqual([...forBrowser].sort(), ["claude", "codex"]);

  const forOther = collectFailedMcpAgents(problems, targets, "github", ["claude"]);
  assert.deepEqual([...forOther], []);
});

test("summarizeBatchAddResults never hides earlier failures behind later successes", () => {
  const mixed = summarizeBatchAddResults([
    { name: "clowder-browser", ok: false, error: "codex locked" },
    { name: "clowder-memory", ok: true },
  ]);
  assert.equal(mixed.kind, "err");
  assert.equal(mixed.okCount, 1);
  assert.equal(mixed.failed.length, 1);
  assert.match(mixed.detail, /clowder-browser: codex locked/);

  const ok = summarizeBatchAddResults([
    { name: "clowder-browser", ok: true },
    { name: "clowder-memory", ok: true },
  ]);
  assert.equal(ok.kind, "ok");
  assert.equal(ok.okCount, 2);
});
