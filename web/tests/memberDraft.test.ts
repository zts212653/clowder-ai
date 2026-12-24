import assert from "node:assert/strict";
import test from "node:test";
import type { Agent } from "../src/lib/api.ts";
import {
  applyAgentOrder,
  buildMemberSyncSignature,
  buildMemberUpdatePayload,
  deriveMentionHandle,
  findDuplicateMemberName,
  hasMemberChanges,
  parseMemberAliases,
  pickUniqueMemberName,
  reorderAgentIds,
  resolveMemberDeleteError,
  resolvePostDeleteSelectedId,
  shouldRollbackFailedMemberDraft,
  supportsFast,
  type MemberDeleteErrorState,
} from "../src/lib/memberDraft.ts";

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: overrides.id ?? "claude",
    name: overrides.name ?? "宪宪",
    displayName: overrides.displayName ?? "宪宪",
    avatar: overrides.avatar ?? "",
    color: overrides.color ?? "#d97706",
    adapter: overrides.adapter ?? "claude",
    model: overrides.model ?? "",
    reasoningEffort: overrides.reasoningEffort ?? "",
    aliases: overrides.aliases ?? [],
    available: overrides.available ?? true,
    createdAt: overrides.createdAt ?? "2026-12-15T00:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-12-15T00:00:00Z",
  };
}

test("deriveMentionHandle and parseMemberAliases normalize whitespace and @ prefixes", () => {
  assert.equal(deriveMentionHandle("  Claude Code  "), "Claude-Code");
  assert.deepEqual(parseMemberAliases("@cc, 宪宝， @claude-helper  "), [
    "cc",
    "宪宝",
    "claude-helper",
  ]);
  assert.deepEqual(parseMemberAliases(" , ， "), []);
});

test("buildMemberUpdatePayload rejects empty name and falls back handle/displayName", () => {
  const empty = buildMemberUpdatePayload(
    makeAgent({ displayName: "   ", name: "  " }),
    "",
  );
  assert.deepEqual(empty, { ok: false, error: "请填写成员名称" });

  const fromDisplay = buildMemberUpdatePayload(
    makeAgent({ displayName: "  New Cat  ", name: "" }),
    "@cat1, cat2",
  );
  assert.equal(fromDisplay.ok, true);
  if (fromDisplay.ok) {
    assert.equal(fromDisplay.payload.displayName, "New Cat");
    assert.equal(fromDisplay.payload.name, "New-Cat");
    assert.deepEqual(fromDisplay.payload.aliases, ["cat1", "cat2"]);
  }

  const fromHandle = buildMemberUpdatePayload(
    makeAgent({ displayName: "  ", name: "codex-pro" }),
    "",
  );
  assert.equal(fromHandle.ok, true);
  if (fromHandle.ok) {
    assert.equal(fromHandle.payload.displayName, "codex-pro");
    assert.equal(fromHandle.payload.name, "codex-pro");
  }
});

test("hasMemberChanges ignores trailing alias separator noise and detects real edits", () => {
  const saved = makeAgent({ aliases: ["cc", "xian"] });
  const sameNormalized = buildMemberUpdatePayload(saved, "cc, xian, ");
  assert.equal(sameNormalized.ok, true);
  if (sameNormalized.ok) {
    assert.equal(hasMemberChanges(sameNormalized.payload, saved), false);
  }

  const modelChanged = buildMemberUpdatePayload(
    makeAgent({ ...saved, model: "claude-opus-4-6", reasoningEffort: "high" }),
    "cc, xian",
  );
  assert.equal(modelChanged.ok, true);
  if (modelChanged.ok) {
    assert.equal(hasMemberChanges(modelChanged.payload, saved), true);
  }

  const availabilityChanged = buildMemberUpdatePayload(
    makeAgent({ ...saved, available: false }),
    "cc, xian",
  );
  assert.equal(availabilityChanged.ok, true);
  if (availabilityChanged.ok) {
    assert.equal(hasMemberChanges(availabilityChanged.payload, saved), true);
  }
});

test("reorderAgentIds and applyAgentOrder move items cleanly and handle edge cases", () => {
  assert.deepEqual(reorderAgentIds(["a", "b", "c", "d"], 0, 2), ["b", "c", "a", "d"]);
  assert.deepEqual(reorderAgentIds(["a", "b", "c", "d"], 3, 1), ["a", "d", "b", "c"]);
  assert.deepEqual(reorderAgentIds(["a", "b", "c"], 1, 1), ["a", "b", "c"]);
  assert.deepEqual(reorderAgentIds(["a", "b", "c"], -1, 2), ["a", "b", "c"]);
  assert.deepEqual(reorderAgentIds(["a", "b", "c"], 0, 5), ["a", "b", "c"]);

  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.deepEqual(applyAgentOrder(items, null), items);
  assert.deepEqual(
    applyAgentOrder(items, ["c", "missing", "a"]).map((x) => x.id),
    ["c", "a", "b"],
  );
});

test("member speed persists independently, resets explicitly and clears on adapter change", () => {
  const saved = makeAgent({ adapter: "codex" });
  const fast = { ...saved, codexServiceTier: "priority" as const };
  const change = buildMemberUpdatePayload(fast, "", saved);
  assert.ok(change.ok && hasMemberChanges(change.payload, saved));
  assert.equal(change.payload.codexServiceTier, "priority");
  for (const draft of [saved, { ...fast, adapter: "claude" }]) {
    const reset = buildMemberUpdatePayload(draft, "", fast);
    assert.ok(reset.ok && hasMemberChanges(reset.payload, fast));
    assert.equal(reset.payload.codexServiceTier, "");
  }
});

test("missing model tier metadata is distinct from an explicit empty list", () => {
  assert.equal(supportsFast(null), undefined);
  assert.equal(supportsFast({ id: "m" }), undefined);
  assert.equal(supportsFast({ id: "m", serviceTiers: [] }), false);
  for (const tier of ["priority", "fast"]) {
    assert.equal(supportsFast({ id: "m", serviceTiers: [tier] }), true);
  }
});

test("findDuplicateMemberName and buildMemberUpdatePayload block duplicate names while allowing distinct prefixes", () => {
  const banban = makeAgent({ id: "antigravity", name: "斑斑", displayName: "斑斑", adapter: "antigravity" });
  const feng = makeAgent({ id: "fb14f044", name: "斑斑·丰", displayName: "斑斑·丰", customName: true, adapter: "antigravity" });
  const existing = [banban, feng];

  // Prefix-sharing distinct names are allowed.
  assert.equal(findDuplicateMemberName(feng, existing), null);

  // Exact duplicate displayName or handle (case-insensitive / @-stripped) is caught.
  assert.equal(
    findDuplicateMemberName({ id: "fb14f044", name: "斑斑", displayName: "斑斑" }, existing),
    "斑斑",
  );
  assert.equal(
    findDuplicateMemberName({ id: "new-cat", name: "@斑斑·丰", displayName: "其他名字" }, existing),
    "斑斑·丰",
  );

  // Renaming 斑斑·丰 to 斑斑 fails immediately in buildMemberUpdatePayload.
  const dupRes = buildMemberUpdatePayload(
    { ...feng, name: "斑斑", displayName: "斑斑" },
    "",
    feng,
    existing,
  );
  assert.equal(dupRes.ok, false);
  if (!dupRes.ok) {
    assert.match(dupRes.error, /斑斑/);
  }

  // Editing an unrelated field (model) on legacy duplicate data is not blocked.
  const legacyDupA = makeAgent({ id: "dup-a", name: "小黑", displayName: "小黑" });
  const legacyDupB = makeAgent({ id: "dup-b", name: "小黑", displayName: "小黑" });
  const modelEdit = buildMemberUpdatePayload(
    { ...legacyDupA, model: "claude-opus-4-6" },
    "",
    legacyDupA,
    [legacyDupA, legacyDupB],
  );
  assert.equal(modelEdit.ok, true);
});

test("pickUniqueMemberName skips taken names and fills numbering gaps cleanly", () => {
  const existing = [
    makeAgent({ id: "a1", name: "斑斑", displayName: "斑斑" }),
    makeAgent({ id: "a3", name: "斑斑-3", displayName: "斑斑 3" }),
  ];

  // Free base name uses base directly.
  assert.deepEqual(pickUniqueMemberName("砚砚", existing), {
    displayName: "砚砚",
    name: "砚砚",
    usedBase: true,
  });

  // Fills gap "斑斑 2" when "斑斑" and "斑斑 3" exist.
  assert.deepEqual(pickUniqueMemberName("斑斑", existing), {
    displayName: "斑斑 2",
    name: "斑斑-2",
    usedBase: false,
  });

  // Advances to "斑斑 4" once "斑斑 2" is also occupied.
  const withTwo = [
    ...existing,
    makeAgent({ id: "a2", name: "斑斑-2", displayName: "斑斑 2" }),
  ];
  assert.deepEqual(pickUniqueMemberName("斑斑", withTwo), {
    displayName: "斑斑 4",
    name: "斑斑-4",
    usedBase: false,
  });
});

test("member delete selection and error scoping ignore switched members", () => {
  const remaining = [{ id: "b" }, { id: "c" }];
  assert.equal(resolvePostDeleteSelectedId("a", "a", remaining), "b");
  assert.equal(resolvePostDeleteSelectedId("a", "a", []), "");
  assert.equal(resolvePostDeleteSelectedId("b", "a", remaining), null);

  const err: MemberDeleteErrorState = { agentId: "a", message: "boom" };
  assert.equal(resolveMemberDeleteError(err, "a"), "boom");
  assert.equal(resolveMemberDeleteError(err, "b"), "");
  assert.equal(resolveMemberDeleteError(null, "a"), "");
});

test("buildMemberUpdatePayload rejects pure-@ names and sync/rollback helpers track discrete vs text edits", () => {
  const pureAt = buildMemberUpdatePayload(
    makeAgent({ displayName: "@@@", name: "@@" }),
    "",
  );
  assert.equal(pureAt.ok, false);

  const saved = makeAgent({
    id: "devin",
    name: "丁丁",
    displayName: "丁丁",
    customName: false,
    adapter: "devin",
    aliases: ["dd"],
  });

  // Discrete control change (harness switch) rolls back on server failure.
  assert.equal(
    shouldRollbackFailedMemberDraft({ ...saved, adapter: "antigravity" }, "dd", saved),
    true,
  );
  // Text input edits (name / displayName / aliases) stay intact on failure so user can keep typing.
  assert.equal(
    shouldRollbackFailedMemberDraft({ ...saved, displayName: "斑斑" }, "dd", saved),
    false,
  );
  assert.equal(
    shouldRollbackFailedMemberDraft({ ...saved, name: "斑斑" }, "dd", saved),
    false,
  );
  assert.equal(
    shouldRollbackFailedMemberDraft(saved, "dd, new-alias", saved),
    false,
  );

  // Sync signature changes when adapter, model, customName, or aliases change.
  const baseSig = buildMemberSyncSignature(saved, "catcafe");
  assert.notEqual(buildMemberSyncSignature({ ...saved, adapter: "antigravity" }, "catcafe"), baseSig);
  assert.notEqual(buildMemberSyncSignature({ ...saved, customName: true }, "catcafe"), baseSig);
  assert.notEqual(buildMemberSyncSignature({ ...saved, model: "gpt-5" }, "catcafe"), baseSig);
  assert.notEqual(buildMemberSyncSignature({ ...saved, aliases: ["dd", "x"] }, "catcafe"), baseSig);
});
