import assert from "node:assert/strict";
import test from "node:test";
import {
  defaultChangelogView,
  formatChangelogSummary,
  groupChangelogByCategory,
  hasStructuredChangelogItems,
  parseMarkdownChangelogItems,
  splitInlineCode,
  structuredReleasesFromEntries,
  structuredReleasesFromUpdateStatus,
} from "../src/lib/changelogView.ts";
import {
  closeUpdateModal,
  getAppUpdateState,
  openChangelogModal,
  openUpdateModal,
  resetAppUpdateForTest,
} from "../src/lib/appUpdate.ts";

test("defaultChangelogView defaults update modal to category and history modal to version", () => {
  assert.equal(defaultChangelogView("update"), "category");
  assert.equal(defaultChangelogView("history"), "version");
});

test("groupChangelogByCategory merges multi-version items in feature/improvement/fix order", () => {
  const releases = structuredReleasesFromEntries([
    {
      version: "2.0.27",
      date: "2026-12-19",
      items: [
        { category: "fix", text: "修复 A" },
        { category: "feature", text: "新功能 B" },
      ],
    },
    {
      version: "2.0.26",
      date: "2026-12-18",
      items: [
        { category: "feature", text: "新功能 C" },
        { category: "improvement", text: "改进 D" },
      ],
    },
  ]);

  assert.equal(hasStructuredChangelogItems(releases), true);
  const groups = groupChangelogByCategory(releases);
  assert.deepEqual(
    groups.map((g) => [g.key, g.label, g.items.length]),
    [
      ["feature", "新功能", 2],
      ["improvement", "改进", 1],
      ["fix", "修复", 1],
    ],
  );
  assert.deepEqual(
    groups[0].items.map((it) => `${it.text}@${it.tag}`),
    ["新功能 B@v2.0.27", "新功能 C@v2.0.26"],
  );
});

test("parseMarkdownChangelogItems parses structured markdown fallback and rejects freeform markdown", () => {
  const parsed = parseMarkdownChangelogItems(
    "### 新功能\n\n- 支持 `clowder handoff`\n\n### 修复\n\n- 修复崩溃",
  );
  assert.deepEqual(parsed, [
    { category: "feature", text: "支持 `clowder handoff`" },
    { category: "fix", text: "修复崩溃" },
  ]);

  const freeform = parseMarkdownChangelogItems(
    "### 新功能\n\n一段非列表正文说明\n\n- 条目",
  );
  assert.deepEqual(freeform, []);
});

test("structuredReleasesFromUpdateStatus prefers explicit items and falls back cleanly", () => {
  const releases = structuredReleasesFromUpdateStatus({
    managed: true,
    runtimeKind: "server",
    currentVersion: "v2.0.25",
    state: "available",
    available: true,
    latestVersion: "v2.0.27",
    canSelfUpdate: true,
    releases: [
      {
        tag: "v2.0.27",
        publishedAt: "2026-12-19T08:00:00Z",
        items: [{ category: "feature", text: "结构化条目" }],
        body: "### 修复\n- ignored when items exist",
      },
      {
        tag: "v2.0.26",
        publishedAt: "2026-12-18",
        body: "### 改进\n\n- Markdown 兜底条目",
      },
    ],
  });

  assert.equal(hasStructuredChangelogItems(releases), true);
  assert.equal(releases[0].date, "2026-12-19");
  assert.deepEqual(releases[0].items, [{ category: "feature", text: "结构化条目" }]);
  assert.deepEqual(releases[1].items, [{ category: "improvement", text: "Markdown 兜底条目" }]);
});

test("formatChangelogSummary formats single, multi-version, and truncated ranges", () => {
  assert.equal(
    formatChangelogSummary({
      totalReleases: 1,
      displayedReleases: 1,
      rangeStart: "2.0.27",
      rangeEnd: "2.0.27",
    }),
    "1 个版本 · v2.0.27",
  );
  assert.equal(
    formatChangelogSummary({
      totalReleases: 4,
      displayedReleases: 4,
      rangeStart: "2.0.24",
      rangeEnd: "2.0.27",
    }),
    "4 个版本 · v2.0.24 – v2.0.27",
  );
  assert.equal(
    formatChangelogSummary({
      totalReleases: 55,
      displayedReleases: 40,
      rangeStart: "2.0.1",
      rangeEnd: "2.0.27",
    }),
    "55 个版本 · 显示最新 40 个，v2.0.1 – v2.0.27",
  );
});

test("splitInlineCode splits inline backtick spans without losing surrounding text", () => {
  assert.deepEqual(splitInlineCode("新增 `clowder handoff` 与 `--then` 选项。"), [
    { text: "新增 ", code: false },
    { text: "clowder handoff", code: true },
    { text: " 与 ", code: false },
    { text: "--then", code: true },
    { text: " 选项。", code: false },
  ]);
});

test("openChangelogModal and openUpdateModal switch modalMode cleanly", () => {
  resetAppUpdateForTest();
  openChangelogModal();
  assert.equal(getAppUpdateState().modalOpen, true);
  assert.equal(getAppUpdateState().modalMode, "history");

  openUpdateModal();
  assert.equal(getAppUpdateState().modalOpen, true);
  assert.equal(getAppUpdateState().modalMode, "update");

  closeUpdateModal();
  assert.equal(getAppUpdateState().modalOpen, false);
  resetAppUpdateForTest();
});
