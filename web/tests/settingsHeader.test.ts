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

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

test("guard: only SettingsHeader.tsx may render .settings-head markup", () => {
  const violations: string[] = [];
  for (const file of walkFiles(SRC_DIR, [".ts", ".tsx"])) {
    const rel = relSrc(file);
    if (rel === "ui/SettingsHeader.tsx") continue;
    const lines = fs.readFileSync(file, "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (/\bsettings-head(?:-[a-z0-9-]+)?\b/.test(lines[i])) {
        violations.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Use shared <SettingsHeader /> instead of hand-rolled .settings-head markup:\n${violations.join("\n")}`,
  );
});

test("guard: only SettingsHeader.css may style .settings-head selectors", () => {
  const violations: string[] = [];
  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const rel = relSrc(file);
    if (rel === "ui/SettingsHeader.css") continue;
    const clean = stripCssComments(fs.readFileSync(file, "utf8"));
    const withoutDecls = clean.replace(/\{[^{}]*\}/g, "{}");
    for (const m of withoutDecls.matchAll(/\.settings-head(?:-[a-zA-Z0-9_-]+)?\b/g)) {
      violations.push(`${rel}::${m[0]}`);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Move all .settings-head styles into components/SettingsHeader.css so individual tabs cannot drift:\n${violations.join("\n")}`,
  );
});

// GeneralSettingsTab renders inside SettingsModal's shared <SettingsHeader /> wrapper.
const TABS_WITHOUT_OWN_HEADER = new Set(["components/GeneralSettingsTab.tsx"]);

test("guard: every standalone *SettingsTab.tsx and SettingsModal.tsx uses <SettingsHeader />", () => {
  const candidates = walkFiles(path.join(SRC_DIR, "components"), [".tsx"]).filter((f) => {
    const rel = relSrc(f);
    return (
      rel === "components/SettingsModal.tsx" ||
      (/^components\/.+SettingsTab\.tsx$/.test(rel) && !TABS_WITHOUT_OWN_HEADER.has(rel))
    );
  });
  assert.ok(candidates.length >= 7, "expected SettingsModal and all standalone *SettingsTab.tsx files");

  const missing: string[] = [];
  for (const file of candidates) {
    const src = fs.readFileSync(file, "utf8");
    if (!/<SettingsHeader\b/.test(src)) {
      missing.push(relSrc(file));
    }
  }
  assert.deepEqual(
    missing,
    [],
    `Settings tabs must render the shared <SettingsHeader />:\n${missing.join("\n")}`,
  );
});
