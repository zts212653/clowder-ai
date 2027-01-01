import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function walkCssFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkCssFiles(full));
    } else if (entry.name.endsWith(".css")) {
      results.push(full);
    }
  }
  return results.sort();
}

function relSrc(filePath: string): string {
  return path.relative(SRC_DIR, filePath).split(path.sep).join("/");
}

function parseRules(css: string): Array<{ selector: string; body: string }> {
  const clean = stripCssComments(css);
  const rules: Array<{ selector: string; body: string }> = [];
  for (const m of clean.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
    rules.push({
      selector: m[1].replace(/\s+/g, " ").trim(),
      body: m[2].replace(/\s+/g, " ").trim(),
    });
  }
  return rules;
}

test("global tokens.css defines a visible :focus-visible fallback without mutating element border-radius", () => {
  const css = fs.readFileSync(path.join(SRC_DIR, "styles/tokens.css"), "utf8");
  const rules = parseRules(css);
  const focusRule = rules.find((r) => r.selector === ":focus-visible");
  assert.ok(focusRule, "styles/tokens.css must define a global :focus-visible rule");
  assert.match(focusRule.body, /\boutline\s*:\s*2px\s+solid\s+var\(--blue\)/);
  assert.match(focusRule.body, /\boutline-offset\s*:/);
  assert.doesNotMatch(
    focusRule.body,
    /\bborder-radius\s*:\s*inherit\b/,
    "global :focus-visible must not override element-specific border-radius with inherit",
  );
});

// Programmatic dialog/drawer focus containers (tabIndex=-1) or mouse-only outline suppression.
const OUTLINE_NONE_EXEMPT_SELECTORS = new Set([
  "components/AccountsSettingsTab.css::.acct-submodal",
  "components/MemorySettingsDrawer.css::.mem-drawer",
  "components/SettingsModal.css::.settings-modal",
  "components/sidebar/TopicGroups.css::.tg-panel",
  "components/LibraryView.css::.lib-conflict-card:focus",
  "components/Sidebar.css::.sb-partner-card:focus:not(:focus-visible), .sb-partner-hit:focus:not(:focus-visible)",
  // Always-visible active editing controls with persistent var(--blue) border/shadow.
  "components/Sidebar.css::.topic-row-rename-input",
  "components/scene/ScenePanel.css::.tree-create-input",
  "ui/LeadRoster.css::.endless-goal-ta",
  // Embedded rich/multiline editors whose outer card owns the :focus-within treatment.
  "components/Composer.css::.rich-composer-editor",
  "components/mobile/MobileComposer.css::.m-composer-input",
]);

test("every stylesheet that sets outline: none provides a visible blue/accent focus replacement", () => {
  const violations: string[] = [];

  for (const file of walkCssFiles(SRC_DIR)) {
    const rel = relSrc(file);
    const rules = parseRules(fs.readFileSync(file, "utf8"));
    const outlineNoneRules = rules.filter((r) => /\boutline\s*:\s*(?:none|0)\b/i.test(r.body));
    if (outlineNoneRules.length === 0) continue;

    const nonExempt = outlineNoneRules.filter(
      (r) => !OUTLINE_NONE_EXEMPT_SELECTORS.has(`${rel}::${r.selector}`),
    );
    if (nonExempt.length === 0) continue;

    const hasAccentFocusReplacement = rules.some(
      (r) =>
        /:focus(?:-visible|-within)?\b/.test(r.selector) &&
        !/:not\(:focus-visible\)/.test(r.selector) &&
        /(?:var\(--blue(?:-tint)?\)|rgba\(35,\s*131,\s*226|var\(--green\))/.test(r.body),
    );

    if (!hasAccentFocusReplacement) {
      violations.push(
        `${rel}: uses outline: none (${nonExempt.map((r) => r.selector).join(", ")}) without a visible accent :focus/:focus-visible/:focus-within replacement`,
      );
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found outline: none controls missing visible keyboard focus indicators:\n${violations.join("\n")}`,
  );
});

function walkTsxFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsxFiles(full));
    } else if (entry.name.endsWith(".tsx")) {
      results.push(full);
    }
  }
  return results.sort();
}

test("tokens.css strips native OS borders from text inputs and every classed text input defines border styling", () => {
  const tokensCss = stripCssComments(fs.readFileSync(path.join(SRC_DIR, "styles/tokens.css"), "utf8"));
  // 重置必须写在 :where() 里（零权重），否则会盖掉组件自己声明的边框。
  const resetSelector = `:where(input:not(${["checkbox", "radio", "range", "color", "file"].map((t) => `[type="${t}"]`).join(", ")}), textarea)`;
  const resetRule = parseRules(tokensCss).find((r) => r.selector === resetSelector);
  assert.ok(resetRule, "styles/tokens.css must reset native border/appearance on text inputs and textareas via :where()");
  assert.match(resetRule.body, /\bborder\s*:\s*none\b/);
  assert.match(resetRule.body, /\bappearance\s*:\s*none\b/);
  assert.doesNotMatch(resetRule.body, /!important/);

  const allCss = walkCssFiles(SRC_DIR)
    .map((f) => stripCssComments(fs.readFileSync(f, "utf8")))
    .join("\n");

  const violations: string[] = [];
  for (const file of walkTsxFiles(SRC_DIR)) {
    const rel = relSrc(file);
    const src = fs.readFileSync(file, "utf8");
    for (const m of src.matchAll(/<input\b([^>]*?)>/gs)) {
      const attrs = m[1];
      if (/type=["'](?:checkbox|radio|file|hidden|range|color|number)["']/.test(attrs)) continue;
      const cm = attrs.match(/className=(?:"([^"]+)"|\{`([^`]+)`\})/);
      if (!cm) continue;
      const firstClass = (cm[1] || cm[2]).split(/\s+/)[0].replace(/\$\{.*/, "");
      if (!firstClass) continue;
      const escaped = firstClass.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const ruleRe = new RegExp(`\\.${escaped}\\b[^{}]*\\{([^{}]*)\\}`, "g");
      let hasBorder = false;
      for (const bm of allCss.matchAll(ruleRe)) {
        if (/\bborder(?:\s*:|-(?:width|style|top|right|bottom|left)\s*:)/.test(bm[1])) {
          hasBorder = true;
          break;
        }
      }
      if (!hasBorder) {
        violations.push(`${rel}: <input className="${firstClass}"> lacks explicit border reset (reuse .field or style border/focus)`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Found hand-rolled text <input> missing explicit border reset:\n${violations.join("\n")}`,
  );
});
