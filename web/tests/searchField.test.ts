import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { shouldClearSearchOnEscape } from "../src/lib/searchField.ts";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

function walkFiles(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out.sort();
}

function relSrc(filePath: string): string {
  return path.relative(SRC_DIR, filePath).split(path.sep).join("/");
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

test("shouldClearSearchOnEscape clears only non-empty non-composing Escape presses", () => {
  assert.equal(shouldClearSearchOnEscape("Escape", "clowder", false), true);
  assert.equal(shouldClearSearchOnEscape("Escape", "", false), false);
  assert.equal(shouldClearSearchOnEscape("Escape", "clowder", true), false);
  assert.equal(shouldClearSearchOnEscape("Escape", "clowder", false, false), false);
  assert.equal(shouldClearSearchOnEscape("Enter", "clowder", false), false);
});

test("guard: no raw native <input type='search'> remains in web/src", () => {
  const violations: string[] = [];
  for (const file of walkFiles(SRC_DIR, [".ts", ".tsx"])) {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (/\btype\s*=\s*["']search["']/.test(lines[i])) {
        violations.push(`${relSrc(file)}:${i + 1}: ${lines[i].trim()}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Use shared <SearchField /> instead of raw native <input type="search">:\n${violations.join("\n")}`,
  );
});

// Frameless modal/popover header search rows (border-bottom header, not standalone rounded search boxes).
const ALLOWED_INLINE_HEADER_SEARCH_CLASSES = new Set([
  "ui/SelectField.css::.sf-search-input",
  "ui/SelectField.css::.sf-search-clear",
  "components/SearchModal.css::.search-input-row",
  "components/SearchModal.css::.search-input-icon",
  "components/SearchModal.css::.search-clear-btn",
  "components/scene/ScenePanel.css::.scene-search-wrap",
]);

const HANDROLLED_SEARCH_CLASS_RE =
  /\.([a-zA-Z0-9_-]*search-(?:box|input|wrap|clear)[a-zA-Z0-9_-]*)/g;

test("guard: no ad-hoc standalone search box stylesheets duplicate <SearchField />", () => {
  const violations: string[] = [];
  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const rel = relSrc(file);
    if (rel === "ui/SearchField.css") continue;
    const clean = stripCssComments(fs.readFileSync(file, "utf8"));
    const withoutDecls = clean.replace(/\{[^{}]*\}/g, "{}");
    for (const m of withoutDecls.matchAll(HANDROLLED_SEARCH_CLASS_RE)) {
      const cls = `.${m[1]}`;
      const key = `${rel}::${cls}`;
      if (ALLOWED_INLINE_HEADER_SEARCH_CLASSES.has(key)) continue;
      if (!violations.includes(key)) violations.push(key);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Use shared <SearchField /> instead of hand-rolling standalone search box CSS:\n${violations.join("\n")}`,
  );
});
