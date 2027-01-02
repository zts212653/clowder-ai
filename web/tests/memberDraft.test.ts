import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Agent } from "../src/lib/api.ts";
import { withViteSSR } from "./_helpers.ts";
import {
  applyAgentOrder,
  buildMemberSyncSignature,
  buildMemberUpdatePayload,
  computeRouteQuotaHint,
  deriveMentionHandle,
  findDuplicateMemberName,
  getEffectiveAgentRoutes,
  hasMemberChanges,
  parseMemberAliases,
  pickNextDefaultRoute,
  pickUniqueMemberName,
  reorderAgentIds,
  resolveMemberDeleteError,
  resolvePostDeleteSelectedId,
  shouldRollbackFailedMemberDraft,
  supportsFast,
  withUpdatedAgentRoutes,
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
    accountId: overrides.accountId,
    model: overrides.model ?? "",
    reasoningEffort: overrides.reasoningEffort ?? "",
    codexServiceTier: overrides.codexServiceTier,
    claudeCacheTtl: overrides.claudeCacheTtl,
    routes: overrides.routes,
    routePolicy: overrides.routePolicy,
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

test("claude cache TTL persists per route, resets explicitly, clears on adapter change, and renders only for claude", async () => {
  const saved = makeAgent({ adapter: "claude" });
  const oneHour = { ...saved, claudeCacheTtl: "1h" as const };
  const change = buildMemberUpdatePayload(oneHour, "", saved);
  assert.ok(change.ok && hasMemberChanges(change.payload, saved));
  assert.equal(change.payload.claudeCacheTtl, "1h");
  assert.notEqual(buildMemberSyncSignature(oneHour, "catcafe"), buildMemberSyncSignature(saved, "catcafe"));

  for (const draft of [saved, { ...oneHour, adapter: "codex" }]) {
    const reset = buildMemberUpdatePayload(draft, "", oneHour);
    assert.ok(reset.ok && hasMemberChanges(reset.payload, oneHour));
    assert.equal(reset.payload.claudeCacheTtl, "");
  }

  const multi = withUpdatedAgentRoutes(saved, [
    { adapter: "claude", model: "claude-opus-4-6", claudeCacheTtl: "1h" },
    { adapter: "claude", model: "claude-sonnet-4-6", claudeCacheTtl: "5m" },
    { adapter: "codex", model: "gpt-5", claudeCacheTtl: "1h", codexServiceTier: "priority" },
  ]);
  assert.equal(multi.claudeCacheTtl, "1h");
  assert.deepEqual(
    multi.routes?.map((r) => [r.adapter, r.claudeCacheTtl, r.codexServiceTier]),
    [
      ["claude", "1h", ""],
      ["claude", "5m", ""],
      ["codex", "", "priority"],
    ],
  );

  await withViteSSR(async (vite) => {
    const { ModelPickerFooter } = await vite.ssrLoadModule("/src/components/settings/ModelPickerParts.tsx");
    const { MemberRuntimeCard } = await vite.ssrLoadModule("/src/components/settings/MemberRuntimeCard.tsx");
    const renderFooter = (adapter: string, cacheTtl: "" | "5m" | "1h" = "1h") =>
      renderToStaticMarkup(
        React.createElement(ModelPickerFooter, {
          adapter,
          currentTitle: "Opus",
          currentSub: "claude-opus-4-6",
          availableEfforts: ["low", "high"],
          reasoningEffort: "high",
          defaultEffortHint: "high",
          serviceTier: "",
          cacheTtl,
          onSelectEffort: () => {},
          onSelectTier: () => {},
          onSelectCacheTtl: () => {},
          onSelectAlternative: () => {},
          onRefresh: () => {},
          onClose: () => {},
        }),
      );

    const claudeHtml = renderFooter("claude", "1h");
    assert.match(claudeHtml, /缓存时长/);
    assert.match(claudeHtml, /跟随 CLI/);
    assert.match(claudeHtml, /5 分钟/);
    assert.match(claudeHtml, /1 小时/);
    assert.match(claudeHtml, /2× vs 1\.25×/);
    assert.doesNotMatch(renderFooter("codex", "1h"), /缓存时长/);
    assert.doesNotMatch(renderFooter("antigravity", "1h"), /缓存时长/);

    const renderCard = (draft: Agent) =>
      renderToStaticMarkup(
        React.createElement(MemberRuntimeCard, {
          draft,
          selectedAgent: draft,
          aliasesText: "",
          harnesses: [],
          installedHarnesses: [],
          missingHarnesses: [],
          accountsSnap: null,
          openPop: "none",
          setOpenPop: () => {},
          scanning: false,
          isComposingRef: { current: false },
          updateMemberDraft: () => {},
          flushPendingMemberSave: () => {},
          loadHarnesses: async () => true,
          onAgentsChanged: () => {},
          onOpenAccountsTab: () => {},
        }),
      );

    assert.match(renderCard(oneHour), /1h 缓存/);
    assert.match(renderCard({ ...saved, claudeCacheTtl: "5m" }), /5m 缓存/);
    assert.doesNotMatch(renderCard(saved), /(?:1h|5m) 缓存/);
  });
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

test("multi-route helpers sync primary route, pick spare accounts, compute bucket quota, and track payload diffs", () => {
  const saved = makeAgent({
    id: "agy",
    adapter: "antigravity",
    accountId: "agy-1",
    model: "claude-opus-5-5",
    reasoningEffort: "xhigh",
  });
  const baseRoutes = getEffectiveAgentRoutes(saved);
  assert.equal(baseRoutes.length, 1);
  assert.equal(baseRoutes[0].accountId, "agy-1");

  const snap = {
    adapters: [],
    autoSwitch: {},
    accounts: [
      {
        id: "agy-1",
        adapter: "antigravity",
        user: "u1",
        alias: "号1",
        authKind: "oauth",
        active: true,
        inPool: true,
        seenAt: "",
        updatedAt: "",
        quota: {
          windows: [
            { group: "Claude / GPT", name: "5h", usedPercent: 90, resetsAt: "2099-01-01T00:00:00Z" },
            { group: "Gemini", name: "5h", usedPercent: 25, resetsAt: "2099-01-01T00:00:00Z" },
          ],
        },
      },
      {
        id: "agy-2",
        adapter: "antigravity",
        user: "u2",
        alias: "号2",
        authKind: "oauth",
        active: false,
        inPool: true,
        seenAt: "",
        updatedAt: "",
      },
    ],
  };

  const nextRoute = pickNextDefaultRoute(baseRoutes, snap);
  assert.equal(nextRoute.accountId, "agy-2");
  assert.equal(nextRoute.model, "claude-opus-5-5");

  const multiDraft = withUpdatedAgentRoutes(saved, [nextRoute, baseRoutes[0]], "balance");
  assert.equal(multiDraft.accountId, "agy-2");
  assert.equal(multiDraft.routes?.length, 2);
  assert.equal(multiDraft.routePolicy, "balance");

  const built = buildMemberUpdatePayload(multiDraft, "", saved);
  assert.equal(built.ok, true);
  if (built.ok) {
    assert.equal(hasMemberChanges(built.payload, saved), true);
    assert.equal(built.payload.routes?.length, 2);
    assert.equal(built.payload.routePolicy, "balance");
  }

  // Shrinking back to 1 route still emits routes so backend collapses routes_json.
  const shrunk = withUpdatedAgentRoutes(multiDraft, [nextRoute], "priority");
  assert.equal(shrunk.routes, undefined);
  const shrunkBuilt = buildMemberUpdatePayload(shrunk, "", multiDraft);
  assert.equal(shrunkBuilt.ok, true);
  if (shrunkBuilt.ok) {
    assert.equal(shrunkBuilt.payload.routes?.length, 1);
    assert.equal(shrunkBuilt.payload.routePolicy, "priority");
    assert.equal(hasMemberChanges(shrunkBuilt.payload, multiDraft), true);
  }

  const L = (zh: string, _en: string) => zh;
  assert.deepEqual(
    computeRouteQuotaHint({ adapter: "antigravity", accountId: "agy-1", model: "claude-opus-5-5" }, snap, undefined, L),
    { text: "Claude 池 余 10%", tone: "warn" },
  );
  assert.deepEqual(
    computeRouteQuotaHint({ adapter: "antigravity", accountId: "agy-1", model: "gemini-4-neon" }, snap, undefined, L),
    { text: "Gemini 池 余 75%", tone: "muted" },
  );

  // Backend API provider key bindings use the "provkey:" prefix (not "prov:").
  const snapWithProv = {
    ...snap,
    providers: [
      {
        id: "or-1",
        name: "OpenRouter",
        baseUrl: "https://openrouter.ai/api/v1",
        protocol: "openai",
        keys: [
          {
            id: "k1",
            bindingId: "provkey:or-1:k1",
            alias: "主Key",
            maskedKey: "sk-***1",
            active: true,
            probe: { balance: "$18.40" },
          },
          {
            id: "k2",
            bindingId: "provkey:or-1:k2",
            alias: "失效Key",
            maskedKey: "sk-***2",
            active: false,
            probe: { invalid: true },
          },
        ],
      },
    ],
  };
  assert.deepEqual(
    computeRouteQuotaHint({ adapter: "pi", accountId: "provkey:or-1:k1", model: "openrouter/claude" }, snapWithProv, undefined, L),
    { text: "$18.40", tone: "muted" },
  );
  assert.deepEqual(
    computeRouteQuotaHint({ adapter: "pi", accountId: "provkey:or-1:k2", model: "openrouter/claude" }, snapWithProv, undefined, L),
    { text: "密钥失效", tone: "danger" },
  );
  assert.deepEqual(
    computeRouteQuotaHint({ adapter: "pi", accountId: "provkey:or-1:gone", model: "openrouter/claude" }, snapWithProv, undefined, L),
    { text: "绑定密钥已失效", tone: "danger" },
  );
  // Pre-resolved boundProvKey is reused directly without rescanning providers.
  assert.deepEqual(
    computeRouteQuotaHint(
      { adapter: "pi", accountId: "provkey:or-1:k1", model: "openrouter/claude" },
      snap,
      undefined,
      L,
      Date.now(),
      { boundProvKey: { invalid: false, quotaDetail: "$9.99" } },
    ),
    { text: "$9.99", tone: "muted" },
  );
});
