import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_SELECT_SEARCH_THRESHOLD,
  computeSelectPopoverPosition,
  filterSelectOptions,
  findInitialHighlightIndex,
  resolveSelectedOption,
  shouldShowSelectSearch,
  stepEnabledOptionIndex,
  type SelectOption,
} from "../src/lib/selectField.ts";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

function walkTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsxFiles(full));
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out.sort();
}

test("shouldShowSelectSearch auto-enables at threshold and honors explicit overrides", () => {
  assert.equal(shouldShowSelectSearch(DEFAULT_SELECT_SEARCH_THRESHOLD - 1), false);
  assert.equal(shouldShowSelectSearch(DEFAULT_SELECT_SEARCH_THRESHOLD), true);
  assert.equal(shouldShowSelectSearch(3, true), true);
  assert.equal(shouldShowSelectSearch(20, false), false);
});

test("filterSelectOptions matches label, sub, keywords, and value case-insensitively", () => {
  const opts: SelectOption[] = [
    { value: "stdio", label: "stdio", sub: "本地命令" },
    { value: "http", label: "http", sub: "Streamable HTTP" },
    { value: "sse", label: "sse", sub: "SSE", keywords: "legacy" },
  ];
  assert.equal(filterSelectOptions(opts, "").length, 3);
  assert.deepEqual(
    filterSelectOptions(opts, "本地").map((o) => o.value),
    ["stdio"],
  );
  assert.deepEqual(
    filterSelectOptions(opts, "streamable").map((o) => o.value),
    ["http"],
  );
  assert.deepEqual(
    filterSelectOptions(opts, "LEGACY").map((o) => o.value),
    ["sse"],
  );
  assert.deepEqual(filterSelectOptions(opts, "no-match"), []);
});

test("resolveSelectedOption, findInitialHighlightIndex, and stepEnabledOptionIndex skip disabled items", () => {
  const opts: SelectOption[] = [
    { value: "a", label: "A", disabled: true },
    { value: "b", label: "B" },
    { value: "c", label: "C", disabled: true },
    { value: "d", label: "D" },
  ];
  assert.equal(resolveSelectedOption(opts, "d")?.label, "D");
  assert.equal(resolveSelectedOption(opts, "missing"), undefined);

  assert.equal(findInitialHighlightIndex(opts, "d"), 3);
  assert.equal(findInitialHighlightIndex(opts, "a"), 1);
  assert.equal(findInitialHighlightIndex(opts, "missing"), 1);

  assert.equal(stepEnabledOptionIndex(opts, 1, 1), 3);
  assert.equal(stepEnabledOptionIndex(opts, 3, 1), 1);
  assert.equal(stepEnabledOptionIndex(opts, 1, -1), 3);
  assert.equal(stepEnabledOptionIndex([{ value: "x", label: "X", disabled: true }], 0, 1), -1);
  assert.equal(stepEnabledOptionIndex([], -1, 1), -1);
});

test("computeSelectPopoverPosition aligns left/right, flips upward near bottom, and clamps inside viewport", () => {
  const leftAligned = computeSelectPopoverPosition(
    { top: 120, bottom: 146, left: 40, right: 136, width: 96, height: 26 },
    180,
    140,
    { width: 1280, height: 800 },
    "left",
  );
  assert.equal(leftAligned.placement, "bottom");
  assert.equal(leftAligned.top, 151);
  assert.equal(leftAligned.left, 40);

  const rightAligned = computeSelectPopoverPosition(
    { top: 120, bottom: 146, left: 820, right: 916, width: 96, height: 26 },
    180,
    140,
    { width: 1280, height: 800 },
    "right",
  );
  assert.equal(rightAligned.placement, "bottom");
  assert.equal(rightAligned.left, 736);

  const nearBottom = computeSelectPopoverPosition(
    { top: 720, bottom: 746, left: 400, right: 520, width: 120, height: 26 },
    200,
    220,
    { width: 1280, height: 800 },
    "right",
  );
  assert.equal(nearBottom.placement, "top");
  assert.equal(nearBottom.top, 495);

  const narrowViewport = computeSelectPopoverPosition(
    { top: 100, bottom: 126, left: 10, right: 90, width: 80, height: 26 },
    220,
    140,
    { width: 390, height: 844 },
    "right",
  );
  assert.equal(narrowViewport.left, 8);
});

test("guard: no raw native <select> remains in web/src", () => {
  const violations: string[] = [];
  for (const file of walkTsxFiles(SRC_DIR)) {
    const content = fs.readFileSync(file, "utf8");
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (/<select\b/.test(lines[i])) {
        const rel = path.relative(SRC_DIR, file).split(path.sep).join("/");
        violations.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Use shared <SelectField /> instead of raw native <select>:\n${violations.join("\n")}`,
  );
});
