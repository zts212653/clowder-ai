import assert from "node:assert/strict";
import test from "node:test";
import type { UsageQuotaCard } from "../src/lib/api.ts";
import {
  emptyQuotaBoardPrefs,
  isBalanceDuplicatedInWindows,
  partitionQuotaCards,
  quotaCardKey,
  reorderKeys,
  shortQuotaGroupName,
  sortQuotaWindows,
  toggleHiddenGroup,
} from "../src/lib/quotaBoard.ts";

const agyCards: UsageQuotaCard[] = [
  {
    provider: "agy",
    name: "Antigravity",
    accountId: "agy-1",
    account: "a@gmail.com",
    active: true,
    windows: [
      { name: "7 天", group: "Gemini Models", usedPercent: 14.8, spanSeconds: 604800 },
      { name: "5 小时", group: "Gemini Models", usedPercent: 44, spanSeconds: 18000 },
      { name: "7 天", group: "Claude and GPT models", usedPercent: 61.1, spanSeconds: 604800 },
      { name: "5 小时", group: "Claude and GPT models", usedPercent: 0, spanSeconds: 18000 },
    ],
  },
  {
    provider: "agy",
    name: "Antigravity",
    accountId: "agy-2",
    account: "b@gmail.com",
    active: false,
    windows: [
      { name: "5 小时", group: "Gemini Models", usedPercent: 0, spanSeconds: 18000 },
      { name: "7 天", group: "Gemini Models", usedPercent: 0, spanSeconds: 604800 },
      { name: "5 小时", group: "Claude and GPT models", usedPercent: 0, spanSeconds: 18000 },
      { name: "7 天", group: "Claude and GPT models", usedPercent: 99.5, spanSeconds: 604800 },
    ],
  },
];

const singleCards: UsageQuotaCard[] = [
  {
    provider: "codex",
    name: "Codex",
    accountId: "codex-1",
    windows: [{ name: "7 天", usedPercent: 17, spanSeconds: 604800 }],
  },
  {
    provider: "deepseek",
    name: "DeepSeek",
    accountId: "ds-1",
    balance: "¥212.36",
    windows: [{ name: "账户余额", usedPercent: 0, display: "¥212.36" }],
  },
  {
    provider: "opencode-go",
    name: "OpenCode Go",
    windows: [
      { name: "本月", usedPercent: 0, spanSeconds: 2592000 },
      { name: "5 小时", usedPercent: 0, spanSeconds: 18000 },
      { name: "7 天", usedPercent: 0, spanSeconds: 604800 },
    ],
  },
];

test("sortQuotaWindows orders short -> long natural spans (5h -> 1d -> 7d -> 30d)", () => {
  const sorted = sortQuotaWindows(singleCards[2].windows);
  assert.deepEqual(
    sorted.map((w) => w.name),
    ["5 小时", "7 天", "本月"],
  );
});

test("isBalanceDuplicatedInWindows detects duplicate DeepSeek balance rows", () => {
  assert.equal(isBalanceDuplicatedInWindows(singleCards[1]), true);
  assert.equal(isBalanceDuplicatedInWindows({ balance: "¥50", windows: [{ name: "7 天", usedPercent: 10 }] }), false);
});

test("partitionQuotaCards pools multi-account providers, enforces short->long columns, and detects hidden danger", () => {
  const prefs = {
    ...emptyQuotaBoardPrefs(),
    hiddenGroups: { agy: ["Claude and GPT models"] },
  };
  const { pools, singles } = partitionQuotaCards([...agyCards, ...singleCards], prefs);

  assert.equal(pools.length, 1);
  assert.equal(singles.length, 3);
  assert.deepEqual(
    pools[0].columns.map((c) => c.name),
    ["5 小时", "7 天"],
  );
  assert.equal(pools[0].hiddenDangerGroups.has("Claude and GPT models"), true);
  assert.equal(shortQuotaGroupName("Claude and GPT models"), "Claude & GPT");
  assert.equal(shortQuotaGroupName("Gemini Models"), "Gemini");
});

test("partitionQuotaCards supports temporary column sort and manual order", () => {
  const prefs = {
    ...emptyQuotaBoardPrefs(),
    poolOrders: { agy: ["agy-2", "agy-1"] },
    singleOrder: ["ds-1", "codex-1"],
  };
  const manual = partitionQuotaCards([...agyCards, ...singleCards], prefs);
  assert.deepEqual(manual.pools[0].cards.map(quotaCardKey), ["agy-2", "agy-1"]);
  assert.deepEqual(manual.singles.map(quotaCardKey), ["ds-1", "codex-1", "opencode-go:OpenCode Go"]);

  // Temporary sort by Gemini 7 天 puts agy-2 (0% used) before agy-1 (14.8% used),
  // and by Gemini 5 小时 puts agy-2 (0% used) before agy-1 (44% used).
  const sorted = partitionQuotaCards([...agyCards], emptyQuotaBoardPrefs(), { agy: "Gemini Models::7 天" });
  assert.deepEqual(sorted.pools[0].cards.map(quotaCardKey), ["agy-2", "agy-1"]);
});

test("toggleHiddenGroup always keeps at least one visible group and reorderKeys moves cleanly", () => {
  const groups = ["Gemini Models", "Claude and GPT models"];
  const h1 = toggleHiddenGroup(groups, [], "Claude and GPT models");
  assert.deepEqual(h1, ["Claude and GPT models"]);
  // Hiding the last remaining group is blocked.
  const h2 = toggleHiddenGroup(groups, h1, "Gemini Models");
  assert.deepEqual(h2, ["Claude and GPT models"]);
  // Toggling hidden group brings it back.
  const h3 = toggleHiddenGroup(groups, h2, "Claude and GPT models");
  assert.deepEqual(h3, []);

  assert.deepEqual(reorderKeys(["a", "b", "c"], "c", "a", true), ["c", "a", "b"]);
  assert.deepEqual(reorderKeys(["a", "b", "c"], "a", "b", false), ["b", "a", "c"]);
});
