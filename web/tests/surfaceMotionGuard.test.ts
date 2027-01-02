import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  finishDockExit,
  initialDockPhase,
  isDockRendered,
  nextDockPhaseOnToggle,
} from "../src/lib/dockMotion.ts";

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

function parseTopLevelAndNestedRules(css: string): Array<{ selector: string; body: string }> {
  const clean = stripCssComments(css);
  const rules: Array<{ selector: string; body: string }> = [];
  for (const m of clean.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
    const selector = m[1].replace(/\s+/g, " ").trim();
    if (!selector) continue;
    rules.push({ selector, body: m[2].trim() });
  }
  return rules;
}

function extractMediaBlock(css: string, query: string): string {
  const clean = stripCssComments(css);
  const idx = clean.indexOf(query);
  if (idx === -1) return "";
  const open = clean.indexOf("{", idx + query.length);
  if (open === -1) return "";
  let depth = 1;
  let i = open + 1;
  while (i < clean.length && depth > 0) {
    if (clean[i] === "{") depth += 1;
    else if (clean[i] === "}") depth -= 1;
    i += 1;
  }
  return clean.slice(open + 1, i - 1);
}

test("tokens.css defines unified surface motion tokens and zeros them under prefers-reduced-motion", () => {
  const tokensCss = fs.readFileSync(path.join(SRC_DIR, "styles/tokens.css"), "utf8");
  for (const token of ["--motion-fast", "--motion-pop", "--motion-panel", "--motion-overlay", "--ease-standard"]) {
    assert.match(tokensCss, new RegExp(`${token}\\s*:`), `tokens.css must define ${token}`);
  }

  const reducedBlock = extractMediaBlock(tokensCss, "@media (prefers-reduced-motion: reduce)");
  assert.ok(reducedBlock, "tokens.css must define @media (prefers-reduced-motion: reduce)");
  for (const token of ["--motion-fast", "--motion-pop", "--motion-panel", "--motion-overlay"]) {
    assert.match(
      reducedBlock,
      new RegExp(`${token}\\s*:\\s*0ms\\b`),
      `tokens.css reduced-motion block must zero ${token} to 0ms`,
    );
  }
});

test("primitives-overlays.css provides shared surface entry keyframes and reduced-motion fallbacks", () => {
  const css = stripCssComments(
    fs.readFileSync(path.join(SRC_DIR, "styles/primitives-overlays.css"), "utf8"),
  );
  for (const kf of ["ui-scrim-in", "ui-dialog-in", "ui-drawer-right-in", "ui-pop-in", "ui-subpage-in"]) {
    assert.match(css, new RegExp(`@keyframes\\s+${kf}\\b`), `missing shared @keyframes ${kf}`);
  }

  const rules = parseTopLevelAndNestedRules(css);
  for (const sel of [".modal-backdrop", ".modal", ".custom-pop"]) {
    const rule = rules.find((r) => r.selector === sel);
    assert.ok(rule, `primitives-overlays.css must define ${sel}`);
    assert.match(rule.body, /\banimation\s*:/, `${sel} must declare shared entry animation`);
  }

  const reducedBlock = extractMediaBlock(css, "@media (prefers-reduced-motion: reduce)");
  assert.match(reducedBlock, /\banimation\s*:\s*none\b/, "primitives-overlays.css must disable animations under reduced motion");
});

test("DockPane.css enforces continuous slide transitions with resize, browser-view, and reduced-motion guards", () => {
  const css = stripCssComments(fs.readFileSync(path.join(SRC_DIR, "ui/DockPane.css"), "utf8"));
  assert.match(css, /transition\s*:[^;]*width\s+var\(--motion-panel\)\s+var\(--ease-standard\)/);
  assert.match(css, /transition\s*:[^;]*grid-template-rows\s+var\(--motion-panel\)\s+var\(--ease-standard\)/);
  assert.match(css, /transition\s*:[^;]*transform\s+var\(--motion-panel\)\s+var\(--ease-standard\)/);
  assert.match(css, /body\.is-col-resizing\s+\.dock-pane[\s\S]*?transition\s*:\s*none/);
  assert.match(css, /\.dock-pane:has\(\.browser-view\)[\s\S]*?transition\s*:\s*none/);

  const reducedBlock = extractMediaBlock(css, "@media (prefers-reduced-motion: reduce)");
  assert.match(reducedBlock, /transition\s*:\s*none/);
});

test("all desktop collapsible docked side/bottom panes mount through DockPane instead of display:none jumps", () => {
  const requiredDockHostFiles = [
    "components/app/TopicRightPaneSlot.tsx",
    "components/app/AppWorkspaceShell.tsx",
    "components/FriendsView.tsx",
    "components/DataView.tsx",
  ];
  for (const rel of requiredDockHostFiles) {
    const src = fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
    assert.match(src, /<DockPane\b/, `${rel} must mount collapsible docked panes via <DockPane>`);
  }

  const sidebarSrc = fs.readFileSync(path.join(SRC_DIR, "components/Sidebar.tsx"), "utf8");
  assert.doesNotMatch(
    sidebarSrc,
    /display\s*:\s*props\.hidden\s*\?\s*["']none["']/,
    "Sidebar must animate via DockPane instead of hard display:none toggling",
  );
});

// Non-window floating indicators (pointer trackers, drag readouts, hover-only tips, scroll-to-bottom FABs)
// or wrapper selectors whose transition lives on a sibling/state rule.
const SHADOW_SURFACE_MOTION_ALLOWLIST = new Set([
  "components/UsagePage.css::.usage-tooltip",
  "components/chat/ChatTurnRail.css::.chat-turn-rail-pop",
  "components/mobile/MobileRelayApp.css::.m-jump-bottom",
  "components/works/WorkDetail.css::.work-fit-hint",
  "ui/DockPane.css::.dock-pane[data-overlay=\"true\"]",
  "ui/PaneResizer.css::.pane-resizer-readout",
]);

test("CSS guard: every floating surface using --shadow-pop or --shadow-panel declares continuous motion", () => {
  const violations: string[] = [];

  for (const file of walkCssFiles(SRC_DIR)) {
    const rel = relSrc(file);
    const rules = parseTopLevelAndNestedRules(fs.readFileSync(file, "utf8"));

    for (const rule of rules) {
      if (!/var\(--shadow-(?:pop|panel)\b/.test(rule.body)) continue;
      if (/\b(?:animation|transition)\s*:/.test(rule.body)) continue;
      const key = `${rel}::${rule.selector}`;
      if (SHADOW_SURFACE_MOTION_ALLOWLIST.has(key)) continue;
      // Allow selector if another rule in the same stylesheet gives the exact same selector an animation/transition.
      const hasSiblingMotion = rules.some(
        (other) => other.selector === rule.selector && /\b(?:animation|transition)\s*:/.test(other.body),
      );
      if (hasSiblingMotion) continue;
      violations.push(
        `${key}: floating surface uses --shadow-pop/--shadow-panel without animation or transition (reuse .modal/.custom-pop or ui-*-in keyframes)`,
      );
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Floating surfaces missing continuous entry/slide transitions:\n${violations.join("\n")}`,
  );
});

test("CSS guard: disallow transition: all across stylesheets", () => {
  const violations: string[] = [];
  for (const file of walkCssFiles(SRC_DIR)) {
    const rel = relSrc(file);
    const css = stripCssComments(fs.readFileSync(file, "utf8"));
    if (/\btransition\s*:\s*all\b/i.test(css)) {
      violations.push(`${rel}: avoid transition: all; transition only explicit properties`);
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("dockMotion pure state machine handles open, close, rapid toggle, keepMounted, and reduced motion", () => {
  assert.equal(initialDockPhase(true, false), "open");
  assert.equal(initialDockPhase(false, false), "unmounted");
  assert.equal(initialDockPhase(false, true), "closed");
  assert.equal(isDockRendered("unmounted"), false);
  assert.equal(isDockRendered("closing"), true);

  // Standard mount -> enter -> open -> close -> unmount lifecycle.
  assert.equal(nextDockPhaseOnToggle("unmounted", true, false, false), "entering");
  assert.equal(nextDockPhaseOnToggle("entering", true, false, false), "entering");
  assert.equal(nextDockPhaseOnToggle("open", false, false, false), "closing");
  assert.equal(finishDockExit("closing", false), "unmounted");

  // Re-opening mid-exit cancels unmount cleanly without flashing back to unmounted.
  assert.equal(nextDockPhaseOnToggle("closing", true, false, false), "open");
  assert.equal(finishDockExit("open", false), "open");

  // keepMounted stays rendered at width 0 and transitions directly between closed and open.
  assert.equal(nextDockPhaseOnToggle("closed", true, true, false), "open");
  assert.equal(nextDockPhaseOnToggle("open", false, true, false), "closed");
  assert.equal(isDockRendered("closed"), true);

  // Reduced motion skips entering/closing delays synchronously.
  assert.equal(nextDockPhaseOnToggle("unmounted", true, false, true), "open");
  assert.equal(nextDockPhaseOnToggle("open", false, false, true), "unmounted");
});
