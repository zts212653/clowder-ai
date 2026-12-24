import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  clampNumber,
  computePopoverPosition,
  formatNumberTrigger,
  parseIntegerDraft,
  sanitizeDecimalInput,
  stepDecimalDraft,
  stepIntegerValue,
} from "../src/lib/numberField.ts";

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

test("formatNumberTrigger displays sentinel human label without redundant unit", () => {
  assert.deepEqual(
    formatNumberTrigger(-1, { sentinel: { value: -1, label: "不限" }, unit: "次" }),
    { text: "不限", showUnit: false },
  );
  assert.deepEqual(
    formatNumberTrigger(30, { sentinel: { value: -1, label: "不限" }, unit: "次" }),
    { text: "30", showUnit: true },
  );
  assert.deepEqual(
    formatNumberTrigger(0, { sentinel: { value: 0, label: "不关闭" }, unit: "分钟" }),
    { text: "不关闭", showUnit: false },
  );
  assert.deepEqual(formatNumberTrigger(150, { unit: "字" }), {
    text: "150",
    showUnit: true,
  });
});

test("parseIntegerDraft handles valid integers, clamping, sentinel labels, and invalid input", () => {
  assert.deepEqual(parseIntegerDraft("220", { min: 60, max: 1200 }), { ok: true, value: 220 });
  assert.deepEqual(parseIntegerDraft("10", { min: 60, max: 1200 }), { ok: true, value: 60 });
  assert.deepEqual(parseIntegerDraft("9999", { min: 60, max: 1200 }), { ok: true, value: 1200 });
  assert.deepEqual(
    parseIntegerDraft("不限", { min: -1, max: 500, sentinel: { value: -1, label: "不限" } }),
    { ok: true, value: -1 },
  );
  assert.deepEqual(
    parseIntegerDraft("-1", { min: -1, max: 500, sentinel: { value: -1, label: "不限" } }),
    { ok: true, value: -1 },
  );
  assert.deepEqual(parseIntegerDraft("", { min: 60, max: 1200 }), { ok: false });
  assert.deepEqual(parseIntegerDraft("12.5", { min: 0, max: 100 }), { ok: false });
  assert.deepEqual(parseIntegerDraft("abc", { min: 0, max: 100 }), { ok: false });
});

test("stepIntegerValue steps across sentinel and clamps cleanly", () => {
  assert.equal(
    stepIntegerValue(-1, 5, { min: -1, max: 500, sentinel: { value: -1, label: "不限" } }),
    5,
  );
  assert.equal(
    stepIntegerValue(-1, -5, { min: -1, max: 500, sentinel: { value: -1, label: "不限" } }),
    -1,
  );
  assert.equal(stepIntegerValue(150, 20, { min: 60, max: 1200 }), 170);
  assert.equal(stepIntegerValue(1190, 20, { min: 60, max: 1200 }), 1200);
  assert.equal(clampNumber(-5, 0, 100), 0);
});

test("decimal helpers strip non-numeric characters and step safely", () => {
  assert.equal(sanitizeDecimalInput("$12.34.5abc"), "12.345");
  assert.equal(sanitizeDecimalInput(""), "");
  assert.equal(stepDecimalDraft("3.00", 0.05, { min: 0 }), "3.05");
  assert.equal(stepDecimalDraft("0.01", -0.05, { min: 0 }), "0.00");
  assert.equal(stepDecimalDraft("", 0.01, { min: 0 }), "0.01");
});

test("computePopoverPosition flips upward near viewport bottom and clamps horizontally", () => {
  const normal = computePopoverPosition(
    { top: 200, bottom: 231, left: 260, right: 336, width: 76, height: 31 },
    224,
    176,
    { width: 1280, height: 800 },
  );
  assert.equal(normal.placement, "bottom");
  assert.equal(normal.top, 237);
  assert.equal(normal.left, 112);

  const nearBottom = computePopoverPosition(
    { top: 720, bottom: 751, left: 260, right: 336, width: 76, height: 31 },
    224,
    176,
    { width: 1280, height: 800 },
  );
  assert.equal(nearBottom.placement, "top");
  assert.equal(nearBottom.top, 538);

  const nearLeftEdge = computePopoverPosition(
    { top: 100, bottom: 131, left: 10, right: 86, width: 76, height: 31 },
    224,
    176,
    { width: 390, height: 844 },
  );
  assert.equal(nearLeftEdge.left, 8);
});

test("guard: no raw native <input type='number'> remains in web/src", () => {
  const violations: string[] = [];
  for (const file of walkTsxFiles(SRC_DIR)) {
    const content = fs.readFileSync(file, "utf8");
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (/\btype\s*=\s*["']number["']/.test(lines[i])) {
        const rel = path.relative(SRC_DIR, file).split(path.sep).join("/");
        violations.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Use shared <NumberField /> instead of raw native <input type="number">:\n${violations.join("\n")}`,
  );
});
