import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSideBySideRows,
  parseUnifiedDiff,
} from "../src/lib/diffView.ts";

test("parseUnifiedDiff tracks old/new line numbers across hunks", () => {
  const raw = [
    "diff --git a/demo.ts b/demo.ts",
    "index 1111111..2222222 100644",
    "--- a/demo.ts",
    "+++ b/demo.ts",
    "@@ -10,4 +20,5 @@ function demo() {",
    " const a = 1;",
    "-const b = 2;",
    "-const c = 3;",
    "+const b = 20;",
    "+const c = 30;",
    "+const d = 40;",
    " console.log(a);",
    "@@ -40 +50 @@",
    "-old",
    "+new",
  ].join("\n");

  const parsed = parseUnifiedDiff(raw);
  assert.deepEqual(
    parsed.map((line) => line.kind),
    [
      "meta",
      "meta",
      "meta",
      "meta",
      "hunk",
      "ctx",
      "del",
      "del",
      "add",
      "add",
      "add",
      "ctx",
      "hunk",
      "del",
      "add",
    ],
  );
  assert.deepEqual(
    parsed.slice(5).map((line) => [line.oldLine, line.newLine]),
    [
      ["10", "20"],
      ["11", ""],
      ["12", ""],
      ["", "21"],
      ["", "22"],
      ["", "23"],
      ["13", "24"],
      ["", ""],
      ["40", ""],
      ["", "50"],
    ],
  );
});

test("buildSideBySideRows pairs deletions and additions then pads the missing side", () => {
  const raw = [
    "--- a/demo.ts",
    "+++ b/demo.ts",
    "@@ -1,4 +1,3 @@",
    " line one",
    "-old two",
    "-old three",
    "-old four",
    "+new two",
    "+new three",
    "\\ No newline at end of file",
    " line five",
  ].join("\n");

  const rows = buildSideBySideRows(parseUnifiedDiff(raw));
  assert.deepEqual(rows, [
    { kind: "meta", text: "--- a/demo.ts" },
    { kind: "meta", text: "+++ b/demo.ts" },
    { kind: "hunk", text: "@@ -1,4 +1,3 @@" },
    {
      kind: "ctx",
      old: { kind: "ctx", lineNo: "1", text: "line one" },
      new: { kind: "ctx", lineNo: "1", text: "line one" },
    },
    {
      kind: "change",
      old: { kind: "del", lineNo: "2", text: "old two" },
      new: { kind: "add", lineNo: "2", text: "new two" },
    },
    {
      kind: "change",
      old: { kind: "del", lineNo: "3", text: "old three" },
      new: { kind: "add", lineNo: "3", text: "new three" },
    },
    {
      kind: "change",
      old: { kind: "del", lineNo: "4", text: "old four" },
      new: { kind: "empty", lineNo: "", text: "" },
    },
    { kind: "meta", text: "\\ No newline at end of file" },
    {
      kind: "ctx",
      old: { kind: "ctx", lineNo: "5", text: "line five" },
      new: { kind: "ctx", lineNo: "4", text: "line five" },
    },
  ]);
});

test("buildSideBySideRows handles pure additions, pure deletions, and boundary states", () => {
  assert.deepEqual(parseUnifiedDiff(""), []);
  assert.deepEqual(buildSideBySideRows([]), []);

  const additions = buildSideBySideRows(
    parseUnifiedDiff(
      ["@@ -7,2 +7,4 @@", " keep", "+added a", "+added b", " keep2"].join("\r\n"),
    ),
  );
  assert.deepEqual(additions, [
    { kind: "hunk", text: "@@ -7,2 +7,4 @@" },
    {
      kind: "ctx",
      old: { kind: "ctx", lineNo: "7", text: "keep" },
      new: { kind: "ctx", lineNo: "7", text: "keep" },
    },
    {
      kind: "change",
      old: { kind: "empty", lineNo: "", text: "" },
      new: { kind: "add", lineNo: "8", text: "added a" },
    },
    {
      kind: "change",
      old: { kind: "empty", lineNo: "", text: "" },
      new: { kind: "add", lineNo: "9", text: "added b" },
    },
    {
      kind: "ctx",
      old: { kind: "ctx", lineNo: "8", text: "keep2" },
      new: { kind: "ctx", lineNo: "10", text: "keep2" },
    },
  ]);

  const deletions = buildSideBySideRows(
    parseUnifiedDiff(
      ["@@ -7,4 +7,2 @@", " keep", "-removed a", "-removed b", " keep2"].join("\n"),
    ),
  );
  assert.deepEqual(deletions.slice(2, 4), [
    {
      kind: "change",
      old: { kind: "del", lineNo: "8", text: "removed a" },
      new: { kind: "empty", lineNo: "", text: "" },
    },
    {
      kind: "change",
      old: { kind: "del", lineNo: "9", text: "removed b" },
      new: { kind: "empty", lineNo: "", text: "" },
    },
  ]);
});

test("buildSideBySideRows keeps pairing across no-newline markers and strips prefixes", () => {
  const rows = buildSideBySideRows(
    parseUnifiedDiff(
      [
        "@@ -1 +1 @@",
        "-old",
        "\\ No newline at end of file",
        "+new",
        "\\ No newline at end of file",
        " ",
      ].join("\n"),
    ),
  );

  assert.deepEqual(rows, [
    { kind: "hunk", text: "@@ -1 +1 @@" },
    {
      kind: "change",
      old: { kind: "del", lineNo: "1", text: "old" },
      new: { kind: "add", lineNo: "1", text: "new" },
    },
    { kind: "meta", text: "\\ No newline at end of file" },
    { kind: "meta", text: "\\ No newline at end of file" },
    {
      kind: "ctx",
      old: { kind: "ctx", lineNo: "2", text: "" },
      new: { kind: "ctx", lineNo: "2", text: "" },
    },
  ]);
});
