import assert from "node:assert/strict";
import test from "node:test";
import type { CommonsCell, CommonsColumn } from "../src/lib/api.ts";
import {
  classifyDrawerFields,
  getStatusTone,
  orderColumnsForDisplay,
  parseJsonValue,
  pickDefaultVisibleCols,
  summarizeTruncatedJsonCell,
} from "../src/components/dataview/dataViewUtils.ts";

function col(name: string, type = "TEXT", pk = false): CommonsColumn {
  return { name, type, notNull: true, pk };
}

test("orderColumnsForDisplay surfaces code, status, title, and owner first", () => {
  const cols = [
    col("id", "INTEGER", true),
    col("exp_code"),
    col("owner"),
    col("title"),
    col("hypothesis"),
    col("arms_json"),
    col("falsification_gate"),
    col("gpu_request_id", "INTEGER"),
    col("status"),
    col("metrics_json"),
    col("notes"),
    col("created_at"),
    col("updated_at"),
  ];

  const ordered = orderColumnsForDisplay(cols).map((c) => c.name);
  assert.deepEqual(ordered.slice(0, 4), ["exp_code", "status", "title", "owner"]);
  assert.equal(ordered.length, cols.length);
});

test("pickDefaultVisibleCols keeps <=8 high-signal columns on wide tables and all on narrow tables", () => {
  const wideCols = orderColumnsForDisplay([
    col("id", "INTEGER", true),
    col("exp_code"),
    col("owner"),
    col("title"),
    col("hypothesis"),
    col("arms_json"),
    col("falsification_gate"),
    col("gpu_request_id", "INTEGER"),
    col("status"),
    col("metrics_json"),
    col("notes"),
    col("created_at"),
    col("updated_at"),
  ]);
  const pickedWide = pickDefaultVisibleCols(wideCols);
  assert.equal(pickedWide.size, 8);
  assert.ok(pickedWide.has("exp_code"));
  assert.ok(pickedWide.has("status"));
  assert.ok(pickedWide.has("title"));
  assert.ok(!pickedWide.has("id"), "raw id omitted by default when exp_code exists");

  const narrowCols = orderColumnsForDisplay([
    col("id", "INTEGER", true),
    col("author"),
    col("content"),
    col("created_at"),
  ]);
  assert.equal(pickDefaultVisibleCols(narrowCols).size, 4);
});

test("getStatusTone maps semantic statuses and ignores non-status columns", () => {
  assert.equal(getStatusTone("status", "passed"), "green");
  assert.equal(getStatusTone("status", "approved"), "green");
  assert.equal(getStatusTone("status", "local_prep"), "amber");
  assert.equal(getStatusTone("status", "falsified"), "danger");
  assert.equal(getStatusTone("status", "proposed"), "neutral");
  assert.equal(getStatusTone("status", "custom_stage"), "neutral");
  assert.equal(getStatusTone("title", "passed"), null);
});

test("parseJsonValue and summarizeTruncatedJsonCell handle complete and truncated JSON", () => {
  const arr = parseJsonValue('["BN","LN","RMS"]');
  assert.equal(arr?.kind, "array");
  assert.equal(arr?.kind === "array" && arr.items.length, 3);

  const obj = parseJsonValue('{"seed":3,"acc":0.95}');
  assert.equal(obj?.kind, "object");

  assert.equal(parseJsonValue("plain text"), null);

  const truncArr = summarizeTruncatedJsonCell('["D_only_BN","SADL_linear_BN","SADL_cka_BN"');
  assert.deepEqual(truncArr, { kind: "array", label: "3+ 项" });

  const truncObj = summarizeTruncatedJsonCell('{"stage0_null_B64_D128":{"linear_cca":0.82');
  assert.deepEqual(truncObj, { kind: "object", label: "JSON · stage0_null_B64_D128…" });
});

test("classifyDrawerFields separates scalar metadata from rich long/JSON fields", () => {
  const cols = [
    col("id", "INTEGER", true),
    col("status"),
    col("title"),
    col("arms_json"),
    col("metrics_json"),
  ];
  const cells: CommonsCell[] = [
    { value: 1 },
    { value: "local_prep" },
    { value: "Short title" },
    { value: '["A","B"]' },
    { value: '{"k":1}' },
  ];
  const { scalarFields, richFields } = classifyDrawerFields(cols, cells);
  assert.deepEqual(
    scalarFields.map((f) => f.col.name),
    ["id", "status"],
  );
  assert.deepEqual(
    richFields.map((f) => f.col.name),
    ["title", "arms_json", "metrics_json"],
  );
});
