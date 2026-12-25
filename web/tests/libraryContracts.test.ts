import assert from "node:assert/strict";
import test from "node:test";
import type { LibraryInstrSet, LibraryMCPServer, LibraryProject } from "../src/lib/api.ts";
import {
  getInstrSetDraft,
  getProjectInstrDraft,
  reconcileInstrOverrides,
  reconcileProjectInstrOverrides,
  updateInstrOverride,
  updateProjectInstrOverride,
} from "../src/components/library/libraryDrafts.ts";
import {
  buildMcpFormState,
  formatKVLines,
  hasNonLosslessKV,
  parseKVLinesStrict,
  resolveMcpServerPayload,
} from "../src/components/library/mcpFormSerializer.ts";
import {
  pruneAuthorizedTakeoverRetries,
  resolveAuthorizedTakeoverRetryAgents,
} from "../src/components/library/skillsDedupHelpers.ts";

function sampleStdioServer(): LibraryMCPServer {
  const env: Record<string, string> = {};
  Object.defineProperty(env, "PRIVATE_KEY", { value: "line1\nline2", enumerable: true, writable: true, configurable: true });
  Object.defineProperty(env, "DB_PASS", { value: " abc ", enumerable: true, writable: true, configurable: true });
  Object.defineProperty(env, "EMPTY_VAL", { value: "", enumerable: true, writable: true, configurable: true });
  Object.defineProperty(env, "#X-Key", { value: "hash-val", enumerable: true, writable: true, configurable: true });
  Object.defineProperty(env, "__proto__", { value: "proto-val", enumerable: true, writable: true, configurable: true });
  return {
    name: "sample-stdio",
    pluginId: "plugin-abc",
    transport: "stdio",
    command: "npx",
    args: ["--label", "", "--next"],
    env,
    agents: ["claude", "codex"],
    allAgents: false,
    startupTimeout: 15,
    callTimeout: 45,
    local: true,
    disabled: false,
    pausedAgents: ["dsh"],
    note: "original note",
    routeMode: "direct",
  };
}

test("MCP serializer preserves untouched multiline secrets, special keys, empty args, and hidden fields losslessly", () => {
  const existing = sampleStdioServer();
  assert.equal(hasNonLosslessKV(existing.env), true);

  const resolved = resolveMcpServerPayload(
    { ...buildMcpFormState("edit", existing), note: "updated note" },
    existing,
    { note: true },
  );
  assert.equal(resolved.ok, true);
  assert.deepEqual(resolved.payload, { ...existing, note: "updated note" });
  assert.equal(Object.getOwnPropertyDescriptor(resolved.payload.env!, "__proto__")?.value, "proto-val");
  assert.equal(resolved.payload.env!["#X-Key"], "hash-val");
  assert.notEqual(resolved.payload.env, existing.env);

  // Switching transport clears fields from the previous transport family while preserving timeouts/routeMode.
  const switched = resolveMcpServerPayload(
    { ...buildMcpFormState("edit", existing), transport: "http", url: "https://example.com/mcp", headersText: "X-Token= keep-space " },
    existing,
    { transport: true, url: true, headers: true },
  );
  assert.equal(switched.ok, true);
  assert.equal(switched.payload.transport, "http");
  assert.deepEqual(switched.payload.headers, { "X-Token": " keep-space " });
  assert.equal(switched.payload.command, undefined);
  assert.equal(switched.payload.env, undefined);
  assert.equal(switched.payload.routeMode, "direct");
});

test("parseKVLinesStrict protects prototype own properties and rejects malformed/ambiguous/duplicate keys", () => {
  const ok = parseKVLinesStrict(
    "\n# comment\nDB_PASS= abc \r\nTOKEN=a=b=c\r\nEMPTY=\r\n__proto__=proto-v\r\nconstructor=ctor-v\n",
    "环境变量",
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.value.DB_PASS, " abc ");
  assert.equal(ok.value.TOKEN, "a=b=c");
  assert.equal(Object.prototype.hasOwnProperty.call(ok.value, "__proto__"), true);
  assert.equal(Object.getOwnPropertyDescriptor(ok.value, "__proto__")?.value, "proto-v");
  assert.equal(Object.prototype.hasOwnProperty.call(ok.value, "constructor"), true);
  assert.deepEqual(parseKVLinesStrict(formatKVLines(ok.value), "环境变量"), ok);

  const badCases: Array<[string, number]> = [
    ["PRIVATE_KEY=line1\nline2", 2],
    ["A=1\n#X-Key=val", 2],
    ["=value", 1],
    [" KEY=value", 1],
    ["KEY =value", 1],
    ["DUP=1\nOTHER=2\nDUP=3", 3],
  ];
  for (const [input, line] of badCases) {
    const res = parseKVLinesStrict(input, "环境变量");
    assert.equal(res.ok, false, input);
    assert.equal(res.line, line, input);
  }

  // Invalid KV blocks payload creation in create/edit modes.
  const blocked = resolveMcpServerPayload({
    ...buildMcpFormState("new"),
    name: "new-srv",
    command: "npx",
    envText: "PRIVATE_KEY=line1\nline2",
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.field, "env");
  assert.equal(blocked.line, 2);
});

test("ADR-010 unmanaged skill takeover requires explicit authorization and prunes stale grants", () => {
  const targets = ["claude", "codex", "gemini"].map((id) => ({
    id,
    name: id,
    installed: true,
    canInstructions: true,
    canMcp: true,
    canSkills: true,
  }));
  const problems = [
    { scope: "codex", kind: "skill", code: "skill_unmanaged", item: "demo-skill", error: "locked" },
    { scope: "gemini", kind: "skill", code: "skill_unmanaged", item: "demo-skill", error: "plain conflict" },
  ];

  // Unmanaged conflicts without explicit authorization never trigger takeover.
  assert.deepEqual(resolveAuthorizedTakeoverRetryAgents({}, problems, targets, "demo-skill"), []);
  assert.deepEqual(resolveAuthorizedTakeoverRetryAgents({ "demo-skill": ["codex", "claude"] }, problems, targets, "demo-skill"), ["codex"]);

  // Stale grants narrow to active assigned conflicts and revoke when conflicts clear or agents unassign.
  const skills = [{ name: "demo-skill", agents: ["codex"], allAgents: false }];
  const narrowed = pruneAuthorizedTakeoverRetries(
    { "demo-skill": ["codex", "claude"], "removed-skill": ["codex"] },
    skills,
    [...problems, { scope: "claude", kind: "skill", code: "skill_unmanaged", item: "demo-skill", error: "unassigned" }],
    targets,
  );
  assert.deepEqual(narrowed, { "demo-skill": ["codex"] });
  assert.deepEqual(pruneAuthorizedTakeoverRetries(narrowed, skills, [], targets), {});
  assert.deepEqual(
    pruneAuthorizedTakeoverRetries(narrowed, [{ name: "demo-skill", agents: [], allAgents: false }], problems, targets),
    {},
  );
});

test("libraryDrafts preserves active edits across SWR refresh and prunes deleted/matching entries", () => {
  const mk = (id: string, text: string): LibraryInstrSet => ({
    id,
    name: id,
    on: true,
    agents: [],
    picked: false,
    text,
    lines: 1,
    builtin: false,
  });
  const v1 = [mk("default", "v1"), mk("style", "old")];
  let overrides = updateInstrOverride({}, v1[0], { name: v1[0].name, text: "edited" });
  overrides = updateInstrOverride(overrides, v1[1], { name: v1[1].name, text: "sync-target" });

  // SWR refresh keeps dirty edit, auto-clears override that now matches server, and prunes deleted sets.
  const v2 = [mk("default", "v2-server"), mk("style", "sync-target")];
  overrides = reconcileInstrOverrides(overrides, v2);
  assert.equal(getInstrSetDraft(v2[0], overrides).text, "edited");
  assert.equal(overrides.style, undefined);
  overrides = reconcileInstrOverrides(overrides, [v2[1]]);
  assert.equal(overrides.default, undefined);

  // Project instructions follow the same SWR dirty-edit preservation and deleted-project pruning.
  const mkProj = (dir: string, instr: string): LibraryProject => ({
    dir,
    name: dir,
    inGit: true,
    exists: true,
    instr,
    instrAgents: ["codex"],
    skills: {},
    servers: {},
  });
  const p1 = [mkProj("/a", "v1"), mkProj("/b", "old")];
  let pOv = updateProjectInstrOverride({}, p1[0], "user-edit");
  pOv = updateProjectInstrOverride(pOv, p1[1], "match-server");
  const p2 = [mkProj("/a", "v2-server"), mkProj("/b", "match-server")];
  pOv = reconcileProjectInstrOverrides(pOv, p2);
  assert.equal(getProjectInstrDraft(p2[0], pOv), "user-edit");
  assert.equal(pOv["/b"], undefined);
  pOv = reconcileProjectInstrOverrides(pOv, [p2[1]]);
  assert.equal(pOv["/a"], undefined);
});
