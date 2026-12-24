import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DUP_MAX_IDIOM_FILES,
  DuplicationTracker,
  analyzeCouplingGraph,
  countCodeDebtMarkers,
  countDebtMarkers,
  countInnerFixCommits,
  countTestSkips,
  extractDupShingles,
  extractHttpRoutes,
  isNonTestSource,
  subsystemOf,
  analyzeGoSources,
} from "./analyzer.mjs";
import {
  evaluateBundleBudget,
  measureEntryBundle,
} from "./bundle_budget.mjs";
import {
  CORE_BENCH_MEM_KEYS,
  collectCIDurations,
  normalizeCacheEntry,
  extractCIJobDurations,
  loadNormalizedBenchHistory,
} from "./collect.mjs";
import {
  COMPAT_SUNSET_WARN_DAYS,
  DEFAULT_LIMITS,
  SEMANTIC_REVIEW_THRESHOLDS,
  WIDE_TABLE_WARN_COLS,
  buildHotspotReport,
  buildInitialRatchet,
  computeRatcheted,
  evaluateRatchet,
  evaluateSemanticReviewWarning,
  scanCompatSunsets,
  scanDocLinks,
  scanSemanticReviewDelta,
  scanStoreTableColumns,
  scanWorkspace,
} from "./check.mjs";
import {
  goSummaryToMap,
  loadBenchHistory,
  mergeBenchRecord,
} from "../bench/record.mjs";

function makeTempRepo(fileMap) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-health-test-"));
  const files = [];
  for (const [rel, content] of Object.entries(fileMap)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
    files.push(rel);
  }
  return { dir, files, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function goFile(pkg, funcs, imports = []) {
  const imp = imports.length
    ? `import (\n${imports.map((i) => `\t"github.com/meow-club/clowder-ai-air/${i}"`).join("\n")}\n)\n`
    : "";
  const body = funcs
    .map(({ name, lines, branches = 0 }) => {
      const b = [];
      for (let i = 0; i < branches; i++) b.push("\tif x > 0 { x++ }");
      while (b.length < Math.max(0, lines - 2)) b.push("\tx++");
      return `func ${name}(x int) int {\n${b.join("\n")}\n\treturn x\n}`;
    })
    .join("\n\n");
  return `package ${pkg}\n\n${imp}\n${body}\n`;
}

function tsxComponent(states, effects = 0, extraLines = 0) {
  const lines = ['import { useState, useEffect } from "react";', "export function Comp() {"];
  for (let i = 0; i < states; i++) lines.push(`  const [s${i}, setS${i}] = useState(0);`);
  for (let i = 0; i < effects; i++) lines.push(`  useEffect(() => {}, []);`);
  for (let i = 0; i < extraLines; i++) lines.push(`  const v${i} = ${i};`);
  lines.push("  return null;", "}");
  return lines.join("\n") + "\n";
}

test("real Git paths survive quoting, renames and dashboard embedding", (t) => {
  const src = "web/src/新 文件.ts";
  const repo = makeTempRepo({ [src]: "void 0;\n".repeat(801) });
  t.after(repo.cleanup);
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgSign=false", ...args,
  ], { cwd: repo.dir });
  git("init", "-q");
  git("config", "core.quotePath", "true");
  const violations = () => evaluateRatchet(scanWorkspace(repo.dir), {}).violations;
  assert.equal(violations()[0].target, src);
  git("add", src);
  git("commit", "-qm", "subject $& $$ </script>");
  const dst = "web/src/改名.ts";
  git("mv", src, dst);
  git("commit", "-qm", "rename");
  assert.equal(violations()[0].target, dst);

  const scripts = path.join(repo.dir, "scripts/health");
  fs.mkdirSync(scripts, { recursive: true });
  for (const f of ["collect.mjs", "churn.mjs", "analyzer.mjs", "ts_scan.mjs", "template.html", "health.css", "health.js", "scan.go"]) {
    fs.copyFileSync(new URL(f, import.meta.url), path.join(scripts, f));
  }
  execFileSync(process.execPath, ["scripts/health/collect.mjs", "--skip-ci"], {
    cwd: repo.dir, stdio: "pipe",
  });
  const read = (f) => fs.readFileSync(path.join(repo.dir, "dist/health", f), "utf8");
  const metrics = read("metrics.json");
  assert.ok(!metrics.includes("fixture@example.invalid"));
  const data = JSON.parse(metrics);
  assert.deepEqual(data.commits.map(c => [c.maxFile, c.webBiz]), [[src, 801], [dst, 801]]);
  const html = read("index.html");
  assert.ok(Buffer.byteLength(html) < 50 * 1024, "default split index.html must stay < 50KB");
  assert.ok(html.includes("const INLINE_DATA = null;"), "default split index.html must not inline metrics.json");
  assert.ok(html.includes('href="./health.css"') && html.includes('src="./health.js"'));
  assert.ok(html.includes('id="evoCabin"'), "index.html must include light 3-cabin evoCabin");
  assert.ok(read("health.css").length > 0 && read("health.js").length > 0);
  assert.ok(html.includes('href="./favicon.svg"'), "index.html should reference generated favicon.svg");
  assert.ok(!html.includes("var(--border)"), "index.html must not reference undefined var(--border)");
  assert.ok(read("favicon.svg").includes("<svg"), "collect.mjs should emit favicon.svg asset");

  // --inline emits self-contained single-file HTML for local offline double-click
  execFileSync(process.execPath, ["scripts/health/collect.mjs", "--skip-ci", "--inline"], {
    cwd: repo.dir, stdio: "pipe",
  });
  const inlineHtml = read("index.html");
  const inlineMetrics = JSON.parse(read("metrics.json"));
  assert.deepEqual(JSON.parse(inlineHtml.match(/const INLINE_DATA = (.*);/)[1]), inlineMetrics);
});

test("Go counts physical function spans and raw imports, excluding following declarations", (t) => {
  const repo = makeTempRepo({
    "internal/a/a.go": [
      "package a",
      'import _ `example.org/old/internal/b`',
      "func Short() {}",
      'var _ = []int{\n' + ' 1,\n'.repeat(210) + '}',
      "func OK() {\n" + " println(1)\n".repeat(197) + "}",
      "var F = func() {\n" + " println(1)\n".repeat(198) + "}",
      "",
    ].join("\n"),
  });
  t.after(repo.cleanup);
  const scan = scanWorkspace(repo.dir, { files: repo.files });
  assert.deepEqual([...scan.edgeSet], ["internal/a->internal/b"]);
  assert.deepEqual([...scan.goFuncs.values()].map(f => f.loc), [200]);
  assert.deepEqual(evaluateRatchet(scan, {}).violations.map(v => v.actual), [200]);
  fs.writeFileSync(path.join(repo.dir, repo.files[0]), "package a\nfunc broken(");
  assert.throws(() => scanWorkspace(repo.dir, { files: repo.files }), /internal\/a\/a.go:/);
});

test("only hook calls count, including generics, aliases and namespace access", (t) => {
  const repo = makeTempRepo({
    "web/src/Limit.tsx": tsxComponent(24) + '// useState()\nconst label = "useEffect()";',
    "web/src/Over.tsx": [
      'import React, {useState as state} from "react";',
      'function C() {',
      '  state<Record<string, number>>({});\n'.repeat(24),
      '  React.useState(0);',
      '  React.useEffect(() => {});',
      '}',
    ].join("\n"),
  });
  t.after(repo.cleanup);
  const scan = scanWorkspace(repo.dir, { files: repo.files });
  assert.deepEqual([...scan.webComponents.values()].map(c => [c.states, c.effects]), [[24, 0], [25, 1]]);
  assert.deepEqual(evaluateRatchet(scan, {}).violations.map(v => v.actual), [25]);
});

test("document limits compare bytes before rounding KB for display", (t) => {
  const repo = makeTempRepo({ "AGENTS.md": "a".repeat(14 * 1024), "DESIGN.md": "b".repeat(10 * 1024) });
  t.after(repo.cleanup);
  const check = () => evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), {});
  assert.equal(check().passed, true);
  fs.appendFileSync(path.join(repo.dir, "AGENTS.md"), "x");
  assert.deepEqual(check().violations.map(v => v.rule), ["agents-md-size", "boot-docs-size"]);
});

test("ratchet gate passes clean baseline and blocks new monoliths, long funcs, state overload, edges, AGENTS bloat, and debt", () => {
  const repo = makeTempRepo({
    "AGENTS.md": "# Rules\n" + "a".repeat(2000),
    "internal/a/a.go": goFile("a", [{ name: "LegacyBig", lines: 230, branches: 12 }], ["internal/b"]),
    "internal/b/b.go": goFile("b", [{ name: "Small", lines: 30 }]),
    "web/src/Legacy.tsx": tsxComponent(30, 5, 900),
  });
  try {
    const baseScan = scanWorkspace(repo.dir, { files: repo.files });
    const ratchet = buildInitialRatchet(baseScan, DEFAULT_LIMITS);

    // 1. Baseline itself passes
    const r0 = evaluateRatchet(baseScan, ratchet);
    assert.equal(r0.passed, true, `expected pass, got: ${JSON.stringify(r0.violations)}`);

    // 2. Legacy file growing within +50 buffer (without blowing +20 single-func buffer) still passes
    fs.writeFileSync(path.join(repo.dir, "web/src/Legacy.tsx"), tsxComponent(30, 5, 900) + "export const pad = 1;\n".repeat(30));
    const rBuf = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), ratchet);
    assert.equal(rBuf.passed, true);

    // 3. Legacy file growing past +50 buffer fails
    fs.writeFileSync(path.join(repo.dir, "web/src/Legacy.tsx"), tsxComponent(30, 5, 900) + "export const pad = 1;\n".repeat(70));
    const rGrow = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), ratchet);
    assert.equal(rGrow.passed, false);
    assert.ok(rGrow.violations.some((v) => v.rule === "legacy-file-growth"));

    // Restore Legacy.tsx and test new-file, new-long-func, new-web-state, coupling, AGENTS.md, debt
    fs.writeFileSync(path.join(repo.dir, "web/src/Legacy.tsx"), tsxComponent(30, 5, 900));
    const newFiles = [...repo.files];

    // New >800 line file + >=200 line Go func + new cross-pkg edge + debt marker
    const badGo = "internal/c/c.go";
    fs.mkdirSync(path.join(repo.dir, "internal/c"), { recursive: true });
    fs.writeFileSync(
      path.join(repo.dir, badGo),
      "// TODO: quick hack\n" +
        goFile(
          "c",
          [
            { name: "TooLong", lines: 210, branches: 10 },
            { name: "Pad1", lines: 120 },
            { name: "Pad2", lines: 120 },
            { name: "Pad3", lines: 120 },
            { name: "Pad4", lines: 120 },
            { name: "Pad5", lines: 120 },
            { name: "Pad6", lines: 120 },
          ],
          ["internal/b"]
        )
    );
    newFiles.push(badGo);

    // New high-state React component + oxlint-disable debt marker
    const badTsx = "web/src/BadComp.tsx";
    fs.writeFileSync(path.join(repo.dir, badTsx), "// oxlint-disable-next-line\n" + tsxComponent(26, 2));
    newFiles.push(badTsx);

    // Bloated AGENTS.md (>45KB)
    fs.writeFileSync(path.join(repo.dir, "AGENTS.md"), "x".repeat(47 * 1024));

    const rAll = evaluateRatchet(scanWorkspace(repo.dir, { files: newFiles }), ratchet);
    const rules = new Set(rAll.violations.map((v) => v.rule));
    assert.equal(rAll.passed, false);
    assert.ok(rules.has("new-file-size"), "should catch new-file-size");
    assert.ok(rules.has("new-long-func"), "should catch new-long-func");
    assert.ok(rules.has("new-web-state-overload"), "should catch new-web-state-overload");
    assert.ok(rules.has("coupling-edges"), "should catch coupling-edges");
    assert.ok(rules.has("agents-md-size"), "should catch agents-md-size");
    assert.ok(rules.has("debt-markers"), "should catch debt-markers");
  } finally {
    repo.cleanup();
  }
});

test("computeRatcheted strictly tightens downward, graduates slimmed files, and never raises limits", () => {
  const repo = makeTempRepo({
    "AGENTS.md": "# ok\n",
    "internal/a/a.go": goFile("a", [{ name: "Giant", lines: 260 }], ["internal/b"]),
    "internal/b/b.go": goFile("b", [{ name: "Small", lines: 20 }]),
    "web/src/Big.tsx": tsxComponent(32, 4, 1100),
  });
  try {
    const baseScan = scanWorkspace(repo.dir, { files: repo.files });
    const ratchet = buildInitialRatchet(baseScan, DEFAULT_LIMITS);
    const initialGiantLoc = baseScan.goFuncs.get("internal/a/a.go::Giant").loc;
    assert.ok(ratchet.files["web/src/Big.tsx"] > 1100);
    assert.equal(ratchet.goFuncs["internal/a/a.go::Giant"], initialGiantLoc);

    // Slim down Big.tsx below 800 lines & 25 states, slim Giant from 260 -> 220, remove import edge
    fs.writeFileSync(path.join(repo.dir, "web/src/Big.tsx"), tsxComponent(10, 2, 200));
    fs.writeFileSync(path.join(repo.dir, "internal/a/a.go"), goFile("a", [{ name: "Giant", lines: 220 }], []));

    const slimScan = scanWorkspace(repo.dir, { files: repo.files });
    const slimGiantLoc = slimScan.goFuncs.get("internal/a/a.go::Giant").loc;
    assert.ok(slimGiantLoc < initialGiantLoc);
    const { next, tightened } = computeRatcheted(slimScan, ratchet);
    assert.ok(tightened >= 4, `expected >=4 tightened items, got ${tightened}`);
    assert.equal(next.files["web/src/Big.tsx"], undefined, "Big.tsx should graduate out of exemptions");
    assert.equal(next.webStates["web/src/Big.tsx"], undefined, "Big.tsx state exemption should graduate");
    assert.equal(next.goFuncs["internal/a/a.go::Giant"], slimGiantLoc, "Giant should tighten downward");
    assert.equal(next.limits.maxCouplingEdges, 0, "coupling edges should tighten to 0");

    // Now grow Giant back to 250 -> computeRatcheted MUST NOT raise slimGiantLoc back up
    fs.writeFileSync(path.join(repo.dir, "internal/a/a.go"), goFile("a", [{ name: "Giant", lines: 250 }], []));
    const worseScan = scanWorkspace(repo.dir, { files: repo.files });
    const { next: afterWorse, tightened: t2 } = computeRatcheted(worseScan, next);
    assert.equal(t2, 0);
    assert.equal(afterWorse.goFuncs["internal/a/a.go::Giant"], slimGiantLoc);
  } finally {
    repo.cleanup();
  }
});

test("buildHotspotReport filters accurately by directory and returns line ranges", () => {
  const repo = makeTempRepo({
    "AGENTS.md": "# ok\n",
    "internal/engine/run.go": goFile("engine", [{ name: "RunLoop", lines: 220, branches: 20 }]),
    "internal/store/db.go": goFile("store", [{ name: "Migrate", lines: 210, branches: 10 }]),
    "web/src/App.tsx": tsxComponent(20, 8),
  });
  try {
    const scan = scanWorkspace(repo.dir, { files: repo.files });
    const engReport = buildHotspotReport(scan, { top: 10, dir: "internal/engine" });
    assert.equal(engReport.hotspots.length, 1);
    assert.equal(engReport.hotspots[0].symbol, "RunLoop()");
    assert.equal(engReport.hotspots[0].branches, 20);
    assert.match(engReport.hotspots[0].location, /^internal\/engine\/run\.go:\d+-\d+$/);
  } finally {
    repo.cleanup();
  }
});

function loadAuthorRunPinHelpers() {
  const jsPath = new URL("./health.js", import.meta.url);
  const js = fs.readFileSync(jsPath, "utf8");
  const startMarker = "// --- author-run-pins:start ---";
  const endMarker = "// --- author-run-pins:end ---";
  const s = js.indexOf(startMarker);
  const e = js.indexOf(endMarker);
  assert.ok(s >= 0 && e > s, "health.js must contain author-run-pins marker block");
  const code = js.slice(s, e) + "\nreturn { buildAuthorRunPins, pinLabelForRun, layoutAvatarPins };";
  return new Function(code)();
}

test("author run pins anchor at each run tail with cumulative batch delta and degrade overlapping pills to avatar dots", () => {
  const { buildAuthorRunPins, pinLabelForRun, layoutAvatarPins } = loadAuthorRunPinHelpers();
  const allCommits = [
    { i: 1, a: "zd", total: 1000, complexity: 1.0, testSec: null },
    { i: 2, a: "zd", total: 1500, complexity: 1.1, testSec: 60 },
    { i: 3, a: "zd", total: 2200, complexity: 1.2, testSec: null },
    { i: 4, a: "zf", total: 2500, complexity: 1.15, testSec: 50 },
    { i: 5, a: "zf", total: 2000, complexity: 1.05, testSec: null },
    { i: 6, a: "zd", total: 3500, complexity: 1.3, testSec: null },
    { i: 7, a: "zd", total: 3500, complexity: 1.3, testSec: 70 },
  ];
  const totalMetric = {
    key: "total",
    higherIsWorse: false,
    fmtShort: (v) => `${Math.round(v)}`,
    fmtDelta: (d) => `${d > 0 ? "+" : ""}${d}`,
  };
  const authorMap = {
    zd: { name: "政东", color: "#2383e2", initials: "政" },
    zf: { name: "泽丰", color: "#0f7b6c", initials: "泽" },
  };

  // Window starting at #2 (localStart=0 should still use global #1 as baseline)
  const list = allCommits.slice(1);
  const xAt = (_c, idx) => 60 + idx * 140;
  const pins = buildAuthorRunPins(list, allCommits, totalMetric, xAt, 2500, null);
  assert.equal(pins.length, 3);
  assert.deepEqual(
    pins.map((p) => ({ author: p.authorId, end: p.c.i, count: p.count, delta: p.delta })),
    [
      { author: "zd", end: 3, count: 2, delta: 1200 },
      { author: "zf", end: 5, count: 2, delta: -200 },
      { author: "zd", end: 7, count: 2, delta: 1500 },
    ]
  );

  // Cumulative batch label formatting and polarity
  const l0 = pinLabelForRun(totalMetric, pins[0], authorMap.zd);
  const l1 = pinLabelForRun(totalMetric, pins[1], authorMap.zf);
  assert.equal(l0.text, "政东 +1.2k");
  assert.equal(l0.isGood, false);
  assert.equal(l1.text, "泽丰 -200");
  assert.equal(l1.isGood, true);

  // authorFilter keeps separate runs instead of merging across other authors
  const zdOnly = buildAuthorRunPins(list, allCommits, totalMetric, xAt, 2500, "zd");
  assert.equal(zdOnly.length, 2);
  assert.deepEqual(zdOnly.map((p) => p.c.i), [3, 7]);

  // Sparse metric anchors on last measured commit inside run and diffs against previous measured commit
  const sparseMetric = {
    key: "testSec",
    sparse: true,
    higherIsWorse: true,
    fmtShort: (v) => `${v}s`,
    fmtDelta: (d) => `${d > 0 ? "+" : ""}${d}s`,
  };
  const sparsePins = buildAuthorRunPins(list, allCommits, sparseMetric, xAt, 30, null);
  assert.deepEqual(
    sparsePins.map((p) => ({ author: p.authorId, end: p.c.i, delta: p.delta })),
    [
      { author: "zd", end: 2, delta: null },
      { author: "zf", end: 4, delta: -10 },
      { author: "zd", end: 7, delta: 20 },
    ]
  );

  // Tight horizontal spacing degrades colliding lower-priority runs to avatar-only dots without dropping them
  const tightXAt = (_c, idx) => 60 + idx * 12;
  const tightPins = buildAuthorRunPins(list, allCommits, totalMetric, tightXAt, 2500, null);
  const ptByLocal = list.map((c, idx) => ({ x: tightXAt(c, idx), y: 120, c }));
  const laidOut = layoutAvatarPins(tightPins, ptByLocal, totalMetric, authorMap, 58, 220, 24, () => 88);
  assert.equal(laidOut.length, 3);
  assert.equal(laidOut.filter((x) => x.mode === "pill").length, 1);
  assert.equal(laidOut.filter((x) => x.mode === "dot").length, 2);
});

test("DuplicationTracker detects normalized cross-file clones, stays exact across incremental edits/deletes, and filters boilerplate", () => {
  const mkBlock = (label, offset) =>
    [
      `// comment ${label}`,
      `func render${label}(cfg *Config, items []string) string {`,
      `\tvar sb strings.Builder`,
      `\tsb.WriteString("Header ${label} section title\\n")`,
      `\tfor idx, item := range items {`,
      `\t\tif strings.TrimSpace(item) == "" {`,
      `\t\t\tcontinue`,
      `\t\t}`,
      `\t\tweight := idx * ${offset + 3} + ${offset + 11}`,
      `\t\tfmt.Fprintf(&sb, "- [%d] %s (w=%d)\\n", idx+1, item, weight)`,
      `\t\tif weight > ${offset + 100} {`,
      `\t\t\tsb.WriteString("overflow marker line for ${label}\\n")`,
      `\t\t}`,
      `\t}`,
      `\tfooter := fmt.Sprintf("Total rendered entries: %d", len(items))`,
      `\tsb.WriteString(footer + "\\n")`,
      `\treturn sb.String()`,
      `}`,
    ].join("\n");

  const dupA = extractDupShingles((`package a\n\n` + mkBlock("Zh", 1)).split("\n"));
  const dupB = extractDupShingles((`package b\n\n` + mkBlock("En", 9)).split("\n"));
  const uniqC = extractDupShingles(
    [
      "package c",
      "func uniqueCalc(values []float64) float64 {",
      "\tacc := 1.0",
      "\tfor _, v := range values {",
      "\t\tacc = acc*0.5 + math.Sqrt(math.Abs(v)+1.0)",
      "\t}",
      "\treturn acc",
      "}",
    ].join("\n").split("\n")
  );

  // Note: function name differs ("renderZh" vs "renderEn"), but the 12+ body lines match after string/num normalization
  const tracker = new DuplicationTracker();
  tracker.updateFile("internal/a/zh.go", dupA);
  tracker.updateFile("internal/b/en.go", dupB);
  tracker.updateFile("internal/c/uniq.go", uniqC);

  const s1 = tracker.getSummary();
  assert.ok(s1.dupLines >= 24, `expected >=24 dupLines across both files, got ${s1.dupLines}`);
  assert.ok(s1.dupRate > 50, `expected >50% dupRate, got ${s1.dupRate}`);

  const pairs = tracker.getTopPairs({ top: 5 });
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].fileA, "internal/a/zh.go");
  assert.equal(pairs[0].fileB, "internal/b/en.go");
  assert.equal(pairs[0].kind, "Go");
  assert.ok(pairs[0].dupLines >= 12);
  assert.ok(pairs[0].similarity >= 70);

  // Incremental delete of file B should drop dupLines back to 0
  tracker.updateFile("internal/b/en.go", null);
  assert.equal(tracker.getSummary().dupLines, 0);
  assert.equal(tracker.getTopPairs({ top: 5 }).length, 0);

  // Common boilerplate appearing in > DUP_MAX_IDIOM_FILES files must be ignored
  const idiomTracker = new DuplicationTracker();
  for (let i = 0; i < DUP_MAX_IDIOM_FILES + 2; i++) {
    idiomTracker.updateFile(`internal/p${i}/f.go`, extractDupShingles((`package p${i}\n\n` + mkBlock("Same", i)).split("\n")));
  }
  assert.equal(idiomTracker.getSummary().dupLines, 0, "idiom across >max files should be excluded");
  assert.equal(idiomTracker.getTopPairs({ top: 5 }).length, 0);

  // End-to-end workspace scan + hotspot report directory filter
  const repo = makeTempRepo({
    "AGENTS.md": "# ok\n",
    "internal/engine/zh.go": `package engine\n\n` + mkBlock("Zh", 1) + "\n",
    "internal/engine/en.go": `package engine\n\n` + mkBlock("En", 9) + "\n",
    "internal/other/x.go": `package other\nfunc Small() int { return 1 }\n`,
  });
  try {
    const scan = scanWorkspace(repo.dir, { files: repo.files });
    assert.ok(scan.summary.dupRate > 0);
    const reportAll = buildHotspotReport(scan, { top: 10 });
    assert.equal(reportAll.duplicates.length, 1);
    const reportOther = buildHotspotReport(scan, { top: 10, dir: "internal/other" });
    assert.equal(reportOther.duplicates.length, 0);
  } finally {
    repo.cleanup();
  }
});

test("ratchet gate blocks total boot docs bloat even when AGENTS.md alone is under limit", () => {
  const repo = makeTempRepo({
    "AGENTS.md": "# Rules\n" + "a".repeat(8 * 1024),
    "DESIGN.md": "# Design\n" + "b".repeat(8 * 1024),
    "CONTRIBUTING.md": "# Contributing\n" + "c".repeat(2 * 1024),
    "internal/a/a.go": goFile("a", [{ name: "Small", lines: 20 }]),
  });
  try {
    const baseScan = scanWorkspace(repo.dir, { files: repo.files });
    const ratchet = buildInitialRatchet(baseScan, DEFAULT_LIMITS);
    assert.equal(evaluateRatchet(baseScan, ratchet).passed, true);

    // Grow DESIGN.md so total bootKB > 24 KB while AGENTS.md stays at 8 KB (< 14 KB)
    fs.writeFileSync(path.join(repo.dir, "DESIGN.md"), "# Design\n" + "b".repeat(16 * 1024));
    const bloatedScan = scanWorkspace(repo.dir, { files: repo.files });
    const res = evaluateRatchet(bloatedScan, ratchet);
    assert.equal(res.passed, false);
    const rules = new Set(res.violations.map((v) => v.rule));
    assert.equal(rules.has("agents-md-size"), false, "AGENTS.md alone is still under limit");
    assert.equal(rules.has("boot-docs-size"), true, "total boot docs should trigger boot-docs-size");
  } finally {
    repo.cleanup();
  }
});

test("coupling analyzer ignores comments/strings and separates net cross-module edges from healthy assembly/foundation edges", () => {
  const srcLines = [
    "package relay",
    "// -ldflags \"-X github.com/meow-club/clowder-ai-air/internal/relay.DefaultOfficialRelayURL=...\"",
    "/* block comment github.com/meow-club/clowder-ai-air/internal/fake */",
    'import alias "github.com/meow-club/clowder-ai-air/internal/procutil"',
    "import (",
    '\t// "github.com/meow-club/clowder-ai-air/internal/commented"',
    '\t"github.com/meow-club/clowder-ai-air/internal/store"',
    ")",
    'const doc = "github.com/meow-club/clowder-ai-air/internal/notanimport"',
  ];
  assert.deepEqual(analyzeGoSources(new Map([["a.go", srcLines.join("\n")]])).get("a.go").Imports, ["internal/procutil", "internal/store"]);

  const graph = analyzeCouplingGraph(
    new Set([
      "internal/server->internal/engine",
      "internal/server->internal/accounts",
      "internal/localserver->internal/server",
      "internal/localserver->internal/accounts",
      "internal/accounts->internal/procutil",
      "internal/accounts->internal/usage",
      "internal/store->internal/i18n",
      "internal/store->internal/runtime",
      "internal/runtime->internal/procutil",
    ])
  );
  assert.equal(graph.totalEdges, 9);
  assert.deepEqual(graph.netEdges, [
    "internal/accounts->internal/usage",
    "internal/localserver->internal/accounts",
    "internal/store->internal/runtime",
  ]);
  assert.equal(graph.coupling, 3);
  assert.equal(graph.maxDepth, 4);

  // Verify ratchet blocks maxChainDepth growth and strictly tightens downward
  const repo = makeTempRepo({
    "AGENTS.md": "# ok\n",
    "internal/a/a.go": goFile("a", [{ name: "F", lines: 10 }], ["internal/b"]),
    "internal/b/b.go": goFile("b", [{ name: "F", lines: 10 }]),
  });
  try {
    const baseScan = scanWorkspace(repo.dir, { files: repo.files });
    const ratchet = buildInitialRatchet(baseScan, DEFAULT_LIMITS);
    assert.equal(ratchet.limits.maxChainDepth, 2);

    fs.mkdirSync(path.join(repo.dir, "internal/c"), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, "internal/c/c.go"), goFile("c", [{ name: "F", lines: 10 }], ["internal/a"]));
    const deeper = scanWorkspace(repo.dir, { files: [...repo.files, "internal/c/c.go"] });
    const res = evaluateRatchet(deeper, ratchet);
    assert.equal(res.passed, false);
    assert.ok(res.violations.some((v) => v.rule === "coupling-depth"), "should block deeper dependency chain");

    // Slimming chain from 3 -> 2 tightens maxChainDepth
    const deepRatchet = buildInitialRatchet(deeper, DEFAULT_LIMITS);
    assert.equal(deepRatchet.limits.maxChainDepth, 3);
    const { next, tightened } = computeRatcheted(baseScan, deepRatchet);
    assert.ok(tightened >= 1);
    assert.equal(next.limits.maxChainDepth, 2);
  } finally {
    repo.cleanup();
  }
});

test("TS/TSX scanner handles JSX text, generics, callbacks and stable ratchet keys across line shifts", (t) => {
  const makeBigTsx = (topCommentLines, extraEffectLines = 0, extraArrow = false) => {
    const pad = (n, prefix = "  const v") => Array.from({ length: n }, (_, i) => `${prefix}${i} = ${i};`).join("\n");
    return [
      "// header\n".repeat(topCommentLines).trimEnd(),
      'import { useEffect, useState } from "react";',
      "export function monitor(): () => void {",
      "  const ratio = 10 / 2 / 5;",
      "  const re = /foo\\/bar/g;",
      "  return () => { void ratio; void re; };",
      "}",
      "export function Widget(L: <T>(zh: T, en: T) => T) {",
      "  const [n] = useState(0);",
      "  useEffect(() => {",
      pad(200 + extraEffectLines, "    const e"),
      "    if (n > 0) { void L('a', 'b'); }",
      "  }, [n]);",
      "  return (",
      "    <div>",
      "      don't useState() // not a comment /* still text */",
      "      {`tpl ${n > 0 ? `nested ${n}` : 'ok'}`}",
      "    </div>",
      "  );",
      "}",
      extraArrow
        ? `export const NewBig = (flag: boolean) =>\n  flag ? (\n    <div>\n${Array.from({ length: 198 }, (_, i) => `      <span>${i}</span>`).join("\n")}\n    </div>\n  ) : null;`
        : "",
    ].join("\n") + "\n";
  };

  const repo = makeTempRepo({
    "AGENTS.md": "# ok\n",
    "web/src/components/Widget.tsx": makeBigTsx(0),
  });
  t.after(repo.cleanup);

  const baseScan = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(baseScan.summary.webLongFuncs, 2, "Widget and its 203-line useEffect callback should both be tracked");
  assert.equal(baseScan.webComponents.get("web/src/components/Widget.tsx").states, 1, "JSX text useState() must not be counted");
  assert.equal(baseScan.webComponents.get("web/src/components/Widget.tsx").effects, 1);
  assert.ok(baseScan.webFuncs.has("web/src/components/Widget.tsx::Widget"));
  assert.ok(baseScan.webFuncs.has("web/src/components/Widget.tsx::useEffect()"));

  const ratchet = buildInitialRatchet(baseScan, DEFAULT_LIMITS);
  assert.equal(evaluateRatchet(baseScan, ratchet).passed, true);

  // Inserting 10 comment lines at top shifts physical line numbers but must NOT trip the ratchet
  fs.writeFileSync(path.join(repo.dir, "web/src/components/Widget.tsx"), makeBigTsx(10));
  assert.equal(evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), ratchet).passed, true);

  // Growing the legacy callback beyond +20 buffer trips legacy-web-func-growth
  fs.writeFileSync(path.join(repo.dir, "web/src/components/Widget.tsx"), makeBigTsx(0, 25));
  const growRes = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), ratchet);
  assert.equal(growRes.passed, false);
  assert.ok(growRes.violations.some((v) => v.rule === "legacy-web-func-growth"));

  // Adding a brand-new >=200-line implicit-return arrow component trips new-web-long-func
  fs.writeFileSync(path.join(repo.dir, "web/src/components/Widget.tsx"), makeBigTsx(0, 0, true));
  const newRes = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), ratchet);
  assert.equal(newRes.passed, false);
  assert.ok(newRes.violations.some((v) => v.rule === "new-web-long-func"));

  // A 199-line arrow component is below the unified 200-line threshold and passes cleanly
  const under200 = [
    'export const Ok199 = (flag: boolean) =>',
    '  flag ? (',
    '    <div>',
    ...Array.from({ length: 194 }, (_, i) => `      <span>${i}</span>`),
    '    </div>',
    '  ) : null;',
  ].join("\n") + "\n";
  fs.writeFileSync(path.join(repo.dir, "web/src/components/Widget.tsx"), under200);
  const okScan = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(okScan.summary.webLongFuncs, 0);
  assert.equal(evaluateRatchet(okScan, {}).passed, true);

  // Slimming down graduates webFuncs and computeRatcheted tightens downward
  fs.writeFileSync(path.join(repo.dir, "web/src/components/Widget.tsx"), "export function Widget() { return null; }\n");
  const slimScan = scanWorkspace(repo.dir, { files: repo.files });
  const { next, tightened } = computeRatcheted(slimScan, ratchet);
  assert.ok(tightened >= 2);
  assert.deepEqual(next.webFuncs, {});
});

test("web module coupling gate separates healthy assembly/foundation edges from net coupling and cycles", (t) => {
  const repo = makeTempRepo({
    "AGENTS.md": "# ok\n",
    "web/src/App.tsx": 'import { Shell } from "./components/app/Shell";\nexport function App() { return Shell(); }\n',
    "web/src/components/app/Shell.tsx": 'import { Chat } from "../chat/Chat";\nexport function Shell() { return Chat(); }\n',
    "web/src/components/chat/Chat.tsx": [
      'import { Btn } from "../ui/Btn";',
      'import { fmt } from "@/lib/fmt";',
      '// import { fake } from "../sidebar/Fake";',
      'const s = "import \'../sidebar/Fake2\'";',
      "export function Chat() { return Btn() + fmt() + s; }",
    ].join("\n") + "\n",
    "web/src/components/ui/Btn.tsx": 'import { fmt } from "../../lib/fmt";\nexport function Btn() { return fmt(); }\n',
    "web/src/lib/fmt.ts": 'export function fmt() { return "ok"; }\n',
  });
  t.after(repo.cleanup);

  const cleanScan = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(cleanScan.summary.webTotalCouplingEdges, 5);
  assert.equal(cleanScan.summary.webCouplingEdges, 0, "assembly -> domain -> ui/lib edges are all healthy");
  assert.equal(cleanScan.summary.webCycleNodes, 0);

  const cleanRatchet = buildInitialRatchet(cleanScan, DEFAULT_LIMITS);
  assert.equal(evaluateRatchet(cleanScan, cleanRatchet).passed, true);

  // Introduce inverted dependency lib -> chat (creates both a net coupling edge and a 2-node cycle)
  fs.writeFileSync(
    path.join(repo.dir, "web/src/lib/fmt.ts"),
    'export { Chat } from "../components/chat/Chat";\nexport function fmt() { return "ok"; }\n'
  );
  const cyclicScan = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(cyclicScan.summary.webCouplingEdges, 1);
  assert.equal(cyclicScan.summary.webCycleNodes, 3, "chat, ui, and lib form a 3-node SCC");

  const cyclicRes = evaluateRatchet(cyclicScan, cleanRatchet);
  assert.equal(cyclicRes.passed, false);
  const rules = new Set(cyclicRes.violations.map((v) => v.rule));
  assert.ok(rules.has("web-coupling-edges"));
  assert.ok(rules.has("web-coupling-cycles"));
  assert.ok(rules.has("web-foundation-reverse-dep"), "lib -> chat must also trigger foundation reverse-dep hard gate");

  // Hard zero-cycle gate cannot be relaxed even if ratchet.limits.maxWebCycleNodes is raised or omitted
  const relaxedCycleRes = evaluateRatchet(cyclicScan, { limits: { maxWebCycleNodes: 99 } });
  assert.equal(relaxedCycleRes.passed, false);
  assert.ok(relaxedCycleRes.violations.some((v) => v.rule === "web-coupling-cycles"));
  assert.ok(relaxedCycleRes.violations.some((v) => v.rule === "web-foundation-reverse-dep"));

  // Ratchet always locks maxWebCycleNodes at 0 and tightens net coupling edges back to 0
  const cyclicRatchet = buildInitialRatchet(cyclicScan, DEFAULT_LIMITS);
  assert.equal(cyclicRatchet.limits.maxWebCycleNodes, 0);
  const { next, tightened } = computeRatcheted(cleanScan, cyclicRatchet);
  assert.ok(tightened >= 1);
  assert.equal(next.limits.maxWebCouplingEdges, 0);
  assert.equal(next.limits.maxWebCycleNodes, 0);
});

test("web foundation reverse-dep hard gate enforces lib -> nothing and ui -> lib only", (t) => {
  const repo = makeTempRepo({
    "AGENTS.md": "# ok\n",
    "web/src/lib/a.ts": 'import { b } from "./b";\nexport const a = b;\n',
    "web/src/lib/b.ts": 'export const b = 1;\n',
    "web/src/ui/Btn.tsx": 'import { a } from "../lib/a";\nexport function Btn() { return a; }\n',
    "web/src/components/chat/Chat.tsx": 'import { Btn } from "../../ui/Btn";\nexport function Chat() { return Btn(); }\n',
    "web/src/hooks/useChat.ts": 'export const useChat = () => 1;\n',
  });
  t.after(repo.cleanup);

  const clean = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(clean.summary.webFoundationViolations, 0);
  assert.equal(evaluateRatchet(clean, buildInitialRatchet(clean, DEFAULT_LIMITS)).passed, true);

  // 1) web/src/lib must not import web/src/ui
  fs.writeFileSync(
    path.join(repo.dir, "web/src/lib/b.ts"),
    'import { Btn } from "../ui/Btn";\nexport const b = Btn();\n'
  );
  const libToUi = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(libToUi.summary.webFoundationViolations, 1);
  assert.equal(libToUi.webFoundationViolations[0].fromFile, "web/src/lib/b.ts");
  assert.equal(libToUi.webFoundationViolations[0].toFile, "web/src/ui/Btn.tsx");
  assert.ok(evaluateRatchet(libToUi, {}).violations.some((v) => v.rule === "web-foundation-reverse-dep"));

  // 2) web/src/ui must not import domain components or hooks (even without forming a cycle)
  fs.writeFileSync(path.join(repo.dir, "web/src/lib/b.ts"), "export const b = 1;\n");
  fs.writeFileSync(
    path.join(repo.dir, "web/src/ui/Btn.tsx"),
    'import { useChat } from "../hooks/useChat";\nexport function Btn() { return useChat(); }\n'
  );
  const uiToHooks = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(uiToHooks.summary.webCycleNodes, 0, "no cycle formed, but still violates layering");
  assert.equal(uiToHooks.summary.webFoundationViolations, 1);
  const uiRes = evaluateRatchet(uiToHooks, {});
  assert.equal(uiRes.passed, false);
  assert.ok(uiRes.violations.some((v) => v.rule === "web-foundation-reverse-dep" && v.target === "web/src/ui/Btn.tsx"));
});

test("web import resolver maps ESM .js/.jsx extensions and static template dynamic imports into both cycle and foundation gates", (t) => {
  const repo = makeTempRepo({
    "AGENTS.md": "# ok\n",
    "web/src/lib/auditProbe.ts": 'import { readValue } from "../components/auditProbe.js";\nexport function getValue() { return readValue(); }\n',
    "web/src/components/auditProbe.ts": 'import { getValue } from "../lib/auditProbe";\nexport function readValue() { return getValue(); }\n',
    "web/src/ui/LazyBtn.tsx": 'export async function load(name: string) { const dyn = import(`./${name}`); void dyn; return import(`../components/auditProbe.js`); }\n',
  });
  t.after(repo.cleanup);

  const scan = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(scan.summary.webCycleNodes, 2, ".js -> .ts specifier must still detect lib <-> components cycle");
  assert.equal(scan.summary.webFoundationViolations, 2, "both .js import from lib and template dynamic import from ui must be caught");
  assert.deepEqual(
    scan.webFoundationViolations.map((v) => `${v.fromFile}->${v.toFile}`),
    [
      "web/src/lib/auditProbe.ts->web/src/components/auditProbe.ts",
      "web/src/ui/LazyBtn.tsx->web/src/components/auditProbe.ts",
    ],
  );
  const res = evaluateRatchet(scan, { limits: { maxWebCycleNodes: 0, maxWebCouplingEdges: 0 } });
  assert.equal(res.passed, false);
  const rules = new Set(res.violations.map((v) => v.rule));
  assert.ok(rules.has("web-coupling-cycles"));
  assert.ok(rules.has("web-foundation-reverse-dep"));

  // Interpolated dynamic template import alone produces zero false-positive edges or violations
  fs.writeFileSync(path.join(repo.dir, "web/src/lib/auditProbe.ts"), "export function getValue() { return 1; }\n");
  fs.writeFileSync(
    path.join(repo.dir, "web/src/ui/LazyBtn.tsx"),
    'export async function load(name: string) { return import(`./${name}`); }\n',
  );
  const clean = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(clean.summary.webCycleNodes, 0);
  assert.equal(clean.summary.webFoundationViolations, 0);
  assert.equal(evaluateRatchet(clean, buildInitialRatchet(clean, DEFAULT_LIMITS)).passed, true);
});

test("module suffixes reach the workspace graph even when the cycle limit is relaxed", (t) => {
  for (const [spec, ext] of [["js", "ts"], ["jsx", "tsx"], ["mjs", "mts"], ["cjs", "cts"]]) {
    const repo = makeTempRepo({
      "web/src/lib/a.ts": `import { b } from "../components/b.${spec}"; export function a() { return b(); }`,
      [`web/src/components/b.${ext}`]: 'import { a } from "../lib/a"; export function b() { return a; }',
    });
    t.after(repo.cleanup);
    const scan = scanWorkspace(repo.dir, { files: repo.files });
    const result = evaluateRatchet(scan, { limits: { maxWebCycleNodes: 99 } });
    assert.equal(scan.summary.webCycleNodes, 2, spec);
    assert.ok(result.violations.some(v => v.rule === "web-coupling-cycles"), spec);
    assert.ok(result.violations.some(v => v.rule === "web-foundation-reverse-dep"), spec);
  }
});

test("debt-markers gate counts oxlint-disable directives independently without TODO/FIXME", (t) => {
  const repo = makeTempRepo({
    "AGENTS.md": "# ok\n",
    "web/src/lib/clean.ts": "export const value = 1;\n",
  });
  t.after(repo.cleanup);

  const base = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(base.summary.debtMarkers, 0);
  const ratchet = buildInitialRatchet(base, DEFAULT_LIMITS);
  assert.equal(ratchet.limits.maxDebtMarkers, 0);

  fs.writeFileSync(
    path.join(repo.dir, "web/src/lib/clean.ts"),
    [
      "// oxlint-disable-next-line no-unused-vars",
      "export const value = 1;",
      "/* oxlint-disable */",
      "",
    ].join("\n"),
  );
  const withDisable = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(withDisable.summary.debtMarkers, 2);
  const res = evaluateRatchet(withDisable, ratchet);
  assert.equal(res.passed, false);
  const rules = new Map(res.violations.map((v) => [v.rule, v.actual]));
  assert.equal(rules.get("code-debt-markers"), 2);
  assert.equal(rules.get("debt-markers"), 2);
});

test("dup-lines ratchet blocks new cross-file copy-paste and tightens strictly downward", (t) => {
  const mkDup = (tag) =>
    [
      `export function build${tag}(items: string[], limit: number): string[] {`,
      `  const out: string[] = [];`,
      `  const seen = new Set<string>();`,
      `  for (let i = 0; i < items.length; i += 1) {`,
      `    const raw = items[i].trim();`,
      `    if (!raw || raw.startsWith("#")) continue;`,
      `    const normalized = raw.toLowerCase().replace(/\\s+/g, "-");`,
      `    if (seen.has(normalized)) continue;`,
      `    seen.add(normalized);`,
      `    const clipped = normalized.length > limit ? normalized.slice(0, limit) + "..." : normalized;`,
      `    const tagged = clipped + "::" + String(i + 1);`,
      `    out.push(tagged);`,
      `    if (out.length >= limit * 2) break;`,
      `  }`,
      `  const sorted = out.sort((a, b) => a.localeCompare(b));`,
      `  return sorted.slice(0, Math.max(1, limit));`,
      `}`,
    ].join("\n") + "\n";

  const repo = makeTempRepo({
    "AGENTS.md": "# ok\n",
    "web/src/lib/a.ts": mkDup("Alpha"),
    "web/src/lib/b.ts": "export function uniqueB(x: number): number { return x * 2 + 1; }\n",
  });
  t.after(repo.cleanup);

  const cleanScan = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(cleanScan.summary.dupLines, 0);
  const cleanRatchet = buildInitialRatchet(cleanScan, DEFAULT_LIMITS);
  assert.equal(cleanRatchet.limits.maxDupLines, 0);
  assert.equal(evaluateRatchet(cleanScan, cleanRatchet).passed, true);

  // Copy-paste the normalized block into b.ts -> dup-lines ratchet fails
  fs.writeFileSync(path.join(repo.dir, "web/src/lib/b.ts"), mkDup("Beta"));
  const dupScan = scanWorkspace(repo.dir, { files: repo.files });
  assert.ok(dupScan.summary.dupLines >= 24);
  const dupRes = evaluateRatchet(dupScan, cleanRatchet);
  assert.equal(dupRes.passed, false);
  assert.ok(dupRes.violations.some((v) => v.rule === "dup-lines" && v.message.includes("web/src/lib/a.ts")));

  // Tightening ratchet lowers maxDupLines back to 0 when duplication is removed
  const dupRatchet = buildInitialRatchet(dupScan, DEFAULT_LIMITS);
  assert.equal(dupRatchet.limits.maxDupLines, dupScan.summary.dupLines);
  const { next, tightened } = computeRatcheted(cleanScan, dupRatchet);
  assert.ok(tightened >= 1);
  assert.equal(next.limits.maxDupLines, 0);
});

test("Go AST performance gate catches loop anti-patterns, leaked tickers, import aliases, and respects perf:allow with reason", (t) => {
  const repo = makeTempRepo({
    "AGENTS.md": "# ok\n",
    "internal/perfcase/bad.go": [
      "package perfcase",
      "import (",
      '\t"context"',
      '\t"database/sql"',
      '\t"net/url"',
      '\tex "os/exec"',
      '\tre "regexp"',
      '\ttm "time"',
      ")",
      "func Bad(ctx context.Context, db *sql.DB, items []string, u *url.URL) string {",
      "\t_ = tm.NewTicker(tm.Second)",
      "\tout := \"\"",
      "\tfor _, it := range items {",
      "\t\t_ = u.Query()", // 0-arg url.Query() must NOT trigger loop-sql-query
      "\t\t_ = re.MustCompile(it)",
      "\t\t_, _ = db.QueryContext(ctx, \"SELECT 1\")",
      "\t\t_ = ex.Command(it)",
      "\t\tout += it",
      "\t}",
      "\treturn out",
      "}",
      "func SafeFactory() *tm.Ticker { return tm.NewTicker(tm.Second) }",
      "func TwoTickersOneLeaked() {",
      "\tt1 := tm.NewTicker(tm.Second)",
      "\tdefer t1.Stop()",
      "\tt2 := tm.NewTicker(tm.Second)",
      "\t_ = t2",
      "}",
      "func SafeStopAndEarlyReturn(items []string, delta string) string {",
      "\tt := tm.NewTicker(tm.Second)",
      "\tdefer t.Stop()",
      "\tvar acc string",
      "\tfor _, it := range items {",
      "\t\tif it == \"hit\" {",
      "\t\t\tacc += delta",
      "\t\t\treturn acc",
      "\t\t}",
      "\t}",
      "\treturn acc",
      "}",
      "func SafeWithAllow(ctx context.Context, db *sql.DB, items []string) {",
      "\tfor _, it := range items {",
      "\t\t// perf:allow", // empty reason must NOT exempt
      "\t\t_, _ = db.QueryRowContext(ctx, \"SELECT 1\"), it",
      "\t}",
      "\tfor _, it := range items {",
      "\t\t// perf:allow chunked batch query",
      "\t\t_, _ = db.QueryRowContext(ctx, \"SELECT 1\"), it",
      "\t}",
      "}",
      "",
    ].join("\n"),
  });
  t.after(repo.cleanup);

  const scan = scanWorkspace(repo.dir, { files: repo.files });
  const rules = scan.goPerfIssues.map((i) => i.rule).sort();
  assert.deepEqual(rules, [
    "loop-regexp-compile",
    "loop-sql-query",
    "loop-sql-query",
    "loop-string-concat",
    "loop-subprocess",
    "ticker-no-stop",
    "ticker-no-stop",
  ]);

  const res = evaluateRatchet(scan, { limits: { maxGoLoopStringConcat: 0 } });
  assert.equal(res.passed, false);
  const vRules = new Set(res.violations.map((v) => v.rule));
  assert.ok(vRules.has("go-perf:ticker-no-stop"));
  assert.ok(vRules.has("go-perf:loop-regexp-compile"));
  assert.ok(vRules.has("go-perf:loop-sql-query"));
  assert.ok(vRules.has("go-perf:loop-subprocess"));
  assert.ok(vRules.has("go-perf:loop-string-concat"));

  // Tightening ratchet lowers maxGoLoopStringConcat when fixed
  const badRatchet = buildInitialRatchet(scan, DEFAULT_LIMITS);
  assert.equal(badRatchet.limits.maxGoLoopStringConcat, 1);
  fs.writeFileSync(path.join(repo.dir, "internal/perfcase/bad.go"), "package perfcase\nfunc Clean() {}\n");
  const cleanScan = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(cleanScan.summary.goHardPerfIssues, 0);
  assert.equal(cleanScan.summary.goLoopStringConcat, 0);
  const { next, tightened } = computeRatcheted(cleanScan, badRatchet);
  assert.ok(tightened >= 1);
  assert.equal(next.limits.maxGoLoopStringConcat, 0);
});

test("entry bundle budget measures only index.html entry assets and blocks over-budget gzip growth", (t) => {
  const repo = makeTempRepo({
    "web/dist/index.html": [
      "<!doctype html><html><head>",
      '<script type="module" src="/assets/index-abc.js"></script>',
      '<link rel="stylesheet" href="/assets/index-abc.css">',
      "</head></html>",
    ].join("\n"),
    "web/dist/assets/index-abc.js": "console.log('entry');\n",
    "web/dist/assets/index-abc.css": "body{color:#111}\n",
    "web/dist/assets/lazy-huge.js": "x".repeat(200_000),
  });
  t.after(repo.cleanup);

  const metrics = measureEntryBundle(path.join(repo.dir, "web/dist"));
  assert.equal(metrics.entryFiles.length, 2, "lazy chunk not referenced by index.html must be ignored");
  assert.equal(evaluateBundleBudget(metrics, { maxEntryJsGzipKB: 10, maxEntryCssGzipKB: 10 }).passed, true);

  const over = evaluateBundleBudget(metrics, { maxEntryJsGzipKB: 0.001, maxEntryCssGzipKB: 10 });
  assert.equal(over.passed, false);
  assert.equal(over.violations.length, 1);

  // Empty/unrecognized index.html without any JS entry asset must fail instead of reporting 0 KB PASS.
  fs.writeFileSync(path.join(repo.dir, "web/dist/index.html"), "<!doctype html><html><body>empty</body></html>");
  const emptyMetrics = measureEntryBundle(path.join(repo.dir, "web/dist"));
  const emptyRes = evaluateBundleBudget(emptyMetrics, { maxEntryJsGzipKB: 960, maxEntryCssGzipKB: 145 });
  assert.equal(emptyRes.passed, false);
  assert.equal(emptyRes.violations.length, 1);
});

test("bench record helpers parse Go bench output, merge same-commit Go/Web snapshots, and tolerate corrupt cache", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-bench-rec-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Missing and corrupt history files both degrade cleanly
  assert.deepEqual(loadBenchHistory(path.join(dir, "missing.json")), { version: 1, records: [] });
  const badPath = path.join(dir, "corrupt.json");
  fs.writeFileSync(badPath, "{not valid json", "utf8");
  assert.deepEqual(loadBenchHistory(badPath), { version: 1, records: [] });

  const sampleGoBench = [
    "BenchmarkBuildSummary3000Calls-10    20   50000000 ns/op   24000000 B/op   300000 allocs/op",
    "BenchmarkBuildSummary3000Calls-10    20   60000000 ns/op   26000000 B/op   320000 allocs/op",
    "BenchmarkACPParserLongReply-10       50   20000000 ns/op    25.50 MB/s   10000000 B/op   100000 allocs/op",
  ].join("\n");
  const goMap = goSummaryToMap(sampleGoBench);
  assert.equal(goMap.BuildSummary3000Calls.ns, 55000000);
  assert.equal(goMap.BuildSummary3000Calls.bytes, 25000000);
  assert.equal(goMap.BuildSummary3000Calls.allocs, 310000);
  assert.equal(goMap.ACPParserLongReply.mbps, 25.5);

  // Out-of-order insert + same-commit Go/Web merge preserves both maps and sorts chronologically
  let hist = { version: 1, records: [] };
  hist = mergeBenchRecord(hist, {
    hash: "bbbb222",
    fullHash: "bbbb222222222222",
    ts: 2000,
    msg: "second",
    go: { BuildSummary3000Calls: { ns: 10000000, bytes: 8000000, allocs: 50000 } },
  });
  hist = mergeBenchRecord(hist, {
    hash: "aaaa111",
    fullHash: "aaaa111111111111",
    ts: 1000,
    msg: "first",
    go: goMap,
  });
  hist = mergeBenchRecord(hist, {
    hash: "bbbb222",
    fullHash: "bbbb222222222222",
    ts: 2000,
    msg: "second",
    web: { streamScriptMs: 400, bootDomNodes: 800, streamHeapPeakMB: 120 },
  });
  assert.deepEqual(hist.records.map((r) => r.hash), ["aaaa111", "bbbb222"]);
  assert.equal(hist.records[1].go.BuildSummary3000Calls.ns, 10000000);
  assert.equal(hist.records[1].web.streamScriptMs, 400);
});

test("collect.mjs normalizes bench-history geometric-mean indices and handles missing history cleanly", (t) => {
  const repo = makeTempRepo({ "internal/a/a.go": "package a\nfunc OK() int { return 1 }\n" });
  t.after(repo.cleanup);
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgSign=false", ...args,
  ], { cwd: repo.dir });
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "init");

  const scripts = path.join(repo.dir, "scripts/health");
  fs.mkdirSync(scripts, { recursive: true });
  for (const f of ["collect.mjs", "churn.mjs", "analyzer.mjs", "ts_scan.mjs", "template.html", "health.css", "health.js", "scan.go"]) {
    fs.copyFileSync(new URL(f, import.meta.url), path.join(scripts, f));
  }

  // 1) Missing bench-history produces empty benchHistory cleanly
  execFileSync(process.execPath, [
    "scripts/health/collect.mjs", "--skip-ci", "--bench-history", path.join(repo.dir, "nonexistent.json"),
  ], { cwd: repo.dir, stdio: "pipe" });
  const emptyData = JSON.parse(fs.readFileSync(path.join(repo.dir, "dist/health/metrics.json"), "utf8"));
  assert.equal(emptyData.benchCount, 0);
  assert.deepEqual(emptyData.benchHistory, []);

  // 2) Multi-snapshot bench-history computes geometric-mean perfIdx & memIdx anchored at 1.00x
  const histPath = path.join(repo.dir, "bench-history.json");
  fs.writeFileSync(histPath, JSON.stringify({
    version: 1,
    records: [
      {
        hash: "1111aaa",
        fullHash: "1111aaa000",
        tag: "v1.0.0",
        ts: 1700000000,
        msg: "baseline",
        go: {
          BuildSummary3000Calls: { ns: 50000000, bytes: 20000000, allocs: 200000 },
          ACPParserLongReply: { ns: 20000000, bytes: 10000000, allocs: 100000 },
        },
        web: { streamScriptMs: 1000, bootDomNodes: 4000, streamHeapPeakMB: 200 },
      },
      {
        hash: "2222bbb",
        fullHash: "2222bbb000",
        tag: "opt",
        ts: 1700003600,
        msg: "2x faster & half memory",
        go: {
          BuildSummary3000Calls: { ns: 25000000, bytes: 10000000, allocs: 100000 },
          ACPParserLongReply: { ns: 10000000, bytes: 5000000, allocs: 50000 },
        },
        web: { streamScriptMs: 500, bootDomNodes: 2000, streamHeapPeakMB: 100 },
      },
    ],
  }), "utf8");

  execFileSync(process.execPath, [
    "scripts/health/collect.mjs", "--skip-ci", "--bench-history", histPath,
  ], { cwd: repo.dir, stdio: "pipe" });
  const data = JSON.parse(fs.readFileSync(path.join(repo.dir, "dist/health/metrics.json"), "utf8"));
  assert.equal(data.benchCount, 2);
  assert.equal(data.benchHistory[0].perfIdx, 1);
  assert.equal(data.benchHistory[0].memIdx, 1);
  assert.equal(data.benchHistory[1].perfIdx, 0.5);
  assert.equal(data.benchHistory[1].memIdx, 0.5);

  const html = fs.readFileSync(path.join(repo.dir, "dist/health/index.html"), "utf8");
  assert.ok(html.includes('id="structCabin"') && html.includes('id="perfCabin"'));
});

test("scanDocLinks validates governance doc relative links, ignores non-paths, and blocks missing/escaping targets", (t) => {
  // 1) Valid relative paths, images, #section and ?raw=1 pass
  const validRepo = makeTempRepo({
    "AGENTS.md": [
      "[design](DESIGN.md)",
      "[postmortem](docs/postmortem/README.md#section)",
      "[ui](docs/ui-review-cases.md?raw=1)",
    ].join("\n"),
    "DESIGN.md": "[engine](internal/engine/engine.go#L99999)\n![pic](docs/assets/demo.png)\n",
    "docs/ui-review-cases.md": "[agents](../AGENTS.md)\n",
    "docs/postmortem/README.md": "[case](pr1.md)\n",
    "docs/postmortem/pr1.md": "[eng](../../internal/engine/engine.go#L12345)\n",
    "docs/assets/demo.png": "png",
    "internal/engine/engine.go": "package engine\n",
  });
  t.after(validRepo.cleanup);
  const validScan = scanWorkspace(validRepo.dir, { files: validRepo.files });
  assert.deepEqual(validScan.docLinkIssues, []);
  assert.equal(evaluateRatchet(validScan, {}).passed, true);

  // 2) Missing target path and missing image fail with doc-broken-link and exact file:line
  const brokenRepo = makeTempRepo({
    "docs/postmortem/bad.md": [
      "# Bad",
      "[missing](../../internal/engine/missing.go)",
      "![missing-img](../../docs/assets/missing.png)",
    ].join("\n"),
  });
  t.after(brokenRepo.cleanup);
  const brokenScan = scanWorkspace(brokenRepo.dir, { files: brokenRepo.files });
  assert.equal(brokenScan.docLinkIssues.length, 2);
  const brokenRes = evaluateRatchet(brokenScan, {});
  assert.equal(brokenRes.passed, false);
  assert.deepEqual(
    brokenRes.violations.filter((v) => v.rule === "doc-broken-link").map((v) => v.target),
    ["docs/postmortem/bad.md:2", "docs/postmortem/bad.md:3"]
  );

  // 3) Fragile line anchors (#L99999) are NOT validated when target file exists
  assert.deepEqual(scanDocLinks(validRepo.dir, ["DESIGN.md"]), []);

  // 4) External URLs, anchors, fenced code blocks, inline code, and placeholders are ignored
  const ignoreRepo = makeTempRepo({
    "AGENTS.md": [
      "[gh](https://github.com/meow-club/clowder-ai-air)",
      "[mail](mailto:test@example.invalid)",
      "[anchor](#local-heading)",
      "[tpl](<placeholder>.md)",
      "[dyn](docs/${name}.md)",
      "[br](docs/{file}.md)",
      "[dots](docs/.../foo.md)",
      "inline `[fake](nope.md)` should be ignored",
      "```markdown",
      "[fenced](also-nope.md)",
      "```",
      "~~~md",
      "[tilde](tilde-nope.md)",
      "~~~",
    ].join("\n"),
  });
  t.after(ignoreRepo.cleanup);
  assert.deepEqual(scanDocLinks(ignoreRepo.dir, ignoreRepo.files), []);

  // 5) Path escaping repository root is blocked
  const escapeRepo = makeTempRepo({
    "docs/postmortem/escape.md": "[escape](../../../../etc/passwd)\n",
  });
  t.after(escapeRepo.cleanup);
  const escapeIssues = scanDocLinks(escapeRepo.dir, escapeRepo.files);
  assert.equal(escapeIssues.length, 1);
  assert.equal(escapeIssues[0].file, "docs/postmortem/escape.md");
  assert.equal(escapeIssues[0].line, 1);
  assert.equal(escapeIssues[0].target, "../../../../etc/passwd");

  // 6) Temp repo without governance docs returns empty issues cleanly
  const noDocRepo = makeTempRepo({
    "internal/a/a.go": "package a\nfunc OK() int { return 1 }\n",
  });
  t.after(noDocRepo.cleanup);
  const noDocScan = scanWorkspace(noDocRepo.dir, { files: noDocRepo.files });
  assert.deepEqual(noDocScan.docLinkIssues, []);
});

test("scanStoreTableColumns tracks effective columns across CREATE/ALTER/DROP and emits non-blocking wide-table warning at 40 cols", (t) => {
  const mkCols = (n) =>
    Array.from({ length: n }, (_, i) => `\tc${i + 1} TEXT NOT NULL DEFAULT ''`).join(",\n");

  // 1) 39 effective columns (38 in CREATE + 2 ADD - 1 DROP) + constraints + comments + virtual table -> below 40, zero warnings
  const underRepo = makeTempRepo({
    "AGENTS.md": "# ok\n",
    "internal/store/store_schema.go": [
      "package store",
      "const coreSchemaSQL = `",
      "CREATE TABLE IF NOT EXISTS wide_ok (",
      "\tid TEXT PRIMARY KEY, -- inline comment with , comma",
      "/* block comment col_fake TEXT, */",
      mkCols(37) + ",",
      "\tPRIMARY KEY (id),",
      "\tUNIQUE(id, c1),",
      "\tFOREIGN KEY (c1) REFERENCES other(id),",
      "\tCHECK (c1 != 'a,b'),",
      "\tCONSTRAINT chk_ok CHECK (c2 != '')",
      ");",
      "CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(content);",
      "`",
    ].join("\n"),
    "internal/store/store_migrations.go": [
      "package store",
      "var columnMigrationStatements = []string{",
      "\t// `ALTER TABLE wide_ok ADD COLUMN commented_out TEXT`,",
      "\t`ALTER TABLE wide_ok ADD COLUMN extra_a TEXT NOT NULL DEFAULT ''`,",
      "\t`ALTER TABLE wide_ok ADD COLUMN extra_b TEXT NOT NULL DEFAULT ''`,",
      "\t`ALTER TABLE wide_ok RENAME COLUMN extra_b TO extra_b_renamed`,",
      "\t`ALTER TABLE wide_ok DROP COLUMN c37`,",
      "}",
    ].join("\n"),
  });
  t.after(underRepo.cleanup);

  const underScan = scanWorkspace(underRepo.dir, { files: underRepo.files });
  assert.equal(underScan.storeTables.length, 1, "virtual table must be ignored");
  assert.equal(underScan.storeTables[0].table, "wide_ok");
  assert.equal(underScan.storeTables[0].cols, 39, "1 id + 37 c* + 2 ADD - 1 DROP = 39");
  assert.ok(underScan.storeTables[0].columns.includes("extra_b_renamed"));
  assert.ok(!underScan.storeTables[0].columns.includes("c37"));
  assert.ok(!underScan.storeTables[0].columns.includes("commented_out"));
  const underRes = evaluateRatchet(underScan, {});
  assert.equal(underRes.passed, true);
  assert.deepEqual(underRes.warnings, []);

  // 2) Adding 1 more column hits WIDE_TABLE_WARN_COLS (40) -> non-blocking warning, passed stays true, not persisted into ratchet.json
  fs.writeFileSync(
    path.join(underRepo.dir, "internal/store/store_migrations.go"),
    [
      "package store",
      "var columnMigrationStatements = []string{",
      "\t`ALTER TABLE wide_ok ADD COLUMN extra_a TEXT NOT NULL DEFAULT ''`,",
      "\t`ALTER TABLE wide_ok ADD COLUMN extra_b TEXT NOT NULL DEFAULT ''`,",
      "\t`ALTER TABLE wide_ok ADD COLUMN extra_c TEXT NOT NULL DEFAULT ''`,",
      "\t`ALTER TABLE wide_ok DROP COLUMN c37`,",
      "}",
    ].join("\n"),
  );
  const warnScan = scanWorkspace(underRepo.dir, { files: underRepo.files });
  assert.equal(warnScan.storeTables[0].cols, WIDE_TABLE_WARN_COLS);
  assert.equal(warnScan.summary.wideTableWarnings, 1);
  const warnRes = evaluateRatchet(warnScan, {});
  assert.equal(warnRes.passed, true, "wide-table warning must be non-blocking");
  assert.equal(warnRes.violations.length, 0);
  assert.equal(warnRes.warnings.length, 1);
  assert.equal(warnRes.warnings[0].rule, "wide-table-warn");
  assert.equal(warnRes.warnings[0].actual, 40);
  assert.equal(warnRes.warnings[0].limit, 40);

  // 3) wideTableWarnCols must NOT be overridden by or persisted into ratchet.json limits
  const ratchet = buildInitialRatchet(warnScan, DEFAULT_LIMITS);
  assert.equal(Object.prototype.hasOwnProperty.call(ratchet.limits, "wideTableWarnCols"), false);
  const overrideRes = evaluateRatchet(warnScan, { limits: { wideTableWarnCols: 99 } });
  assert.equal(overrideRes.passed, true);
  assert.equal(overrideRes.warnings.length, 1, "ratchet.limits.wideTableWarnCols must not silence wide-table warning");
  assert.equal(overrideRes.warnings[0].limit, WIDE_TABLE_WARN_COLS);
  const { next } = computeRatcheted(warnScan, { ...ratchet, limits: { ...ratchet.limits, wideTableWarnCols: 99 } });
  assert.equal(Object.prototype.hasOwnProperty.call(next.limits, "wideTableWarnCols"), false);

  // 4) Repo without store schema returns empty table list cleanly
  const noStoreRepo = makeTempRepo({ "internal/a/a.go": "package a\nfunc OK() {}\n" });
  t.after(noStoreRepo.cleanup);
  assert.deepEqual(scanStoreTableColumns(noStoreRepo.dir, noStoreRepo.files), []);
});

test("debt split ignores SkippedCount, isolates t.Skip to test files, and blocks codeDebtMarkers", () => {
  const bizSample = "package storage\nfunc Scan() int { w := 0; w += e.SkippedCount; return w }\n";
  assert.equal(countCodeDebtMarkers(bizSample), 0);
  assert.equal(countTestSkips(bizSample), 0);
  assert.equal(countDebtMarkers(bizSample, "internal/storage/scanner.go"), 0);

  const testSample = 'package storage\nimport "testing"\nfunc TestFoo(t *testing.T) { t.Skipf("os"); t.Skip("env") }\n';
  assert.equal(countCodeDebtMarkers(testSample), 0);
  assert.equal(countTestSkips(testSample), 2);
  assert.equal(countDebtMarkers(testSample, "internal/storage/scanner_test.go"), 2);

  const oxlintSample = "/* oxlint-disable no-explicit-any */\nexport const x = 1;\n";
  assert.equal(countCodeDebtMarkers(oxlintSample), 1);
  assert.equal(countDebtMarkers(oxlintSample, "web/src/a.ts"), 1);

  const fakeCleanScan = {
    summary: {
      debtMarkers: 2,
      codeDebtMarkers: 0,
      testSkips: 2,
      bigFiles: 0,
      couplingEdges: 0,
      maxChainDepth: 0,
      webCouplingEdges: 0,
      webCycleNodes: 0,
      webFoundationViolations: 0,
      dupLines: 0,
      goLoopStringConcat: 0,
      agentsKB: 1,
      bootKB: 1,
    },
    bizFiles: new Map(),
    goFuncs: new Map(),
    webFuncs: new Map(),
    webComponents: new Map(),
    goPerfIssues: [],
    docLinkIssues: [],
    storeTables: [],
    webFoundationViolations: [],
    webCycles: [],
  };
  const ratchet = buildInitialRatchet(fakeCleanScan, DEFAULT_LIMITS);
  assert.equal(ratchet.limits.maxCodeDebtMarkers, 0);
  assert.equal(ratchet.limits.maxDebtMarkers, 2);
  assert.equal(evaluateRatchet(fakeCleanScan, ratchet).passed, true);

  const dirtyScan = {
    ...fakeCleanScan,
    summary: { ...fakeCleanScan.summary, codeDebtMarkers: 1, debtMarkers: 3 },
  };
  const res = evaluateRatchet(dirtyScan, ratchet);
  assert.equal(res.passed, false);
  assert.ok(res.violations.some((v) => v.rule === "code-debt-markers"));
  assert.ok(res.violations.some((v) => v.rule === "debt-markers"));
});

test("health dashboard static guards: no fake 60fps/0 TBT fallbacks, no undefined CSS vars/badge-danger, no keyframes/setInterval", () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const tpl = fs.readFileSync(path.join(dir, "template.html"), "utf8");
  const css = fs.readFileSync(path.join(dir, "health.css"), "utf8");
  const js = fs.readFileSync(path.join(dir, "health.js"), "utf8");
  assert.ok(tpl.includes('data-cabin="evo"') && tpl.includes('id="evoCabin"'));
  assert.ok(!js.includes("?? 60"), "must not fall back to fake 60 fps");
  assert.ok(!js.includes("streamTbtMs ?? 0"), "must not fall back to fake 0 TBT");
  assert.ok(!js.includes("badge-danger"), "must use defined .badge-red instead of .badge-danger");
  assert.ok(!css.includes("@keyframes"), "must not add bare infinite @keyframes");
  assert.ok(!js.includes("setInterval("), "must not add setInterval timers");
  assert.ok(js.includes("requestAnimationFrame"), "resize handler should coalesce via single rAF");

  const definedVars = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
  const usedVars = [...css.matchAll(/var\(\s*(--[a-z0-9-]+)\b/gi)].map((m) => m[1]);
  const missingVars = [...new Set(usedVars.filter((v) => !definedVars.has(v)))];
  assert.deepEqual(missingVars, [], `undefined CSS custom properties in health.css: ${missingVars.join(", ")}`);
});

test("scanCompatSunsets enforces calendar retirement dates and warns within 14 days", (t) => {
  const repo = makeTempRepo({
    "AGENTS.md": "# ok\n",
    "internal/store/legacy.go": [
      "package store",
      "// compat(sunset: 2027-01-10): drop legacy field",
      "func KeepFuture() {}",
      "// compat(sunset: 2026-12-30): upcoming cleanup",
      "func WarnSoon() {}",
      "// compat(sunset: 2026-12-21): past due shim",
      "func Expired() {}",
      "// compat(sunset: 2027-02-30): impossible calendar date",
      "func BadDate() {}",
      `const ignoredLiteral = "compat(sunset: 2020-01-01)"`,
    ].join("\n"),
    "internal/store/legacy_test.go": "package store\n// compat(sunset: 2020-01-01): test files must be ignored\n",
    "scripts/deploy.sh": "# compat(sunset: 2026-12-22): due today is still warning not failure\n",
  });
  t.after(repo.cleanup);

  const markers = scanCompatSunsets(repo.dir, repo.files, "2026-12-22");
  assert.deepEqual(
    markers.map((m) => ({ file: m.file, sunset: m.sunset, status: m.status, daysLeft: m.daysLeft })),
    [
      { file: "internal/store/legacy.go", sunset: "2027-01-10", status: "active", daysLeft: 19 },
      { file: "internal/store/legacy.go", sunset: "2026-12-30", status: "soon", daysLeft: 8 },
      { file: "internal/store/legacy.go", sunset: "2026-12-21", status: "expired", daysLeft: -1 },
      { file: "internal/store/legacy.go", sunset: "2027-02-30", status: "invalid", daysLeft: null },
      { file: "scripts/deploy.sh", sunset: "2026-12-22", status: "soon", daysLeft: 0 },
    ],
  );

  const scan = scanWorkspace(repo.dir, { files: repo.files, nowDate: "2026-12-22" });
  const res = evaluateRatchet(scan, {});
  assert.equal(res.passed, false);
  const rules = res.violations.map((v) => v.rule).sort();
  assert.deepEqual(rules, ["compat-sunset-expired", "compat-sunset-invalid"]);
  assert.equal(res.warnings.filter((w) => w.rule === "compat-sunset-soon").length, 2);
  assert.equal(COMPAT_SUNSET_WARN_DAYS, 14);

  // Removing expired + invalid leaves only active + soon -> passes with advisory warnings.
  fs.writeFileSync(
    path.join(repo.dir, "internal/store/legacy.go"),
    "package store\n// compat(sunset: 2027-01-10): ok\nfunc KeepFuture() {}\n",
  );
  const cleanScan = scanWorkspace(repo.dir, { files: repo.files, nowDate: "2026-12-22" });
  const cleanRes = evaluateRatchet(cleanScan, {});
  assert.equal(cleanRes.passed, true);
  assert.equal(cleanRes.warnings.filter((w) => w.rule === "compat-sunset-soon").length, 1);
});

test("conserved metrics primitives cover all languages, routes, and squash inner fixes", () => {
  assert.equal(isNonTestSource("cmd/clowder-desktop/embedded_browser_darwin.m"), true);
  assert.equal(isNonTestSource("cmd/clowder-desktop/embedded_wk_darwin.h"), true);
  assert.equal(isNonTestSource("cmd/clowder-desktop/embedded_wk.js"), true);
  assert.equal(isNonTestSource("internal/library/mcp_parse.go"), true);
  assert.equal(isNonTestSource("internal/library/mcp_parse_test.go"), false);
  assert.equal(isNonTestSource("web/tests/foo.test.ts"), false);
  assert.equal(isNonTestSource("internal/server/webdist/app.js"), false);
  assert.equal(isNonTestSource("docs/ADR.md"), false);
  assert.equal(isNonTestSource("web/package.json"), false);

  assert.equal(subsystemOf("internal/library/mcp_parse.go"), "internal/library");
  assert.equal(subsystemOf("cmd/clowder-desktop/embedded_wk.js"), "cmd/clowder-desktop");
  assert.equal(subsystemOf("web/src/components/library/McpTab.tsx"), "web/src/components/library");
  assert.equal(subsystemOf("web/src/hooks/useTopicWorkbench.ts"), "web/src/hooks");

  const routeSample = [
    `// "GET /api/v1/commented"`,
    `s.mux.HandleFunc("GET /api/v1/health", s.handleHealth)`,
    `routes := map[string]handler{`,
    `  "POST /api/v1/memory/items/{id}/translate": s.memTranslate,`,
    `  "GET /api/v1/health": s.dup,`,
    `}`,
  ].join("\n");
  assert.deepEqual(extractHttpRoutes(routeSample), [
    "GET /api/v1/health",
    "POST /api/v1/memory/items/{id}/translate",
  ]);

  const squashBody = [
    "* feat(desktop): initial impl",
    "* fix(desktop): patch race",
    "* hotfix: guard nil pointer",
    "* chore: formatting",
  ].join("\n");
  assert.equal(countInnerFixCommits(squashBody), 2);
});

test("collect.mjs tracks conserved mass, public surface, ADR edits, and title-free churn", (t) => {
  const repo = makeTempRepo({
    "AGENTS.md": "# rules\n",
    "internal/server/routes.go": [
      "package server",
      "func reg() {",
      '  _ = "GET /api/v1/health"',
      "}",
      "",
    ].join("\n"),
    "cmd/clowder-desktop/bridge.m": Array.from({ length: 30 }, (_, i) => `int f${i}() { return ${i}; }`).join("\n") + "\n",
  });
  t.after(repo.cleanup);
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgSign=false", ...args,
  ], { cwd: repo.dir });
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "feat(init): initial files");

  // Commit 2: disguised as `feat:` (like squash merge), adds a route, edits ADR, and overwrites half of bridge.m
  fs.writeFileSync(
    path.join(repo.dir, "internal/server/routes.go"),
    'package server\nfunc reg() {\n  _ = "GET /api/v1/health"\n  _ = "POST /api/v1/items/translate"\n}\n',
  );
  fs.mkdirSync(path.join(repo.dir, "docs"), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, "docs/ADR.md"), "# ADR\n", { flag: "w" });
  fs.writeFileSync(
    path.join(repo.dir, "cmd/clowder-desktop/bridge.m"),
    Array.from({ length: 35 }, (_, i) => (i < 15 ? `int f${i}() { return ${i}; }` : `int g${i}() { return ${i * 2}; }`)).join("\n") + "\n",
  );
  git("add", ".");
  git("commit", "-qm", "feat(desktop): big squash feature\n\n* feat(desktop): core\n* fix(desktop): first patch\n* fix(desktop): second patch");

  const scripts = path.join(repo.dir, "scripts/health");
  fs.mkdirSync(scripts, { recursive: true });
  for (const f of ["collect.mjs", "churn.mjs", "analyzer.mjs", "ts_scan.mjs", "template.html", "health.css", "health.js", "scan.go"]) {
    fs.copyFileSync(new URL(f, import.meta.url), path.join(scripts, f));
  }
  execFileSync(process.execPath, ["scripts/health/collect.mjs", "--skip-ci"], {
    cwd: repo.dir, stdio: "pipe",
  });
  const data = JSON.parse(fs.readFileSync(path.join(repo.dir, "dist/health/metrics.json"), "utf8"));
  assert.equal(data.commits.length, 2);
  const [c1, c2] = data.commits;
  assert.equal(c1.routes, 1);
  assert.equal(c1.adrChanged, true);
  assert.equal(c1.modDelta["cmd/clowder-desktop"], 30);
  assert.equal(c2.routes, 2);
  assert.equal(c2.surface, 2);
  assert.equal(c2.adrChanged, true);
  assert.equal(c2.adrChanges20, 2);
  assert.equal(c2.innerFixes, 2);
  assert.equal(c2.reworkRate, 0, "title-based reworkRate stays 0 because commit is titled feat:");
  assert.ok(c2.churnRate > 20, `title-free physical churnRate must detect overwrite (got ${c2.churnRate})`);
  assert.equal(data.subsystemLocs["cmd/clowder-desktop"], 35);
});

test("semantic-review-warn emits non-blocking conserved-quantity warning without false positives", (t) => {
  const repo = makeTempRepo({
    "internal/core/old_test.go": "package core\n" + "// unchanged\n".repeat(599),
    "AGENTS.md": "# rules\n",
    "docs/ADR.md": "# ADR\n",
    "internal/server/routes.go": [
      "package server",
      "func register() {",
      '  _ = "GET /api/v1/health"',
      '  _ = "POST /api/v1/ping"',
      "}",
      "",
    ].join("\n"),
    "internal/store/store_schema.go": [
      "package store",
      "const coreSchemaSQL = `",
      "CREATE TABLE IF NOT EXISTS topics (id TEXT PRIMARY KEY);",
      "`",
      "",
    ].join("\n"),
    "internal/core/a.go": "package core\n" + "func f0() {}\n".repeat(40),
  });
  t.after(repo.cleanup);

  // Non-git directory returns null cleanly without throwing.
  assert.equal(scanSemanticReviewDelta(repo.dir), null);

  const git = (...args) =>
    execFileSync("git", [
      "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgSign=false",
      ...args,
    ], { cwd: repo.dir });

  git("init", "-q", "-b", "main");
  git("config", "core.quotePath", "true");
  git("add", ".");
  git("commit", "-qm", "init main");

  // Clean main -> zero warnings.
  const cleanRes = evaluateRatchet(scanWorkspace(repo.dir), {});
  assert.equal(cleanRes.passed, true);
  assert.deepEqual(cleanRes.warnings.filter((w) => w.rule === "semantic-review-warn"), []);

  // Create feature branch for realistic branch + worktree tests.
  git("checkout", "-qb", "feat/check-review-warn");

  // 1) Noise-free cases:
  //    - 200 lines of test code (excluded from netBizLoc and below test bloat threshold 250)
  //    - Moving an existing route to another server file (conserved route set -> 0 added)
  //    - Adding only 1 new route (below threshold of 2)
  //    - Pure rename via git mv + net deletion
  //    - Altering a column without creating a new table
  fs.writeFileSync(
    path.join(repo.dir, "internal/core/big_test.go"),
    "package core\n" + "// test line\n".repeat(200),
  );
  fs.writeFileSync(
    path.join(repo.dir, "internal/server/routes.go"),
    'package server\nfunc register() {\n  _ = "GET /api/v1/health"\n  _ = "GET /api/v1/only-one-new"\n}\n',
  );
  fs.writeFileSync(
    path.join(repo.dir, "internal/server/routes_moved.go"),
    'package server\nfunc registerMoved() {\n  _ = "POST /api/v1/ping"\n}\n',
  );
  fs.writeFileSync(
    path.join(repo.dir, "internal/store/store_schema.go"),
    [
      "package store",
      "const coreSchemaSQL = `",
      "CREATE TABLE IF NOT EXISTS topics (id TEXT PRIMARY KEY, title TEXT);",
      "`",
      "",
    ].join("\n"),
  );
  git("mv", "internal/core/old_test.go", "internal/core/moved_test.go");
  git("mv", "internal/core/a.go", "internal/core/a_renamed.go");
  git("add", ".");
  git("commit", "-qm", "chore: test noise-free conserved checks");

  const quietScan = scanWorkspace(repo.dir);
  assert.equal(quietScan.semanticReviewDelta.netBizLoc < SEMANTIC_REVIEW_THRESHOLDS.netBizLoc, true);
  assert.equal(quietScan.semanticReviewDelta.testAdd, 201);
  assert.equal(quietScan.semanticReviewDelta.testNetLoc, 201);
  assert.deepEqual(quietScan.semanticReviewDelta.topTestFiles, [{ file: "internal/core/big_test.go", net: 201 }]);
  assert.deepEqual(quietScan.semanticReviewDelta.addedRoutes, ["GET /api/v1/only-one-new"]);
  assert.deepEqual(quietScan.semanticReviewDelta.addedTables, []);
  assert.deepEqual(quietScan.semanticReviewDelta.adrDocs, []);
  assert.equal(evaluateSemanticReviewWarning(quietScan.semanticReviewDelta), null);
  const quietRes = evaluateRatchet(quietScan, {});
  assert.equal(quietRes.passed, true);
  assert.deepEqual(quietRes.warnings.filter((w) => w.rule === "semantic-review-warn"), []);

  // 1b) Test-bloat advisory mirror: >=250 net test LOC & >3x biz LOC warns with top files, while proportional large features stay silent.
  const bloatWarn = evaluateSemanticReviewWarning({
    ...quietScan.semanticReviewDelta,
    netBizLoc: 10,
    testAdd: 320,
    testNetLoc: 300,
    topTestFiles: [{ file: "internal/engine/peer_test.go", net: 300 }],
  });
  assert.ok(bloatWarn && bloatWarn.reasons.some((r) => r.includes("internal/engine/peer_test.go +300") && r.includes("表驱动/共享夹具")));
  assert.equal(
    evaluateSemanticReviewWarning({ ...quietScan.semanticReviewDelta, netBizLoc: 200, testAdd: 500, testNetLoc: 480 }),
    null,
  );

  // 2) Trigger all 4 conserved signals across languages (ObjC + untracked Chinese path),
  //    2nd new HTTP route, 1 new SQLite table, and ADR edit — all non-blocking.
  fs.mkdirSync(path.join(repo.dir, "cmd/clowder-desktop"), { recursive: true });
  fs.writeFileSync(
    path.join(repo.dir, "cmd/clowder-desktop/bridge.m"),
    Array.from({ length: 500 }, (_, i) => `int m${i}(void) { return ${i}; }`).join("\n") + "\n",
  );
  // Untracked non-ASCII source file (must survive core.quotePath=true and count toward conserved mass)
  fs.writeFileSync(
    path.join(repo.dir, "cmd/clowder-desktop/新 桥接.h"),
    Array.from({ length: 350 }, (_, i) => `static inline int h${i}(void) { return ${i}; }`).join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(repo.dir, "internal/server/routes_moved.go"),
    'package server\nfunc registerMoved() {\n  _ = "POST /api/v1/ping"\n  _ = "POST /api/v1/second-new"\n}\n',
  );
  fs.writeFileSync(
    path.join(repo.dir, "internal/store/store_schema.go"),
    [
      "package store",
      "const coreSchemaSQL = `",
      "CREATE TABLE IF NOT EXISTS topics (id TEXT PRIMARY KEY, title TEXT);",
      "CREATE TABLE IF NOT EXISTS shadow_audit (id TEXT PRIMARY KEY);",
      "`",
      "",
    ].join("\n"),
  );
  fs.appendFileSync(path.join(repo.dir, "docs/ADR.md"), "\n## 999: relaxed rule\n");

  const loudScan = scanWorkspace(repo.dir);
  const delta = loudScan.semanticReviewDelta;
  assert.equal(delta.baseRef, "main");
  assert.ok(delta.netBizLoc >= SEMANTIC_REVIEW_THRESHOLDS.netBizLoc, `expected netBizLoc >= 800, got ${delta.netBizLoc}`);
  assert.deepEqual(delta.addedRoutes, ["GET /api/v1/only-one-new", "POST /api/v1/second-new"]);
  assert.deepEqual(delta.addedTables, ["shadow_audit"]);
  assert.deepEqual(delta.adrDocs, ["docs/ADR.md"]);
  assert.equal(delta.topSubsystems[0].name, "cmd/clowder-desktop");

  const loudRes = evaluateRatchet(loudScan, {});
  assert.equal(loudRes.passed, true, "semantic-review-warn must be non-blocking");
  const reviewWarns = loudRes.warnings.filter((w) => w.rule === "semantic-review-warn");
  assert.equal(reviewWarns.length, 1);
  assert.equal(reviewWarns[0].reasons.length, 4);
  assert.ok(reviewWarns[0].message.includes("cmd/clowder-desktop"));
  assert.ok(reviewWarns[0].message.includes("shadow_audit"));
  assert.ok(reviewWarns[0].message.includes("docs/ADR.md"));

  // Never persisted into ratchet.json.
  const ratchet = buildInitialRatchet(loudScan, DEFAULT_LIMITS);
  assert.equal(Object.prototype.hasOwnProperty.call(ratchet.limits, "semanticReview"), false);
  const { next } = computeRatcheted(loudScan, ratchet);
  assert.equal(Object.prototype.hasOwnProperty.call(next.limits, "semanticReview"), false);

  // 3) End-to-end CLI check: --json and --github-summary report the warning with exit code 0.
  const scripts = path.join(repo.dir, "scripts/health");
  fs.mkdirSync(scripts, { recursive: true });
  for (const f of ["check.mjs", "review_warn.mjs", "analyzer.mjs", "ts_scan.mjs", "scan.go"]) {
    fs.copyFileSync(new URL(f, import.meta.url), path.join(scripts, f));
  }
  const ratchetFile = path.join(repo.dir, "scripts/health/ratchet.json");
  fs.writeFileSync(ratchetFile, JSON.stringify(ratchet, null, 2) + "\n");
  const summaryFile = path.join(repo.dir, "step_summary.md");
  const jsonOut = execFileSync(
    process.execPath,
    ["scripts/health/check.mjs", "--json", "--github-summary", "--base", "main"],
    {
      cwd: repo.dir,
      encoding: "utf8",
      env: { ...process.env, GITHUB_STEP_SUMMARY: summaryFile },
    },
  );
  const parsed = JSON.parse(jsonOut);
  assert.equal(parsed.passed, true);
  assert.equal(parsed.warnings.filter((w) => w.rule === "semantic-review-warn").length, 1);
  const summaryMd = fs.readFileSync(summaryFile, "utf8");
  assert.ok(summaryMd.includes("### Warnings (non-blocking)"));
  assert.ok(summaryMd.includes("[semantic-review-warn]"));
});

test("collect.mjs matches web-test matrix job names and records failed runs without dropping them", async () => {
  // 1) Matrix job extraction: prefers ubuntu-latest, falls back to windows-latest, collects failedJobs
  const matrixJobs = [
    {
      name: "go-test (ubuntu-latest)",
      conclusion: "success",
      steps: [{ name: "Run Go tests (Linux with race detector)", started_at: "2026-12-23T00:00:00Z", completed_at: "2026-12-23T00:02:05Z" }],
    },
    {
      name: "web-test (ubuntu-latest)",
      conclusion: "success",
      steps: [{ name: "Lint, typecheck, test, and verify entry bundle budget (Linux)", started_at: "2026-12-23T00:00:10Z", completed_at: "2026-12-23T00:00:55Z" }],
    },
    {
      name: "web-test (windows-latest)",
      conclusion: "failure",
      steps: [{ name: "Run web tests (Windows native)", started_at: "2026-12-23T00:00:10Z", completed_at: "2026-12-23T00:01:40Z" }],
    },
  ];
  assert.deepEqual(extractCIJobDurations(matrixJobs), {
    goSec: 125,
    webSec: 45,
    failedJobs: ["web-test (windows-latest)"],
  });

  // Fallback to web-test (windows-latest) when ubuntu-latest step did not complete
  const winOnlyJobs = [
    {
      name: "web-test (windows-latest)",
      conclusion: "success",
      steps: [{ name: "Run web tests (Windows native)", started_at: "2026-12-23T00:00:00Z", completed_at: "2026-12-23T00:01:10Z" }],
    },
  ];
  assert.deepEqual(extractCIJobDurations(winOnlyJobs), {
    goSec: null,
    webSec: 70,
    failedJobs: [],
  });

  // 2) collectCIDurations records failed runs (even with null timings), skips cancelled, refreshes legacy webSec: null
  const runs = [
    { id: 300, head_sha: "sha_fail_fast", conclusion: "failure", updated_at: "2026-12-23T03:00:00Z" },
    { id: 299, head_sha: "sha_cancelled", conclusion: "cancelled", updated_at: "2026-12-23T02:50:00Z" },
    { id: 298, head_sha: "sha_rerun", conclusion: "success", updated_at: "2026-12-23T02:40:00Z" },
    { id: 290, head_sha: "sha_rerun", conclusion: "failure", updated_at: "2026-12-23T02:30:00Z" },
    { id: 250, head_sha: "sha_legacy", conclusion: "success", updated_at: "2026-12-22T19:00:00Z" },
  ];
  const jobsByRunId = {
    300: { jobs: [{ name: "go-test (ubuntu-latest)", conclusion: "failure", steps: [] }] },
    298: { jobs: matrixJobs.slice(0, 2) },
    250: { jobs: matrixJobs.slice(0, 2) },
  };
  const fetchedIds = [];
  const { cache, fetched } = await collectCIDurations(
    runs,
    async (id) => {
      fetchedIds.push(id);
      return jobsByRunId[id] || null;
    },
    { sha_legacy: { runId: 250, goSec: 125, webSec: null, totalSec: null, at: "2026-12-22T19:00:00Z" } },
  );

  assert.equal(fetched, 3);
  assert.deepEqual(fetchedIds, [300, 298, 250]);
  assert.equal(cache.sha_cancelled, undefined);
  assert.equal(cache.sha_fail_fast.conclusion, "failure");
  assert.deepEqual(cache.sha_fail_fast.failedJobs, ["go-test (ubuntu-latest)"]);
  assert.equal(cache.sha_fail_fast.goSec, null);
  assert.equal(cache.sha_rerun.runId, 298);
  assert.equal(cache.sha_rerun.conclusion, "success");
  assert.equal(cache.sha_rerun.webSec, 45);
  assert.equal(cache.sha_legacy.webSec, 45, "legacy cache entry with webSec: null must be refreshed");
  assert.equal(cache.sha_legacy.totalSec, 170);
});

test("same CI run refreshes on attempt, conclusion or timestamp and clears resolved failures", async () => {
  const sha = "8691f08c55e76f5e87f4aaa28fcbd59292104c2f";
  const run = { head_sha: sha, id: 51265289425, run_attempt: 2, conclusion: "success", updated_at: "2026-12-23T06:50:47Z" };
  const previous = { runId: run.id, conclusion: "failure", at: "2026-12-23T06:38:48Z",
    failedJobs: ["go-test (ubuntu-latest)", "go-test (windows-latest)"], goSec: 209, webSec: 77, totalSec: 286 };
  const jobs = [
    { name: "go-test (ubuntu-latest)", conclusion: "success", steps: [{ name: "Run Go tests (Linux with race detector)",
      started_at: "2026-12-23T06:40:27Z", completed_at: "2026-12-23T06:43:25Z" }] },
    { name: "web-test (ubuntu-latest)", conclusion: "success", steps: [{ name: "Lint, typecheck, test, and verify entry bundle budget (Linux)",
      started_at: "2026-12-23T06:23:51Z", completed_at: "2026-12-23T06:25:08Z" }] },
  ];
  for (const old of [previous, { ...previous, conclusion: "success", at: run.updated_at },
    { ...previous, runAttempt: 2, at: run.updated_at }, { ...previous, runAttempt: 2, conclusion: "success" }]) {
    const { cache } = await collectCIDurations([run], async () => ({ jobs }), { [sha]: old });
    assert.deepEqual(normalizeCacheEntry(cache[sha]), { runId: run.id, runAttempt: 2, conclusion: "success",
      at: run.updated_at, goSec: 178, webSec: 77, totalSec: 255 });
  }
});

test("CORE_BENCH_MEM_KEYS includes high-frequency queries and alerts on worst single-item regression instead of geometric mean", (t) => {
  for (const k of ["ListTopics300", "ListAttentionTopics300", "HTTPListTopics300", "HTTPInbox300", "SearchFTS3000Messages"]) {
    assert.ok(CORE_BENCH_MEM_KEYS.includes(k), `CORE_BENCH_MEM_KEYS must include ${k}`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-worst-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const histPath = path.join(dir, "bench-history.json");
  fs.writeFileSync(histPath, JSON.stringify({
    version: 1,
    records: [
      {
        hash: "base111",
        ts: 1700000000,
        go: {
          BuildSummary3000Calls: { ns: 100, bytes: 10000000 },
          ACPParserLongReply: { ns: 100, bytes: 5000000 },
          HTTPListMessagesPageHeavyTools: { ns: 100, bytes: 15000000 },
          ListTopics300: { ns: 100, bytes: 1000000 },
          ListAttentionTopics300: { ns: 100, bytes: 30000 },
          HTTPListTopics300: { ns: 100, bytes: 1800000 },
          HTTPInbox300: { ns: 100, bytes: 45000 },
          SearchFTS3000Messages: { ns: 100, bytes: 200000 },
        },
        web: {},
      },
      {
        hash: "reg222",
        ts: 1700003600,
        go: {
          // Big benchmarks improve 40% so geometric mean drops below 1.0x,
          // while ListTopics300 (+30%) and HTTPListTopics300 (+18%) regress sharply.
          BuildSummary3000Calls: { ns: 100, bytes: 6000000 },
          ACPParserLongReply: { ns: 100, bytes: 3000000 },
          HTTPListMessagesPageHeavyTools: { ns: 100, bytes: 9000000 },
          ListTopics300: { ns: 100, bytes: 1300000 },
          ListAttentionTopics300: { ns: 100, bytes: 30000 },
          HTTPListTopics300: { ns: 100, bytes: 2124000 },
          HTTPInbox300: { ns: 100, bytes: 45000 },
          SearchFTS3000Messages: { ns: 100, bytes: 200000 },
        },
        web: {},
      },
    ],
  }), "utf8");

  const norm = loadNormalizedBenchHistory(histPath);
  assert.equal(norm.length, 2);
  assert.ok(norm[1].memIdx < 1.0, `geometric mean (${norm[1].memIdx}) masks single-item regression`);
  assert.equal(norm[1].memWorstRatio, 1.3);
  assert.equal(norm[1].memWorstKey, "ListTopics300");
  assert.equal(norm[1].memWorstDeltaPct, 30);
  assert.deepEqual(norm[1].memRegressions.map((r) => r.key), ["ListTopics300", "HTTPListTopics300"]);
});

test("CREATE [VIRTUAL] TABLE scanning covers internal/**/*.go (including internal/memory/schema.go) and ignores prompt prose", (t) => {
  const repo = makeTempRepo({
    "AGENTS.md": "# ok\n",
    "internal/store/store_schema.go": [
      "package store",
      "const s = `",
      "CREATE TABLE IF NOT EXISTS topics (id TEXT PRIMARY KEY);",
      "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, val TEXT);",
      "`",
    ].join("\n"),
    "internal/store/search.go": [
      "package store",
      "const fts = `CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(content);`",
    ].join("\n"),
    "internal/companion/prompts.go": [
      "package companion",
      'const p = "- create lazily with `CREATE TABLE IF NOT EXISTS lessons (id INT)`"',
    ].join("\n"),
  });
  t.after(repo.cleanup);

  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgSign=false", ...args,
  ], { cwd: repo.dir });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "init");
  git("checkout", "-qb", "feat/memory-tables");

  // Add internal/memory/schema.go with both CREATE TABLE (including same-named settings) and CREATE VIRTUAL TABLE
  fs.mkdirSync(path.join(repo.dir, "internal/memory"), { recursive: true });
  fs.writeFileSync(
    path.join(repo.dir, "internal/memory/schema.go"),
    [
      "package memory",
      "const schemaSQL = `",
      "CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, text TEXT);",
      "CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(text, tokenize='unicode61');",
      "CREATE TABLE IF NOT EXISTS dream_runs (id TEXT PRIMARY KEY);",
      "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);",
      "`",
    ].join("\n"),
  );

  const scan = scanWorkspace(repo.dir);
  // store: topics, settings, messages_fts (3) + memory: memories, memories_fts, dream_runs, settings (4) = 7; prompt prose ignored!
  assert.equal(scan.summary.sqliteTables, 7);
  // Same-named settings tables across internal/store and internal/memory must stay isolated (not merge columns)
  const settingsTables = scan.storeTables.filter((tbl) => tbl.table === "settings");
  assert.equal(settingsTables.length, 2);
  assert.deepEqual(settingsTables.map((tbl) => tbl.pkg).sort(), ["internal/memory", "internal/store"]);
  assert.deepEqual(scan.semanticReviewDelta.addedTables, [
    "dream_runs",
    "internal/memory/settings",
    "memories",
    "memories_fts",
  ]);
});

test("web state complexity counts useRef alongside useState (aliases, generics, namespace) and respects ratchet", (t) => {
  const repo = makeTempRepo({
    "AGENTS.md": "# ok\n",
    "web/src/RefHeavy.tsx": [
      'import React, { useState, useRef as myRef } from "react";',
      "export function RefHeavy() {",
      "  const [s, setS] = useState(0);\n".repeat(15),
      "  const r = myRef<HTMLDivElement | null>(null);\n".repeat(8),
      "  const n = React.useRef(null);\n".repeat(2),
      "  return null;",
      "}",
    ].join("\n"),
  });
  t.after(repo.cleanup);

  const scan = scanWorkspace(repo.dir, { files: repo.files });
  const comp = scan.webComponents.get("web/src/RefHeavy.tsx");
  assert.equal(comp.states, 15);
  assert.equal(comp.refs, 10);

  // New component with 15 useState + 10 useRef = 25 hits newComponentMaxStates (25)
  const res = evaluateRatchet(scan, {});
  assert.equal(res.passed, false);
  assert.equal(res.violations[0].rule, "new-web-state-overload");
  assert.equal(res.violations[0].actual, 25);

  // Registering existing baseline in ratchet.json passes (within +3 buffer) and blocks growth > 28
  const ratchet = buildInitialRatchet(scan, DEFAULT_LIMITS);
  assert.equal(ratchet.webStates["web/src/RefHeavy.tsx"], 25);
  assert.equal(evaluateRatchet(scan, ratchet).passed, true);

  fs.appendFileSync(path.join(repo.dir, "web/src/RefHeavy.tsx"), "\n// extra\n");
  fs.writeFileSync(
    path.join(repo.dir, "web/src/RefHeavy.tsx"),
    [
      'import React, { useState, useRef } from "react";',
      "export function RefHeavy() {",
      "  useState(0);\n".repeat(15),
      "  useRef(null);\n".repeat(14), // total 29 > 25 + 3
      "  return null;",
      "}",
    ].join("\n"),
  );
  const grown = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), ratchet);
  assert.equal(grown.passed, false);
  assert.equal(grown.violations[0].rule, "legacy-web-state-growth");
  assert.equal(grown.violations[0].actual, 29);

  // Slimming below 25 graduates the component out of ratchet.json
  fs.writeFileSync(
    path.join(repo.dir, "web/src/RefHeavy.tsx"),
    'import { useState, useRef } from "react";\nexport function RefHeavy() { useState(0); useRef(null); return null; }\n',
  );
  const { next } = computeRatcheted(scanWorkspace(repo.dir, { files: repo.files }), ratchet);
  assert.equal(next.webStates["web/src/RefHeavy.tsx"], undefined);
});

test("PR template has no substantive text after CI strips comments and headings", () => {
  const body = fs.readFileSync(new URL("../../.github/PULL_REQUEST_TEMPLATE.md", import.meta.url), "utf8");
  const lines = body.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/).map((line) => line.trim());
  assert.equal(lines.filter((line) => line && !line.startsWith("#")).join("\n").length, 0);
});

test("semantic review compares pinned commits and reports missing history without blocking", (t) => {
  const repo = makeTempRepo({ "docs/ADR.md": "# ADR\n", "internal/server/routes.go": "package server\n" });
  t.after(repo.cleanup);
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", ...args,
  ], { cwd: repo.dir });
  git("init", "-q", "-b", "isolated");
  git("add", ".");
  git("commit", "-qm", "base");
  const missing = scanWorkspace(repo.dir, { reviewBase: "main" });
  assert.equal(missing.semanticReviewStatus, "unavailable");
  const res = evaluateRatchet(missing, {});
  assert.equal(res.passed, true);
  assert.ok(res.warnings.some((w) => w.rule === "semantic-review-unavailable"));
  const disabled = scanWorkspace(repo.dir, { reviewBase: "none" });
  assert.equal(disabled.semanticReviewStatus, "disabled");
  assert.ok(!evaluateRatchet(disabled, {}).warnings.some((w) => w.rule === "semantic-review-unavailable"));

  const write = (rel, text) => fs.writeFileSync(path.join(repo.dir, rel), text);
  write("docs/ADR.md", "# Updated\n");
  write("internal/server/routes.go", 'package server\nconst route = "GET /api/v1/health"\nconst sql = `CREATE TABLE topics (id TEXT);`\n');
  write("internal/server/routes_test.go", "package server\n");
  git("add", ".");
  git("commit", "-qm", "head");
  git("checkout", "-q", "HEAD~1");
  write("internal/server/dirty.go", 'package server\nconst route = "POST /api/v1/ping"\n');
  const delta = scanSemanticReviewDelta(repo.dir, { baseRef: "HEAD", headRef: "isolated" });
  assert.equal(delta.netBizLoc, 2);
  assert.equal(delta.changedFileCount, 3);
  assert.deepEqual(delta.adrDocs, ["docs/ADR.md"]);
  assert.deepEqual(delta.addedRoutes, ["GET /api/v1/health"]);
  assert.deepEqual(delta.addedTables, ["topics"]);

  const summary = path.join(repo.dir, "summary.md");
  const cli = (base, head) => JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(new URL("./review_warn.mjs", import.meta.url)), "--base", base, "--head", head,
    "--github-summary", "--json",
  ], { cwd: repo.dir, env: { ...process.env, GITHUB_STEP_SUMMARY: summary }, stdio: "pipe" }));
  assert.equal(cli("HEAD", "HEAD").status, "clean");
  assert.equal(cli("HEAD", "isolated").status, "warning");
  assert.deepEqual(cli("missing", "HEAD"), {
    status: "unavailable", warning: null, reason: "未能比较（缺少可用 Git 比较基线）",
  });
  const md = fs.readFileSync(summary, "utf8");
  assert.match(md, /docs\/ADR.md/);
  assert.match(md, /未能比较/);
});

test("go-serial-tests ratchet blocks new unparallelized isolated tests and respects env/serial opt-outs", (t) => {
  const repo = makeTempRepo({
    "internal/a/a_test.go": [
      "package a",
      'import ("os"; "testing")',
      "func TestParallelOK(t *testing.T) { t.Parallel() }",
      "func TestSetenvOK(t *testing.T) { t.Setenv(\"X\", \"1\") }",
      "func TestChdirOK(t *testing.T) { _ = os.Chdir(\".\") }",
      "// serial: mutates global hook",
      "func TestExplicitSerialOK(t *testing.T) { _ = t }",
      "func TestHelperProcess(t *testing.T) { _ = t }",
      "func TestLegacySerial(t *testing.T) { _ = t }",
      "",
    ].join("\n"),
  });
  t.after(repo.cleanup);
  const baseScan = scanWorkspace(repo.dir, { files: repo.files, reviewBase: "none" });
  assert.equal(baseScan.summary.goSerialTests, 1);
  assert.deepEqual(baseScan.goSerialTests.map((x) => x.name), ["TestLegacySerial"]);

  const ratchet = buildInitialRatchet(baseScan, DEFAULT_LIMITS);
  assert.equal(ratchet.limits.maxGoSerialTests, 1);
  assert.equal(evaluateRatchet(baseScan, ratchet).passed, true);

  // Adding a new unparallelized isolated test must fail the gate.
  fs.appendFileSync(
    path.join(repo.dir, "internal/a/a_test.go"),
    "func TestNewUnparallelized(t *testing.T) { _ = t }\n",
  );
  const grown = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files, reviewBase: "none" }), ratchet);
  assert.equal(grown.passed, false);
  assert.ok(grown.violations.some((v) => v.rule === "go-serial-tests"));

  // Adding t.Parallel() to both tightens strictly downward via computeRatcheted.
  fs.writeFileSync(
    path.join(repo.dir, "internal/a/a_test.go"),
    "package a\nimport \"testing\"\nfunc TestLegacySerial(t *testing.T) { t.Parallel() }\n",
  );
  const slimScan = scanWorkspace(repo.dir, { files: repo.files, reviewBase: "none" });
  assert.equal(slimScan.summary.goSerialTests, 0);
  const { next, tightened } = computeRatcheted(slimScan, ratchet);
  assert.equal(next.limits.maxGoSerialTests, 0);
  assert.ok(tightened >= 1);
});
