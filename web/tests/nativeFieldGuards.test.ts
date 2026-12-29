import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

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

function scanPattern(re: RegExp, allowFiles?: Set<string>): string[] {
  const violations: string[] = [];
  for (const file of walkFiles(SRC_DIR, [".ts", ".tsx"])) {
    const rel = relSrc(file);
    if (allowFiles?.has(rel)) continue;
    const lines = fs.readFileSync(file, "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (re.test(lines[i])) {
        violations.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
      }
    }
  }
  return violations;
}

test("guard: no raw native <input type='number'> remains in web/src", () => {
  const violations = scanPattern(/\btype\s*=\s*["']number["']/);
  assert.deepEqual(
    violations,
    [],
    `Use shared <NumberField /> instead of raw native <input type="number">:\n${violations.join("\n")}`,
  );
});

test("guard: no raw native <input type='search'> remains in web/src", () => {
  const violations = scanPattern(/\btype\s*=\s*["']search["']/);
  assert.deepEqual(
    violations,
    [],
    `Use shared <SearchField /> instead of raw native <input type="search">:\n${violations.join("\n")}`,
  );
});

test("guard: no raw native <select> remains in web/src", () => {
  const violations = scanPattern(/<select\b/);
  assert.deepEqual(
    violations,
    [],
    `Use shared <SelectField /> instead of raw native <select>:\n${violations.join("\n")}`,
  );
});

const ALLOWED_RAW_CHECKBOX_FILES = new Set([
  // Single shared Checkbox primitive wrapping a visually hidden native <input type="checkbox">.
  "ui/Checkbox.tsx",
  // Isolated iframe HTML visual sandbox stylesheet string (not main app UI).
  "components/markdown/htmlVisualSandbox.ts",
]);

test("guard: no raw native <input type='checkbox'> or hand-rolled role='checkbox' remains outside <Checkbox />", () => {
  const violations = scanPattern(
    /\b(?:type|role)\s*=\s*["']checkbox["']/,
    ALLOWED_RAW_CHECKBOX_FILES,
  );
  assert.deepEqual(
    violations,
    [],
    `Use shared <Checkbox /> instead of raw native <input type="checkbox"> or hand-rolled role="checkbox":\n${violations.join("\n")}`,
  );
});

const ALLOWED_CHECKBOX_CSS_FILES = new Set([
  // Global input reset explicitly excludes checkbox/radio/range/color/file.
  "styles/tokens.css",
  // Read-only remark-gfm task list checkboxes rendered from Markdown AST.
  "styles/markdown.css",
]);

test("guard: no ad-hoc checkbox stylesheets duplicate <Checkbox />", () => {
  const violations: string[] = [];
  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const rel = relSrc(file);
    if (rel === "ui/Checkbox.css" || ALLOWED_CHECKBOX_CSS_FILES.has(rel)) continue;
    const clean = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const withoutDecls = clean.replace(/\{[^{}]*\}/g, "{}");
    if (/\[type\s*=\s*["']?checkbox["']?\]/.test(withoutDecls)) {
      violations.push(rel);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Use shared <Checkbox /> instead of hand-rolling checkbox CSS:\n${violations.join("\n")}`,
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
    const clean = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const withoutDecls = clean.replace(/\{[^{}]*\}/g, "{}");
    for (const m of withoutDecls.matchAll(HANDROLLED_SEARCH_CLASS_RE)) {
      const key = `${rel}::.${m[1]}`;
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
