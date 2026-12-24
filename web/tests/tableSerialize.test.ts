import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeTableCellText,
  serializeTableMarkdown,
  serializeTableTsv,
} from "../src/components/markdown/tableSerialize.ts";

test("normalizeTableCellText collapses whitespace and trims", () => {
  assert.equal(normalizeTableCellText("  single_switch \n  extra  "), "single_switch extra");
  assert.equal(normalizeTableCellText("\n\t128 (141)\t"), "128 (141)");
});

test("serializeTableMarkdown formats GFM table with alignments and escaped pipes", () => {
  const md = serializeTableMarkdown({
    headers: ["种子", "条件", "指标 | 均值"],
    alignments: ["right", "center", null],
    rows: [
      ["120", "clean", "128 | 141"],
      ["121", "jitter"],
    ],
  });

  assert.equal(
    md,
    [
      "| 种子 | 条件 | 指标 \\| 均值 |",
      "| ---: | :---: | --- |",
      "| 120 | clean | 128 \\| 141 |",
      "| 121 | jitter |  |",
    ].join("\n"),
  );
});

test("serializeTableMarkdown returns empty string for empty table", () => {
  assert.equal(
    serializeTableMarkdown({ headers: [], alignments: [], rows: [] }),
    "",
  );
});

test("serializeTableTsv formats tab-separated rows and strips embedded tabs", () => {
  const tsv = serializeTableTsv({
    headers: ["种子", "条件", "机制"],
    alignments: [null, null, null],
    rows: [
      ["120", "clean", "no_switch"],
      ["120", "jitter\tnoisy", "single_switch"],
    ],
  });

  assert.equal(
    tsv,
    ["种子\t条件\t机制", "120\tclean\tno_switch", "120\tjitter noisy\tsingle_switch"].join("\n"),
  );
});
