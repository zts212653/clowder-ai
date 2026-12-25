import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DUP_MAX_IDIOM_FILES, DuplicationTracker, analyzeCouplingGraph, analyzeGoSources,
  countCodeDebtMarkers, countDebtMarkers, countInnerFixCommits, countTestSkips,
  extractDupShingles, extractHttpRoutes, isNonTestSource, subsystemOf,
} from "./analyzer.mjs";
import { evaluateBundleBudget, measureEntryBundle } from "./bundle_budget.mjs";
import {
  CORE_BENCH_MEM_KEYS, collectCIDurations, extractCIJobDurations,
  loadNormalizedBenchHistory, normalizeCacheEntry,
} from "./collect.mjs";
import {
  COMPAT_SUNSET_WARN_DAYS, DEFAULT_LIMITS, SEMANTIC_REVIEW_THRESHOLDS, WIDE_TABLE_WARN_COLS,
  buildHotspotReport, buildInitialRatchet, computeRatcheted, evaluateRatchet,
  evaluateSemanticReviewWarning, scanCompatSunsets, scanDocLinks,
  scanSemanticReviewDelta, scanStoreTableColumns, scanWorkspace,
} from "./check.mjs";
import { goSummaryToMap, loadBenchHistory, mergeBenchRecord } from "../bench/record.mjs";
import {
  HEALTH_CHECK_SCRIPTS, HEALTH_COLLECT_SCRIPTS, goFile, makeTempRepo, tsxComponent,
} from "./test_helpers.mjs";

test("real Git paths survive quoting, renames and dashboard embedding", (t) => {
  const src = "web/src/新 文件.ts";
  const repo = makeTempRepo(t, { [src]: "void 0;\n".repeat(801) }, { initGit: true, quotePath: true });
  const violations = () => evaluateRatchet(scanWorkspace(repo.dir), {}).violations;
  assert.equal(violations()[0].target, src);
  repo.git("add", src);
  repo.git("commit", "-qm", "subject $& $$ </script>");
  const dst = "web/src/改名.ts";
  repo.git("mv", src, dst);
  repo.git("commit", "-qm", "rename");
  assert.equal(violations()[0].target, dst);

  repo.installScripts(HEALTH_COLLECT_SCRIPTS);
  assert.equal(repo.runNode("scripts/health/collect.mjs", ["--skip-ci"]).status, 0);
  const read = (f) => fs.readFileSync(path.join(repo.dir, "dist/health", f), "utf8");
  const metrics = read("metrics.json");
  assert.ok(!metrics.includes("fixture@example.invalid"));
  assert.deepEqual(JSON.parse(metrics).commits.map((c) => [c.maxFile, c.webBiz]), [[src, 801], [dst, 801]]);
  const html = read("index.html");
  assert.ok(Buffer.byteLength(html) < 50 * 1024);
  assert.ok(html.includes("const INLINE_DATA = null;") && html.includes('href="./health.css"') && html.includes('src="./health.js"'));
  assert.ok(html.includes('id="evoCabin"') && html.includes('href="./favicon.svg"') && !html.includes("var(--border)"));
  assert.ok(read("health.css").length > 0 && read("health.js").length > 0 && read("favicon.svg").includes("<svg"));

  assert.equal(repo.runNode("scripts/health/collect.mjs", ["--skip-ci", "--inline"]).status, 0);
  assert.deepEqual(JSON.parse(read("index.html").match(/const INLINE_DATA = (.*);/)[1]), JSON.parse(read("metrics.json")));
});

test("Go counts physical function spans and raw imports, excluding following declarations", (t) => {
  const repo = makeTempRepo(t, {
    "internal/a/a.go": [
      "package a",
      "import _ `example.org/old/internal/b`",
      "func Short() {}",
      "var _ = []int{\n" + " 1,\n".repeat(210) + "}",
      "func OK() {\n" + " println(1)\n".repeat(197) + "}",
      "var F = func() {\n" + " println(1)\n".repeat(198) + "}", "",
    ].join("\n"),
  });
  const scan = scanWorkspace(repo.dir, { files: repo.files });
  assert.deepEqual([...scan.edgeSet], ["internal/a->internal/b"]);
  assert.deepEqual([...scan.goFuncs.values()].map((f) => f.loc), [200]);
  assert.deepEqual(evaluateRatchet(scan, {}).violations.map((v) => v.actual), [200]);
  repo.write("internal/a/a.go", "package a\nfunc broken(");
  assert.throws(() => scanWorkspace(repo.dir, { files: repo.files }), /internal\/a\/a.go:/);
});

test("only hook calls count, including generics, aliases and namespace access", (t) => {
  const repo = makeTempRepo(t, {
    "web/src/Limit.tsx": tsxComponent(24) + '// useState()\nconst label = "useEffect()";',
    "web/src/Over.tsx": [
      'import React, {useState as state} from "react";',
      "function C() {",
      "  state<Record<string, number>>({});\n".repeat(24),
      "  React.useState(0);",
      "  React.useEffect(() => {});",
      "}",
    ].join("\n"),
  });
  const scan = scanWorkspace(repo.dir, { files: repo.files });
  assert.deepEqual([...scan.webComponents.values()].map((c) => [c.states, c.effects]), [[24, 0], [25, 1]]);
  assert.deepEqual(evaluateRatchet(scan, {}).violations.map((v) => v.actual), [25]);
});

test("document limits compare bytes before rounding KB for display", (t) => {
  const repo = makeTempRepo(t, { "AGENTS.md": "a".repeat(14 * 1024), "DESIGN.md": "b".repeat(10 * 1024) });
  const check = () => evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), {});
  assert.equal(check().passed, true);
  fs.appendFileSync(path.join(repo.dir, "AGENTS.md"), "x");
  assert.deepEqual(check().violations.map((v) => v.rule), ["agents-md-size", "boot-docs-size"]);
});

test("ratchet gate passes clean baseline and blocks new monoliths, long funcs, state overload, edges, AGENTS bloat, and debt", (t) => {
  const repo = makeTempRepo(t, {
    "AGENTS.md": "# Rules\n" + "a".repeat(2000),
    "internal/a/a.go": goFile("a", [{ name: "LegacyBig", lines: 230, branches: 12 }], ["internal/b"]),
    "internal/b/b.go": goFile("b", [{ name: "Small", lines: 30 }]),
    "web/src/Legacy.tsx": tsxComponent(30, 5, 900),
  });
  const baseScan = scanWorkspace(repo.dir, { files: repo.files });
  const ratchet = buildInitialRatchet(baseScan, DEFAULT_LIMITS);
  assert.equal(evaluateRatchet(baseScan, ratchet).passed, true);

  repo.write("web/src/Legacy.tsx", tsxComponent(30, 5, 900) + "export const pad = 1;\n".repeat(30));
  assert.equal(evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), ratchet).passed, true);

  repo.write("web/src/Legacy.tsx", tsxComponent(30, 5, 900) + "export const pad = 1;\n".repeat(70));
  const rGrow = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), ratchet);
  assert.equal(rGrow.passed, false);
  assert.ok(rGrow.violations.some((v) => v.rule === "legacy-file-growth"));

  repo.write("web/src/Legacy.tsx", tsxComponent(30, 5, 900));
  repo.write("internal/c/c.go", "// TODO: quick hack\n" + goFile("c", [
    { name: "TooLong", lines: 210, branches: 10 },
    ...Array.from({ length: 6 }, (_, i) => ({ name: `Pad${i + 1}`, lines: 120 })),
  ], ["internal/b"]));
  repo.write("web/src/BadComp.tsx", "// oxlint-disable-next-line\n" + tsxComponent(26, 2));
  repo.write("AGENTS.md", "x".repeat(47 * 1024));

  const rAll = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), ratchet);
  const rules = new Set(rAll.violations.map((v) => v.rule));
  assert.equal(rAll.passed, false);
  for (const r of ["new-file-size", "new-long-func", "new-web-state-overload", "coupling-edges", "agents-md-size", "debt-markers"]) {
    assert.ok(rules.has(r), `should catch ${r}`);
  }
});

test("computeRatcheted strictly tightens downward, graduates slimmed files, and never raises limits", (t) => {
  const repo = makeTempRepo(t, {
    "AGENTS.md": "# ok\n",
    "internal/a/a.go": goFile("a", [{ name: "Giant", lines: 260 }], ["internal/b"]),
    "internal/b/b.go": goFile("b", [{ name: "Small", lines: 20 }]),
    "web/src/Big.tsx": tsxComponent(32, 4, 1100),
  });
  const baseScan = scanWorkspace(repo.dir, { files: repo.files });
  const ratchet = buildInitialRatchet(baseScan, DEFAULT_LIMITS);
  const initialGiantLoc = baseScan.goFuncs.get("internal/a/a.go::Giant").loc;
  assert.ok(ratchet.files["web/src/Big.tsx"] > 1100 && ratchet.goFuncs["internal/a/a.go::Giant"] === initialGiantLoc);

  repo.write("web/src/Big.tsx", tsxComponent(10, 2, 200));
  repo.write("internal/a/a.go", goFile("a", [{ name: "Giant", lines: 220 }], []));
  const slimScan = scanWorkspace(repo.dir, { files: repo.files });
  const slimGiantLoc = slimScan.goFuncs.get("internal/a/a.go::Giant").loc;
  assert.ok(slimGiantLoc < initialGiantLoc);
  const { next, tightened } = computeRatcheted(slimScan, ratchet);
  assert.ok(tightened >= 4);
  assert.equal(next.files["web/src/Big.tsx"], undefined);
  assert.equal(next.webStates["web/src/Big.tsx"], undefined);
  assert.equal(next.goFuncs["internal/a/a.go::Giant"], slimGiantLoc);
  assert.equal(next.limits.maxCouplingEdges, 0);

  repo.write("internal/a/a.go", goFile("a", [{ name: "Giant", lines: 250 }], []));
  const { next: afterWorse, tightened: t2 } = computeRatcheted(scanWorkspace(repo.dir, { files: repo.files }), next);
  assert.equal(t2, 0);
  assert.equal(afterWorse.goFuncs["internal/a/a.go::Giant"], slimGiantLoc);
});

test("buildHotspotReport filters accurately by directory and returns line ranges", (t) => {
  const repo = makeTempRepo(t, {
    "AGENTS.md": "# ok\n",
    "internal/engine/run.go": goFile("engine", [{ name: "RunLoop", lines: 220, branches: 20 }]),
    "internal/store/db.go": goFile("store", [{ name: "Migrate", lines: 210, branches: 10 }]),
    "web/src/App.tsx": tsxComponent(20, 8),
  });
  const engReport = buildHotspotReport(scanWorkspace(repo.dir, { files: repo.files }), { top: 10, dir: "internal/engine" });
  assert.equal(engReport.hotspots.length, 1);
  assert.equal(engReport.hotspots[0].symbol, "RunLoop()");
  assert.equal(engReport.hotspots[0].branches, 20);
  assert.match(engReport.hotspots[0].location, /^internal\/engine\/run\.go:\d+-\d+$/);
});

test("author run pins anchor at each run tail with cumulative batch delta and degrade overlapping pills to avatar dots", () => {
  const js = fs.readFileSync(new URL("./health.js", import.meta.url), "utf8");
  const s = js.indexOf("// --- author-run-pins:start ---"), e = js.indexOf("// --- author-run-pins:end ---");
  assert.ok(s >= 0 && e > s, "health.js must contain author-run-pins marker block");
  const { buildAuthorRunPins, pinLabelForRun, layoutAvatarPins } = new Function(js.slice(s, e) + "\nreturn { buildAuthorRunPins, pinLabelForRun, layoutAvatarPins };")();

  const allCommits = [
    { i: 1, a: "zd", total: 1000, complexity: 1.0, testSec: null },
    { i: 2, a: "zd", total: 1500, complexity: 1.1, testSec: 60 },
    { i: 3, a: "zd", total: 2200, complexity: 1.2, testSec: null },
    { i: 4, a: "zf", total: 2500, complexity: 1.15, testSec: 50 },
    { i: 5, a: "zf", total: 2000, complexity: 1.05, testSec: null },
    { i: 6, a: "zd", total: 3500, complexity: 1.3, testSec: null },
    { i: 7, a: "zd", total: 3500, complexity: 1.3, testSec: 70 },
  ];
  const totalMetric = { key: "total", higherIsWorse: false, fmtShort: (v) => `${Math.round(v)}`, fmtDelta: (d) => `${d > 0 ? "+" : ""}${d}` };
  const authorMap = { zd: { name: "政东", color: "#2383e2", initials: "政" }, zf: { name: "泽丰", color: "#0f7b6c", initials: "泽" } };
  const list = allCommits.slice(1), xAt = (_c, idx) => 60 + idx * 140;

  const pins = buildAuthorRunPins(list, allCommits, totalMetric, xAt, 2500, null);
  assert.deepEqual(pins.map((p) => ({ author: p.authorId, end: p.c.i, count: p.count, delta: p.delta })), [
    { author: "zd", end: 3, count: 2, delta: 1200 },
    { author: "zf", end: 5, count: 2, delta: -200 },
    { author: "zd", end: 7, count: 2, delta: 1500 },
  ]);
  const l0 = pinLabelForRun(totalMetric, pins[0], authorMap.zd), l1 = pinLabelForRun(totalMetric, pins[1], authorMap.zf);
  assert.deepEqual([l0.text, l0.isGood, l1.text, l1.isGood], ["政东 +1.2k", false, "泽丰 -200", true]);
  assert.deepEqual(buildAuthorRunPins(list, allCommits, totalMetric, xAt, 2500, "zd").map((p) => p.c.i), [3, 7]);

  const sparseMetric = { key: "testSec", sparse: true, higherIsWorse: true, fmtShort: (v) => `${v}s`, fmtDelta: (d) => `${d > 0 ? "+" : ""}${d}s` };
  assert.deepEqual(buildAuthorRunPins(list, allCommits, sparseMetric, xAt, 30, null).map((p) => ({ author: p.authorId, end: p.c.i, delta: p.delta })), [
    { author: "zd", end: 2, delta: null }, { author: "zf", end: 4, delta: -10 }, { author: "zd", end: 7, delta: 20 },
  ]);

  const tightXAt = (_c, idx) => 60 + idx * 12;
  const tightPins = buildAuthorRunPins(list, allCommits, totalMetric, tightXAt, 2500, null);
  const laidOut = layoutAvatarPins(tightPins, list.map((c, idx) => ({ x: tightXAt(c, idx), y: 120, c })), totalMetric, authorMap, 58, 220, 24, () => 88);
  assert.deepEqual([laidOut.length, laidOut.filter((x) => x.mode === "pill").length, laidOut.filter((x) => x.mode === "dot").length], [3, 1, 2]);
});

test("DuplicationTracker detects normalized cross-file clones, stays exact across incremental edits/deletes, and filters boilerplate", (t) => {
  const mkBlock = (label, offset) => [
    `// comment ${label}`,
    `func render${label}(cfg *Config, items []string) string {`,
    "\tvar sb strings.Builder", `\tsb.WriteString("Header ${label} section title\\n")`,
    "\tfor idx, item := range items {", '\t\tif strings.TrimSpace(item) == "" { continue }',
    `\t\tweight := idx * ${offset + 3} + ${offset + 11}`,
    '\t\tfmt.Fprintf(&sb, "- [%d] %s (w=%d)\\n", idx+1, item, weight)',
    `\t\tif weight > ${offset + 100} {`, `\t\t\tsb.WriteString("overflow marker line for ${label}\\n")`, "\t\t}",
    "\t\titemCopy := strings.ToLower(item)", "\t\tsb.WriteString(itemCopy)",
    "\t}", '\tfooter := fmt.Sprintf("Total rendered entries: %d", len(items))',
    '\tsb.WriteString(footer + "\\n")', "\treturn sb.String()", "}",
  ].join("\n");

  const tracker = new DuplicationTracker();
  tracker.updateFile("internal/a/zh.go", extractDupShingles(("package a\n\n" + mkBlock("Zh", 1)).split("\n")));
  tracker.updateFile("internal/b/en.go", extractDupShingles(("package b\n\n" + mkBlock("En", 9)).split("\n")));
  tracker.updateFile("internal/c/uniq.go", extractDupShingles(["package c", "func u(v []float64) float64 {", "\treturn 1.0", "}"]));
  assert.ok(tracker.getSummary().dupLines >= 24 && tracker.getSummary().dupRate > 50);
  const pairs = tracker.getTopPairs({ top: 5 });
  assert.equal(pairs.length, 1);
  assert.deepEqual([pairs[0].fileA, pairs[0].fileB, pairs[0].kind], ["internal/a/zh.go", "internal/b/en.go", "Go"]);
  assert.ok(pairs[0].dupLines >= 12 && pairs[0].similarity >= 70);

  tracker.updateFile("internal/b/en.go", null);
  assert.equal(tracker.getSummary().dupLines, 0);
  assert.equal(tracker.getTopPairs({ top: 5 }).length, 0);

  const idiomTracker = new DuplicationTracker();
  for (let i = 0; i < DUP_MAX_IDIOM_FILES + 2; i++) idiomTracker.updateFile(`internal/p${i}/f.go`, extractDupShingles((`package p${i}\n\n` + mkBlock("Same", i)).split("\n")));
  assert.equal(idiomTracker.getSummary().dupLines, 0);

  const repo = makeTempRepo(t, {
    "AGENTS.md": "# ok\n",
    "internal/engine/zh.go": "package engine\n\n" + mkBlock("Zh", 1) + "\n",
    "internal/engine/en.go": "package engine\n\n" + mkBlock("En", 9) + "\n",
    "internal/other/x.go": "package other\nfunc Small() int { return 1 }\n",
  });
  const scan = scanWorkspace(repo.dir, { files: repo.files });
  assert.ok(scan.summary.dupRate > 0);
  assert.equal(buildHotspotReport(scan, { top: 10 }).duplicates.length, 1);
  assert.equal(buildHotspotReport(scan, { top: 10, dir: "internal/other" }).duplicates.length, 0);
});

test("ratchet gate blocks total boot docs bloat even when AGENTS.md alone is under limit", (t) => {
  const repo = makeTempRepo(t, {
    "AGENTS.md": "# Rules\n" + "a".repeat(8 * 1024),
    "DESIGN.md": "# Design\n" + "b".repeat(8 * 1024),
    "CONTRIBUTING.md": "# Contributing\n" + "c".repeat(2 * 1024),
    "internal/a/a.go": goFile("a", [{ name: "Small", lines: 20 }]),
  });
  const baseScan = scanWorkspace(repo.dir, { files: repo.files });
  const ratchet = buildInitialRatchet(baseScan, DEFAULT_LIMITS);
  assert.equal(evaluateRatchet(baseScan, ratchet).passed, true);
  repo.write("DESIGN.md", "# Design\n" + "b".repeat(16 * 1024));
  const res = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), ratchet);
  const rules = new Set(res.violations.map((v) => v.rule));
  assert.deepEqual([res.passed, rules.has("agents-md-size"), rules.has("boot-docs-size")], [false, false, true]);
});

test("coupling analyzer ignores comments/strings and separates net cross-module edges from healthy assembly/foundation edges", (t) => {
  const src = [
    "package relay",
    '// -ldflags "-X github.com/meow-club/clowder-ai-air/internal/relay.DefaultOfficialRelayURL=..."',
    "/* block comment github.com/meow-club/clowder-ai-air/internal/fake */",
    'import alias "github.com/meow-club/clowder-ai-air/internal/procutil"',
    'import (\n\t// "github.com/meow-club/clowder-ai-air/internal/commented"\n\t"github.com/meow-club/clowder-ai-air/internal/store"\n)',
    'const doc = "github.com/meow-club/clowder-ai-air/internal/notanimport"',
  ].join("\n");
  assert.deepEqual(analyzeGoSources(new Map([["a.go", src]])).get("a.go").Imports, ["internal/procutil", "internal/store"]);

  const graph = analyzeCouplingGraph(new Set([
    "internal/server->internal/engine", "internal/server->internal/accounts", "internal/localserver->internal/server",
    "internal/localserver->internal/accounts", "internal/accounts->internal/procutil", "internal/accounts->internal/usage",
    "internal/store->internal/i18n", "internal/store->internal/runtime", "internal/runtime->internal/procutil",
  ]));
  assert.equal(graph.totalEdges, 9);
  assert.deepEqual(graph.netEdges, ["internal/accounts->internal/usage", "internal/localserver->internal/accounts", "internal/store->internal/runtime"]);
  assert.deepEqual([graph.coupling, graph.maxDepth], [3, 4]);

  const repo = makeTempRepo(t, {
    "AGENTS.md": "# ok\n",
    "internal/a/a.go": goFile("a", [{ name: "F", lines: 10 }], ["internal/b"]),
    "internal/b/b.go": goFile("b", [{ name: "F", lines: 10 }]),
  });
  const baseScan = scanWorkspace(repo.dir, { files: repo.files });
  const ratchet = buildInitialRatchet(baseScan, DEFAULT_LIMITS);
  assert.equal(ratchet.limits.maxChainDepth, 2);
  repo.write("internal/c/c.go", goFile("c", [{ name: "F", lines: 10 }], ["internal/a"]));
  const deeper = scanWorkspace(repo.dir, { files: repo.files });
  const depthRes = evaluateRatchet(deeper, ratchet);
  assert.equal(depthRes.passed, false);
  assert.ok(depthRes.violations.some((v) => v.rule === "coupling-depth"));
  const deepRatchet = buildInitialRatchet(deeper, DEFAULT_LIMITS);
  assert.equal(deepRatchet.limits.maxChainDepth, 3);
  const { next, tightened } = computeRatcheted(baseScan, deepRatchet);
  assert.ok(tightened >= 1 && next.limits.maxChainDepth === 2);
});

test("TS/TSX scanner handles JSX text, generics, callbacks and stable ratchet keys across line shifts", (t) => {
  const makeBigTsx = (topComments, extraEffect = 0, extraArrow = false) => [
    "// header\n".repeat(topComments).trimEnd(),
    'import { useEffect, useState } from "react";',
    "export function monitor(): () => void { const r = 10 / 2 / 5; const re = /foo\\/bar/g; return () => { void r; void re; }; }",
    "export function Widget(L: <T>(zh: T, en: T) => T) {",
    "  const [n] = useState(0);",
    "  useEffect(() => {",
    Array.from({ length: 200 + extraEffect }, (_, i) => `    const e${i} = ${i};`).join("\n"),
    "    if (n > 0) { void L('a', 'b'); }",
    "  }, [n]);",
    "  return (<div>don't useState() // not a comment /* still text */{`tpl ${n > 0 ? `nested ${n}` : 'ok'}`}</div>);",
    "}",
    extraArrow ? `export const NewBig = (flag: boolean) =>\n  flag ? (\n    <div>\n${Array.from({ length: 198 }, (_, i) => `      <span>${i}</span>`).join("\n")}\n    </div>\n  ) : null;` : "",
  ].join("\n") + "\n";

  const repo = makeTempRepo(t, { "AGENTS.md": "# ok\n", "web/src/components/Widget.tsx": makeBigTsx(0) });
  const baseScan = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(baseScan.summary.webLongFuncs, 2);
  assert.equal(baseScan.webComponents.get("web/src/components/Widget.tsx").states, 1);
  assert.equal(baseScan.webComponents.get("web/src/components/Widget.tsx").effects, 1);
  assert.ok(baseScan.webFuncs.has("web/src/components/Widget.tsx::Widget") && baseScan.webFuncs.has("web/src/components/Widget.tsx::useEffect()"));

  const ratchet = buildInitialRatchet(baseScan, DEFAULT_LIMITS);
  assert.equal(evaluateRatchet(baseScan, ratchet).passed, true);
  repo.write("web/src/components/Widget.tsx", makeBigTsx(10));
  assert.equal(evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), ratchet).passed, true);
  repo.write("web/src/components/Widget.tsx", makeBigTsx(0, 25));
  const growRes = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), ratchet);
  assert.equal(growRes.passed, false);
  assert.ok(growRes.violations.some((v) => v.rule === "legacy-web-func-growth"));
  repo.write("web/src/components/Widget.tsx", makeBigTsx(0, 0, true));
  const newRes = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), ratchet);
  assert.equal(newRes.passed, false);
  assert.ok(newRes.violations.some((v) => v.rule === "new-web-long-func"));

  repo.write("web/src/components/Widget.tsx", ["export const Ok199 = (flag: boolean) =>", "  flag ? (", "    <div>", ...Array.from({ length: 194 }, (_, i) => `      <span>${i}</span>`), "    </div>", "  ) : null;"].join("\n") + "\n");
  const okScan = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(okScan.summary.webLongFuncs, 0);
  assert.equal(evaluateRatchet(okScan, {}).passed, true);

  repo.write("web/src/components/Widget.tsx", "export function Widget() { return null; }\n");
  const { next, tightened } = computeRatcheted(scanWorkspace(repo.dir, { files: repo.files }), ratchet);
  assert.ok(tightened >= 2 && Object.keys(next.webFuncs).length === 0);
});

test("web module coupling gate separates healthy assembly/foundation edges from net coupling and cycles", (t) => {
  const repo = makeTempRepo(t, {
    "AGENTS.md": "# ok\n",
    "web/src/App.tsx": 'import { Shell } from "./components/app/Shell";\nexport function App() { return Shell(); }\n',
    "web/src/components/app/Shell.tsx": 'import { Chat } from "../chat/Chat";\nexport function Shell() { return Chat(); }\n',
    "web/src/components/chat/Chat.tsx": 'import { Btn } from "../ui/Btn";\nimport { fmt } from "@/lib/fmt";\n// import { fake } from "../sidebar/Fake";\nconst s = "import \'../sidebar/Fake2\'";\nexport function Chat() { return Btn() + fmt() + s; }\n',
    "web/src/components/ui/Btn.tsx": 'import { fmt } from "../../lib/fmt";\nexport function Btn() { return fmt(); }\n',
    "web/src/lib/fmt.ts": 'export function fmt() { return "ok"; }\n',
  });
  const cleanScan = scanWorkspace(repo.dir, { files: repo.files });
  assert.deepEqual([cleanScan.summary.webTotalCouplingEdges, cleanScan.summary.webCouplingEdges, cleanScan.summary.webCycleNodes], [5, 0, 0]);
  const cleanRatchet = buildInitialRatchet(cleanScan, DEFAULT_LIMITS);
  assert.equal(evaluateRatchet(cleanScan, cleanRatchet).passed, true);

  repo.write("web/src/lib/fmt.ts", 'export { Chat } from "../components/chat/Chat";\nexport function fmt() { return "ok"; }\n');
  const cyclicScan = scanWorkspace(repo.dir, { files: repo.files });
  assert.deepEqual([cyclicScan.summary.webCouplingEdges, cyclicScan.summary.webCycleNodes], [1, 3]);
  const rules = new Set(evaluateRatchet(cyclicScan, cleanRatchet).violations.map((v) => v.rule));
  assert.ok(rules.has("web-coupling-edges") && rules.has("web-coupling-cycles") && rules.has("web-foundation-reverse-dep"));

  const relaxed = evaluateRatchet(cyclicScan, { limits: { maxWebCycleNodes: 99 } });
  assert.ok(!relaxed.passed && relaxed.violations.some((v) => v.rule === "web-coupling-cycles") && relaxed.violations.some((v) => v.rule === "web-foundation-reverse-dep"));

  const cyclicRatchet = buildInitialRatchet(cyclicScan, DEFAULT_LIMITS);
  const { next, tightened } = computeRatcheted(cleanScan, cyclicRatchet);
  assert.ok(cyclicRatchet.limits.maxWebCycleNodes === 0 && tightened >= 1 && next.limits.maxWebCouplingEdges === 0 && next.limits.maxWebCycleNodes === 0);
});

test("web foundation reverse-dep hard gate enforces lib -> nothing and ui -> lib only", (t) => {
  const repo = makeTempRepo(t, {
    "AGENTS.md": "# ok\n",
    "web/src/lib/a.ts": 'import { b } from "./b";\nexport const a = b;\n',
    "web/src/lib/b.ts": "export const b = 1;\n",
    "web/src/ui/Btn.tsx": 'import { a } from "../lib/a";\nexport function Btn() { return a; }\n',
    "web/src/components/chat/Chat.tsx": 'import { Btn } from "../../ui/Btn";\nexport function Chat() { return Btn(); }\n',
    "web/src/hooks/useChat.ts": "export const useChat = () => 1;\n",
  });
  const clean = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(clean.summary.webFoundationViolations, 0);
  assert.equal(evaluateRatchet(clean, buildInitialRatchet(clean, DEFAULT_LIMITS)).passed, true);

  repo.write("web/src/lib/b.ts", 'import { Btn } from "../ui/Btn";\nexport const b = Btn();\n');
  const libToUi = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(libToUi.summary.webFoundationViolations, 1);
  assert.deepEqual([libToUi.webFoundationViolations[0].fromFile, libToUi.webFoundationViolations[0].toFile], ["web/src/lib/b.ts", "web/src/ui/Btn.tsx"]);
  assert.ok(evaluateRatchet(libToUi, {}).violations.some((v) => v.rule === "web-foundation-reverse-dep"));

  repo.write("web/src/lib/b.ts", "export const b = 1;\n");
  repo.write("web/src/ui/Btn.tsx", 'import { useChat } from "../hooks/useChat";\nexport function Btn() { return useChat(); }\n');
  const uiToHooks = scanWorkspace(repo.dir, { files: repo.files });
  assert.deepEqual([uiToHooks.summary.webCycleNodes, uiToHooks.summary.webFoundationViolations], [0, 1]);
  const uiRes = evaluateRatchet(uiToHooks, {});
  assert.equal(uiRes.passed, false);
  assert.ok(uiRes.violations.some((v) => v.rule === "web-foundation-reverse-dep" && v.target === "web/src/ui/Btn.tsx"));
});

test("web import resolver maps ESM .js/.jsx extensions and static template dynamic imports into both cycle and foundation gates", (t) => {
  const repo = makeTempRepo(t, {
    "AGENTS.md": "# ok\n",
    "web/src/lib/auditProbe.ts": 'import { readValue } from "../components/auditProbe.js";\nexport function getValue() { return readValue(); }\n',
    "web/src/components/auditProbe.ts": 'import { getValue } from "../lib/auditProbe";\nexport function readValue() { return getValue(); }\n',
    "web/src/ui/LazyBtn.tsx": "export async function load(name: string) { const dyn = import(`./${name}`); void dyn; return import(`../components/auditProbe.js`); }\n",
  });
  const scan = scanWorkspace(repo.dir, { files: repo.files });
  assert.deepEqual([scan.summary.webCycleNodes, scan.summary.webFoundationViolations], [2, 2]);
  assert.deepEqual(scan.webFoundationViolations.map((v) => `${v.fromFile}->${v.toFile}`), [
    "web/src/lib/auditProbe.ts->web/src/components/auditProbe.ts",
    "web/src/ui/LazyBtn.tsx->web/src/components/auditProbe.ts",
  ]);
  const res = evaluateRatchet(scan, { limits: { maxWebCycleNodes: 0, maxWebCouplingEdges: 0 } });
  assert.ok(!res.passed && res.violations.some((v) => v.rule === "web-coupling-cycles") && res.violations.some((v) => v.rule === "web-foundation-reverse-dep"));

  repo.write("web/src/lib/auditProbe.ts", "export function getValue() { return 1; }\n");
  repo.write("web/src/ui/LazyBtn.tsx", "export async function load(name: string) { return import(`./${name}`); }\n");
  const clean = scanWorkspace(repo.dir, { files: repo.files });
  assert.deepEqual([clean.summary.webCycleNodes, clean.summary.webFoundationViolations], [0, 0]);
  assert.equal(evaluateRatchet(clean, buildInitialRatchet(clean, DEFAULT_LIMITS)).passed, true);
});

test("module suffixes reach the workspace graph even when the cycle limit is relaxed", (t) => {
  for (const [spec, ext] of [["js", "ts"], ["jsx", "tsx"], ["mjs", "mts"], ["cjs", "cts"]]) {
    const repo = makeTempRepo(t, {
      "web/src/lib/a.ts": `import { b } from "../components/b.${spec}"; export function a() { return b(); }`,
      [`web/src/components/b.${ext}`]: 'import { a } from "../lib/a"; export function b() { return a; }',
    });
    const scan = scanWorkspace(repo.dir, { files: repo.files });
    const result = evaluateRatchet(scan, { limits: { maxWebCycleNodes: 99 } });
    assert.equal(scan.summary.webCycleNodes, 2, spec);
    assert.ok(result.violations.some((v) => v.rule === "web-coupling-cycles"), spec);
    assert.ok(result.violations.some((v) => v.rule === "web-foundation-reverse-dep"), spec);
  }
});

test("debt-markers gate counts oxlint-disable directives independently without TODO/FIXME", (t) => {
  const repo = makeTempRepo(t, { "AGENTS.md": "# ok\n", "web/src/lib/clean.ts": "export const value = 1;\n" });
  const base = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(base.summary.debtMarkers, 0);
  const ratchet = buildInitialRatchet(base, DEFAULT_LIMITS);
  assert.equal(ratchet.limits.maxDebtMarkers, 0);
  repo.write("web/src/lib/clean.ts", "// oxlint-disable-next-line no-unused-vars\nexport const value = 1;\n/* oxlint-disable */\n");
  const withDisable = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(withDisable.summary.debtMarkers, 2);
  const res = evaluateRatchet(withDisable, ratchet);
  const rules = new Map(res.violations.map((v) => [v.rule, v.actual]));
  assert.deepEqual([res.passed, rules.get("code-debt-markers"), rules.get("debt-markers")], [false, 2, 2]);
});

test("dup-lines ratchet blocks new cross-file copy-paste and tightens strictly downward", (t) => {
  const mkDup = (tag) => [
    `export function build${tag}(items: string[], limit: number): string[] {`,
    "  const out: string[] = []; const seen = new Set<string>();",
    "  for (let i = 0; i < items.length; i += 1) {",
    "    const raw = items[i].trim();", '    if (!raw || raw.startsWith("#")) continue;',
    '    const normalized = raw.toLowerCase().replace(/\\s+/g, "-");',
    "    if (seen.has(normalized)) continue;", "    seen.add(normalized);",
    '    const clipped = normalized.length > limit ? normalized.slice(0, limit) + "..." : normalized;',
    '    const tagged = clipped + "::" + String(i + 1);',
    "    out.push(tagged);", "    if (out.length >= limit * 2) break;",
    "    const extra = tagged.toUpperCase(); void extra;",
    "  }", "  const sorted = out.sort((a, b) => a.localeCompare(b));",
    "  return sorted.slice(0, Math.max(1, limit));", "}", "",
  ].join("\n");
  const repo = makeTempRepo(t, {
    "AGENTS.md": "# ok\n",
    "web/src/lib/a.ts": mkDup("Alpha"),
    "web/src/lib/b.ts": "export function uniqueB(x: number): number { return x * 2 + 1; }\n",
  });
  const cleanScan = scanWorkspace(repo.dir, { files: repo.files });
  const cleanRatchet = buildInitialRatchet(cleanScan, DEFAULT_LIMITS);
  assert.equal(cleanScan.summary.dupLines, 0);
  assert.equal(evaluateRatchet(cleanScan, cleanRatchet).passed, true);

  repo.write("web/src/lib/b.ts", mkDup("Beta"));
  const dupScan = scanWorkspace(repo.dir, { files: repo.files });
  assert.ok(dupScan.summary.dupLines >= 24);
  const dupRes = evaluateRatchet(dupScan, cleanRatchet);
  assert.ok(!dupRes.passed && dupRes.violations.some((v) => v.rule === "dup-lines" && v.message.includes("web/src/lib/a.ts")));

  const { next, tightened } = computeRatcheted(cleanScan, buildInitialRatchet(dupScan, DEFAULT_LIMITS));
  assert.ok(tightened >= 1 && next.limits.maxDupLines === 0);
});

test("Go AST performance gate catches loop anti-patterns, leaked tickers, import aliases, and respects perf:allow with reason", (t) => {
  const repo = makeTempRepo(t, {
    "AGENTS.md": "# ok\n",
    "internal/perfcase/bad.go": [
      'package perfcase\nimport ("context"; "database/sql"; "net/url"; ex "os/exec"; re "regexp"; tm "time")',
      'func Bad(ctx context.Context, db *sql.DB, items []string, u *url.URL) string {',
      '\t_ = tm.NewTicker(tm.Second); out := ""',
      '\tfor _, it := range items { _ = u.Query(); _ = re.MustCompile(it); _, _ = db.QueryContext(ctx, "SELECT 1"); _ = ex.Command(it); out += it }',
      "\treturn out\n}",
      "func SafeFactory() *tm.Ticker { return tm.NewTicker(tm.Second) }",
      "func TwoTickersOneLeaked() { t1 := tm.NewTicker(tm.Second); defer t1.Stop(); t2 := tm.NewTicker(tm.Second); _ = t2 }",
      'func SafeStopAndEarlyReturn(items []string, delta string) string { t := tm.NewTicker(tm.Second); defer t.Stop(); var acc string; for _, it := range items { if it == "hit" { acc += delta; return acc } }; return acc }',
      'func SafeWithAllow(ctx context.Context, db *sql.DB, items []string) {',
      '\tfor _, it := range items {\n\t\t// perf:allow\n\t\t_, _ = db.QueryRowContext(ctx, "SELECT 1"), it\n\t}',
      '\tfor _, it := range items {\n\t\t// perf:allow chunked batch query\n\t\t_, _ = db.QueryRowContext(ctx, "SELECT 1"), it\n\t}',
      "}", "",
    ].join("\n"),
  });
  const scan = scanWorkspace(repo.dir, { files: repo.files });
  assert.deepEqual(scan.goPerfIssues.map((i) => i.rule).sort(), [
    "loop-regexp-compile", "loop-sql-query", "loop-sql-query", "loop-string-concat", "loop-subprocess", "ticker-no-stop", "ticker-no-stop",
  ]);
  const res = evaluateRatchet(scan, { limits: { maxGoLoopStringConcat: 0 } });
  assert.equal(res.passed, false);
  const vRules = new Set(res.violations.map((v) => v.rule));
  for (const r of ["go-perf:ticker-no-stop", "go-perf:loop-regexp-compile", "go-perf:loop-sql-query", "go-perf:loop-subprocess", "go-perf:loop-string-concat"]) {
    assert.ok(vRules.has(r));
  }
  const badRatchet = buildInitialRatchet(scan, DEFAULT_LIMITS);
  assert.equal(badRatchet.limits.maxGoLoopStringConcat, 1);
  repo.write("internal/perfcase/bad.go", "package perfcase\nfunc Clean() {}\n");
  const cleanScan = scanWorkspace(repo.dir, { files: repo.files });
  const { next, tightened } = computeRatcheted(cleanScan, badRatchet);
  assert.deepEqual([cleanScan.summary.goHardPerfIssues, cleanScan.summary.goLoopStringConcat, next.limits.maxGoLoopStringConcat], [0, 0, 0]);
  assert.ok(tightened >= 1);
});

test("entry bundle budget measures only index.html entry assets and blocks over-budget gzip growth", (t) => {
  const repo = makeTempRepo(t, {
    "web/dist/index.html": '<!doctype html><html><head><script type="module" src="/assets/index-abc.js"></script><link rel="stylesheet" href="/assets/index-abc.css"></head></html>',
    "web/dist/assets/index-abc.js": "console.log('entry');\n",
    "web/dist/assets/index-abc.css": "body{color:#111}\n",
    "web/dist/assets/lazy-huge.js": "x".repeat(200_000),
  });
  const dist = path.join(repo.dir, "web/dist");
  const metrics = measureEntryBundle(dist);
  assert.equal(metrics.entryFiles.length, 2);
  assert.equal(evaluateBundleBudget(metrics, { maxEntryJsGzipKB: 10, maxEntryCssGzipKB: 10 }).passed, true);
  const over = evaluateBundleBudget(metrics, { maxEntryJsGzipKB: 0.001, maxEntryCssGzipKB: 10 });
  assert.deepEqual([over.passed, over.violations.length], [false, 1]);

  repo.write("web/dist/index.html", "<!doctype html><html><body>empty</body></html>");
  const emptyRes = evaluateBundleBudget(measureEntryBundle(dist), { maxEntryJsGzipKB: 960, maxEntryCssGzipKB: 145 });
  assert.deepEqual([emptyRes.passed, emptyRes.violations.length], [false, 1]);
});

test("bench record helpers parse Go bench output, merge same-commit Go/Web snapshots, and tolerate corrupt cache", (t) => {
  const repo = makeTempRepo(t, { "corrupt.json": "{not valid json" }, { prefix: "clowder-bench-rec-" });
  assert.deepEqual(loadBenchHistory(path.join(repo.dir, "missing.json")), { version: 1, records: [] });
  assert.deepEqual(loadBenchHistory(path.join(repo.dir, "corrupt.json")), { version: 1, records: [] });

  const goMap = goSummaryToMap([
    "BenchmarkBuildSummary3000Calls-10    20   50000000 ns/op   24000000 B/op   300000 allocs/op",
    "BenchmarkBuildSummary3000Calls-10    20   60000000 ns/op   26000000 B/op   320000 allocs/op",
    "BenchmarkACPParserLongReply-10       50   20000000 ns/op    25.50 MB/s   10000000 B/op   100000 allocs/op",
  ].join("\n"));
  assert.deepEqual([goMap.BuildSummary3000Calls.ns, goMap.BuildSummary3000Calls.bytes, goMap.BuildSummary3000Calls.allocs, goMap.ACPParserLongReply.mbps], [55e6, 25e6, 310000, 25.5]);

  let hist = mergeBenchRecord({ version: 1, records: [] }, { hash: "bbbb222", fullHash: "bbbb222222222222", ts: 2000, msg: "second", go: { BuildSummary3000Calls: { ns: 1e7, bytes: 8e6, allocs: 5e4 } } });
  hist = mergeBenchRecord(hist, { hash: "aaaa111", fullHash: "aaaa111111111111", ts: 1000, msg: "first", go: goMap });
  hist = mergeBenchRecord(hist, { hash: "bbbb222", fullHash: "bbbb222222222222", ts: 2000, msg: "second", web: { streamScriptMs: 400, bootDomNodes: 800, streamHeapPeakMB: 120 } });
  assert.deepEqual(hist.records.map((r) => r.hash), ["aaaa111", "bbbb222"]);
  assert.deepEqual([hist.records[1].go.BuildSummary3000Calls.ns, hist.records[1].web.streamScriptMs], [1e7, 400]);
});

test("collect.mjs normalizes bench-history geometric-mean indices and handles missing history cleanly", (t) => {
  const repo = makeTempRepo(t, { "internal/a/a.go": "package a\nfunc OK() int { return 1 }\n" }, { initGit: true, commitMsg: "init" });
  repo.installScripts(HEALTH_COLLECT_SCRIPTS);
  const run = (histPath) => {
    assert.equal(repo.runNode("scripts/health/collect.mjs", ["--skip-ci", "--bench-history", histPath]).status, 0);
    return JSON.parse(fs.readFileSync(path.join(repo.dir, "dist/health/metrics.json"), "utf8"));
  };
  const emptyData = run(path.join(repo.dir, "nonexistent.json"));
  assert.deepEqual([emptyData.benchCount, emptyData.benchHistory], [0, []]);

  const histPath = repo.write("bench-history.json", JSON.stringify({
    version: 1,
    records: [
      { hash: "1111aaa", fullHash: "1111aaa000", tag: "v1.0.0", ts: 1700000000, msg: "base", go: { BuildSummary3000Calls: { ns: 5e7, bytes: 2e7, allocs: 2e5 }, ACPParserLongReply: { ns: 2e7, bytes: 1e7, allocs: 1e5 } }, web: { streamScriptMs: 1000, bootDomNodes: 4000, streamHeapPeakMB: 200 } },
      { hash: "2222bbb", fullHash: "2222bbb000", tag: "opt", ts: 1700003600, msg: "2x faster", go: { BuildSummary3000Calls: { ns: 2.5e7, bytes: 1e7, allocs: 1e5 }, ACPParserLongReply: { ns: 1e7, bytes: 5e6, allocs: 5e4 } }, web: { streamScriptMs: 500, bootDomNodes: 2000, streamHeapPeakMB: 100 } },
    ],
  }));
  const data = run(histPath);
  assert.deepEqual([data.benchCount, data.benchHistory[0].perfIdx, data.benchHistory[0].memIdx, data.benchHistory[1].perfIdx, data.benchHistory[1].memIdx], [2, 1, 1, 0.5, 0.5]);
  const html = fs.readFileSync(path.join(repo.dir, "dist/health/index.html"), "utf8");
  assert.ok(html.includes('id="structCabin"') && html.includes('id="perfCabin"'));
});

test("scanDocLinks validates governance doc relative links, ignores non-paths, and blocks missing/escaping targets", (t) => {
  const validRepo = makeTempRepo(t, {
    "AGENTS.md": "[design](DESIGN.md)\n[postmortem](docs/postmortem/README.md#section)\n[ui](docs/ui-review-cases.md?raw=1)",
    "DESIGN.md": "[engine](internal/engine/engine.go#L99999)\n![pic](docs/assets/demo.png)\n",
    "docs/ui-review-cases.md": "[agents](../AGENTS.md)\n",
    "docs/postmortem/README.md": "[case](pr1.md)\n",
    "docs/postmortem/pr1.md": "[eng](../../internal/engine/engine.go#L12345)\n",
    "docs/assets/demo.png": "png",
    "internal/engine/engine.go": "package engine\n",
  });
  const validScan = scanWorkspace(validRepo.dir, { files: validRepo.files });
  assert.deepEqual(validScan.docLinkIssues, []);
  assert.equal(evaluateRatchet(validScan, {}).passed, true);
  assert.deepEqual(scanDocLinks(validRepo.dir, ["DESIGN.md"]), []);

  const brokenRepo = makeTempRepo(t, { "docs/postmortem/bad.md": "# Bad\n[missing](../../internal/engine/missing.go)\n![missing-img](../../docs/assets/missing.png)" });
  const brokenScan = scanWorkspace(brokenRepo.dir, { files: brokenRepo.files });
  assert.equal(brokenScan.docLinkIssues.length, 2);
  const brokenRes = evaluateRatchet(brokenScan, {});
  assert.equal(brokenRes.passed, false);
  assert.deepEqual(brokenRes.violations.filter((v) => v.rule === "doc-broken-link").map((v) => v.target), ["docs/postmortem/bad.md:2", "docs/postmortem/bad.md:3"]);

  const ignoreRepo = makeTempRepo(t, {
    "AGENTS.md": [
      "[gh](https://github.com/meow-club/clowder-ai-air)", "[mail](mailto:test@example.invalid)", "[anchor](#local-heading)",
      "[tpl](<placeholder>.md)", "[dyn](docs/${name}.md)", "[br](docs/{file}.md)", "[dots](docs/.../foo.md)",
      "inline `[fake](nope.md)`", "```markdown\n[fenced](also-nope.md)\n```", "~~~md\n[tilde](tilde-nope.md)\n~~~",
    ].join("\n"),
  });
  assert.deepEqual(scanDocLinks(ignoreRepo.dir, ignoreRepo.files), []);

  const escapeRepo = makeTempRepo(t, { "docs/postmortem/escape.md": "[escape](../../../../etc/passwd)\n" });
  assert.deepEqual(scanDocLinks(escapeRepo.dir, escapeRepo.files), [{ file: "docs/postmortem/escape.md", line: 1, target: "../../../../etc/passwd" }]);

  const noDocRepo = makeTempRepo(t, { "internal/a/a.go": "package a\nfunc OK() int { return 1 }\n" });
  assert.deepEqual(scanWorkspace(noDocRepo.dir, { files: noDocRepo.files }).docLinkIssues, []);
});

test("scanStoreTableColumns tracks effective columns across CREATE/ALTER/DROP and emits non-blocking wide-table warning at 40 cols", (t) => {
  const mkCols = (n) => Array.from({ length: n }, (_, i) => `\tc${i + 1} TEXT NOT NULL DEFAULT ''`).join(",\n");
  const repo = makeTempRepo(t, {
    "AGENTS.md": "# ok\n",
    "internal/store/store_schema.go": [
      "package store\nconst coreSchemaSQL = `\nCREATE TABLE IF NOT EXISTS wide_ok (",
      "\tid TEXT PRIMARY KEY, -- inline comment with , comma", "/* block comment col_fake TEXT, */",
      mkCols(37) + ",", "\tPRIMARY KEY (id), UNIQUE(id, c1), FOREIGN KEY (c1) REFERENCES other(id), CHECK (c1 != 'a,b'), CONSTRAINT chk_ok CHECK (c2 != '')",
      ");\nCREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(content);\n`",
    ].join("\n"),
    "internal/store/store_migrations.go": [
      "package store\nvar columnMigrationStatements = []string{",
      "\t// `ALTER TABLE wide_ok ADD COLUMN commented_out TEXT`,",
      "\t`ALTER TABLE wide_ok ADD COLUMN extra_a TEXT NOT NULL DEFAULT ''`,",
      "\t`ALTER TABLE wide_ok ADD COLUMN extra_b TEXT NOT NULL DEFAULT ''`,",
      "\t`ALTER TABLE wide_ok RENAME COLUMN extra_b TO extra_b_renamed`,",
      "\t`ALTER TABLE wide_ok DROP COLUMN c37`,\n}",
    ].join("\n"),
  });
  const underScan = scanWorkspace(repo.dir, { files: repo.files });
  assert.equal(underScan.storeTables.length, 1);
  assert.deepEqual([underScan.storeTables[0].table, underScan.storeTables[0].cols], ["wide_ok", 39]);
  assert.ok(underScan.storeTables[0].columns.includes("extra_b_renamed") && !underScan.storeTables[0].columns.includes("c37") && !underScan.storeTables[0].columns.includes("commented_out"));
  const underRes = evaluateRatchet(underScan, {});
  assert.equal(underRes.passed, true);
  assert.deepEqual(underRes.warnings, []);

  repo.write("internal/store/store_migrations.go", "package store\nvar m = []string{\n\t`ALTER TABLE wide_ok ADD COLUMN extra_a TEXT`,\n\t`ALTER TABLE wide_ok ADD COLUMN extra_b TEXT`,\n\t`ALTER TABLE wide_ok ADD COLUMN extra_c TEXT`,\n\t`ALTER TABLE wide_ok DROP COLUMN c37`,\n}");
  const warnScan = scanWorkspace(repo.dir, { files: repo.files });
  assert.deepEqual([warnScan.storeTables[0].cols, warnScan.summary.wideTableWarnings], [WIDE_TABLE_WARN_COLS, 1]);
  const warnRes = evaluateRatchet(warnScan, {});
  assert.equal(warnRes.passed, true, "wide-table warning must be non-blocking");
  assert.equal(warnRes.violations.length, 0);
  assert.equal(warnRes.warnings.length, 1);
  assert.equal(warnRes.warnings[0].rule, "wide-table-warn");
  assert.equal(warnRes.warnings[0].actual, 40);
  assert.equal(warnRes.warnings[0].limit, 40);

  const ratchet = buildInitialRatchet(warnScan, DEFAULT_LIMITS);
  assert.equal(Object.hasOwn(ratchet.limits, "wideTableWarnCols"), false);
  const overrideRes = evaluateRatchet(warnScan, { limits: { wideTableWarnCols: 99 } });
  assert.equal(overrideRes.passed, true);
  assert.equal(overrideRes.warnings.length, 1, "ratchet.limits.wideTableWarnCols must not silence wide-table warning");
  assert.equal(overrideRes.warnings[0].limit, WIDE_TABLE_WARN_COLS);
  assert.equal(Object.hasOwn(computeRatcheted(warnScan, { ...ratchet, limits: { ...ratchet.limits, wideTableWarnCols: 99 } }).next.limits, "wideTableWarnCols"), false);

  const noStoreRepo = makeTempRepo(t, { "internal/a/a.go": "package a\nfunc OK() {}\n" });
  assert.deepEqual(scanStoreTableColumns(noStoreRepo.dir, noStoreRepo.files), []);
});

test("debt split ignores SkippedCount, isolates t.Skip to test files, and blocks codeDebtMarkers", () => {
  const bizSample = "package storage\nfunc Scan() int { w := 0; w += e.SkippedCount; return w }\n";
  assert.deepEqual([countCodeDebtMarkers(bizSample), countTestSkips(bizSample), countDebtMarkers(bizSample, "internal/storage/scanner.go")], [0, 0, 0]);
  const testSample = 'package storage\nimport "testing"\nfunc TestFoo(t *testing.T) { t.Skipf("os"); t.Skip("env") }\n';
  assert.deepEqual([countCodeDebtMarkers(testSample), countTestSkips(testSample), countDebtMarkers(testSample, "internal/storage/scanner_test.go")], [0, 2, 2]);
  const oxlintSample = "/* oxlint-disable no-explicit-any */\nexport const x = 1;\n";
  assert.deepEqual([countCodeDebtMarkers(oxlintSample), countDebtMarkers(oxlintSample, "web/src/a.ts")], [1, 1]);

  const fakeCleanScan = {
    summary: { debtMarkers: 2, codeDebtMarkers: 0, testSkips: 2, bigFiles: 0, couplingEdges: 0, maxChainDepth: 0, webCouplingEdges: 0, webCycleNodes: 0, webFoundationViolations: 0, dupLines: 0, goLoopStringConcat: 0, agentsKB: 1, bootKB: 1 },
    bizFiles: new Map(), goFuncs: new Map(), webFuncs: new Map(), webComponents: new Map(),
    goPerfIssues: [], docLinkIssues: [], storeTables: [], webFoundationViolations: [], webCycles: [],
  };
  const ratchet = buildInitialRatchet(fakeCleanScan, DEFAULT_LIMITS);
  assert.deepEqual([ratchet.limits.maxCodeDebtMarkers, ratchet.limits.maxDebtMarkers, evaluateRatchet(fakeCleanScan, ratchet).passed], [0, 2, true]);
  const res = evaluateRatchet({ ...fakeCleanScan, summary: { ...fakeCleanScan.summary, codeDebtMarkers: 1, debtMarkers: 3 } }, ratchet);
  assert.ok(!res.passed && res.violations.some((v) => v.rule === "code-debt-markers") && res.violations.some((v) => v.rule === "debt-markers"));
});

test("health dashboard static guards: no fake 60fps/0 TBT fallbacks, no undefined CSS vars/badge-danger, no keyframes/setInterval", () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const [tpl, css, js] = ["template.html", "health.css", "health.js"].map((f) => fs.readFileSync(path.join(dir, f), "utf8"));
  assert.ok(tpl.includes('data-cabin="evo"') && tpl.includes('id="evoCabin"'));
  assert.ok(!js.includes("?? 60") && !js.includes("streamTbtMs ?? 0") && !js.includes("badge-danger") && !js.includes("setInterval("));
  assert.ok(!css.includes("@keyframes") && js.includes("requestAnimationFrame"));
  const definedVars = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
  const missingVars = [...new Set([...css.matchAll(/var\(\s*(--[a-z0-9-]+)\b/gi)].map((m) => m[1]).filter((v) => !definedVars.has(v)))];
  assert.deepEqual(missingVars, []);
});

test("scanCompatSunsets enforces calendar retirement dates and warns within 14 days", (t) => {
  const repo = makeTempRepo(t, {
    "AGENTS.md": "# ok\n",
    "internal/store/legacy.go": [
      "package store",
      "// compat(sunset: 2027-01-10): drop legacy field\nfunc KeepFuture() {}",
      "// compat(sunset: 2026-12-30): upcoming cleanup\nfunc WarnSoon() {}",
      "// compat(sunset: 2026-12-21): past due shim\nfunc Expired() {}",
      "// compat(sunset: 2027-02-30): impossible calendar date\nfunc BadDate() {}",
      'const ignoredLiteral = "compat(sunset: 2020-01-01)"',
    ].join("\n"),
    "internal/store/legacy_test.go": "package store\n// compat(sunset: 2020-01-01): test files must be ignored\n",
    "scripts/deploy.sh": "# compat(sunset: 2026-12-22): due today is still warning not failure\n",
  });
  assert.deepEqual(scanCompatSunsets(repo.dir, repo.files, "2026-12-22").map(({ file, sunset, status, daysLeft }) => ({ file, sunset, status, daysLeft })), [
    { file: "internal/store/legacy.go", sunset: "2027-01-10", status: "active", daysLeft: 19 },
    { file: "internal/store/legacy.go", sunset: "2026-12-30", status: "soon", daysLeft: 8 },
    { file: "internal/store/legacy.go", sunset: "2026-12-21", status: "expired", daysLeft: -1 },
    { file: "internal/store/legacy.go", sunset: "2027-02-30", status: "invalid", daysLeft: null },
    { file: "scripts/deploy.sh", sunset: "2026-12-22", status: "soon", daysLeft: 0 },
  ]);
  const res = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files, nowDate: "2026-12-22" }), {});
  assert.equal(res.passed, false);
  assert.deepEqual(res.violations.map((v) => v.rule).sort(), ["compat-sunset-expired", "compat-sunset-invalid"]);
  assert.deepEqual([res.warnings.filter((w) => w.rule === "compat-sunset-soon").length, COMPAT_SUNSET_WARN_DAYS], [2, 14]);

  repo.write("internal/store/legacy.go", "package store\n// compat(sunset: 2027-01-10): ok\nfunc KeepFuture() {}\n");
  const cleanRes = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files, nowDate: "2026-12-22" }), {});
  assert.deepEqual([cleanRes.passed, cleanRes.warnings.filter((w) => w.rule === "compat-sunset-soon").length], [true, 1]);
});

test("conserved metrics primitives cover all languages, routes, and squash inner fixes", () => {
  for (const [p, expected] of [
    ["cmd/clowder-desktop/embedded_browser_darwin.m", true], ["cmd/clowder-desktop/embedded_wk_darwin.h", true],
    ["cmd/clowder-desktop/embedded_wk.js", true], ["internal/library/mcp_parse.go", true],
    ["internal/library/mcp_parse_test.go", false], ["web/tests/foo.test.ts", false],
    ["internal/server/webdist/app.js", false], ["docs/ADR.md", false], ["web/package.json", false],
  ]) assert.equal(isNonTestSource(p), expected, p);
  for (const [p, sub] of [
    ["internal/library/mcp_parse.go", "internal/library"], ["cmd/clowder-desktop/embedded_wk.js", "cmd/clowder-desktop"],
    ["web/src/components/library/McpTab.tsx", "web/src/components/library"], ["web/src/hooks/useTopicWorkbench.ts", "web/src/hooks"],
  ]) assert.equal(subsystemOf(p), sub, p);

  assert.deepEqual(extractHttpRoutes('// "GET /api/v1/commented"\ns.mux.HandleFunc("GET /api/v1/health", h)\n"POST /api/v1/memory/items/{id}/translate"\n"GET /api/v1/health"'), [
    "GET /api/v1/health", "POST /api/v1/memory/items/{id}/translate",
  ]);
  assert.equal(countInnerFixCommits("* feat(desktop): initial\n* fix(desktop): patch\n* hotfix: guard\n* chore: fmt"), 2);
});

test("collect.mjs tracks conserved mass, public surface, ADR edits, and title-free churn", (t) => {
  const repo = makeTempRepo(t, {
    "AGENTS.md": "# rules\n",
    "internal/server/routes.go": 'package server\nfunc reg() {\n  _ = "GET /api/v1/health"\n}\n',
    "cmd/clowder-desktop/bridge.m": Array.from({ length: 30 }, (_, i) => `int f${i}() { return ${i}; }`).join("\n") + "\n",
  }, { initGit: true, commitMsg: "feat(init): initial files" });

  repo.write("internal/server/routes.go", 'package server\nfunc reg() {\n  _ = "GET /api/v1/health"\n  _ = "POST /api/v1/items/translate"\n}\n');
  repo.write("docs/ADR.md", "# ADR\n");
  repo.write("cmd/clowder-desktop/bridge.m", Array.from({ length: 35 }, (_, i) => (i < 15 ? `int f${i}() { return ${i}; }` : `int g${i}() { return ${i * 2}; }`)).join("\n") + "\n");
  repo.commit("feat(desktop): big squash feature\n\n* feat(desktop): core\n* fix(desktop): first patch\n* fix(desktop): second patch");

  repo.installScripts(HEALTH_COLLECT_SCRIPTS);
  assert.equal(repo.runNode("scripts/health/collect.mjs", ["--skip-ci"]).status, 0);
  const data = JSON.parse(fs.readFileSync(path.join(repo.dir, "dist/health/metrics.json"), "utf8"));
  assert.equal(data.commits.length, 2);
  const [c1, c2] = data.commits;
  assert.deepEqual([c1.routes, c1.adrChanged, c1.modDelta["cmd/clowder-desktop"]], [1, true, 30]);
  assert.deepEqual([c2.routes, c2.surface, c2.adrChanged, c2.adrChanges20, c2.innerFixes, c2.reworkRate], [2, 2, true, 2, 2, 0]);
  assert.ok(c2.churnRate > 20 && data.subsystemLocs["cmd/clowder-desktop"] === 35);
});

test("semantic-review-warn emits non-blocking conserved-quantity warning without false positives", (t) => {
  const repo = makeTempRepo(t, {
    "internal/core/old_test.go": "package core\n" + "// unchanged\n".repeat(599),
    "AGENTS.md": "# rules\n", "docs/ADR.md": "# ADR\n",
    "internal/server/routes.go": 'package server\nfunc register() {\n  _ = "GET /api/v1/health"\n  _ = "POST /api/v1/ping"\n}\n',
    "internal/store/store_schema.go": "package store\nconst coreSchemaSQL = `\nCREATE TABLE IF NOT EXISTS topics (id TEXT PRIMARY KEY);\n`\n",
    "internal/core/a.go": "package core\n" + "func f0() {}\n".repeat(40),
  });
  assert.equal(scanSemanticReviewDelta(repo.dir), null);
  repo.git("init", "-q", "-b", "main");
  repo.git("config", "core.quotePath", "true");
  repo.commit("init main");
  assert.deepEqual(evaluateRatchet(scanWorkspace(repo.dir), {}).warnings.filter((w) => w.rule === "semantic-review-warn"), []);

  repo.git("checkout", "-qb", "feat/check-review-warn");
  repo.write("internal/core/big_test.go", "package core\n" + "// test line\n".repeat(200));
  repo.write("internal/server/routes.go", 'package server\nfunc register() {\n  _ = "GET /api/v1/health"\n  _ = "GET /api/v1/only-one-new"\n}\n');
  repo.write("internal/server/routes_moved.go", 'package server\nfunc registerMoved() {\n  _ = "POST /api/v1/ping"\n}\n');
  repo.write("internal/store/store_schema.go", "package store\nconst coreSchemaSQL = `\nCREATE TABLE IF NOT EXISTS topics (id TEXT PRIMARY KEY, title TEXT);\n`\n");
  repo.git("mv", "internal/core/old_test.go", "internal/core/moved_test.go");
  repo.git("mv", "internal/core/a.go", "internal/core/a_renamed.go");
  repo.commit("chore: test noise-free conserved checks");

  const quietScan = scanWorkspace(repo.dir);
  assert.ok(quietScan.semanticReviewDelta.netBizLoc < SEMANTIC_REVIEW_THRESHOLDS.netBizLoc);
  assert.deepEqual([quietScan.semanticReviewDelta.testAdd, quietScan.semanticReviewDelta.testNetLoc], [201, 201]);
  assert.deepEqual(quietScan.semanticReviewDelta.topTestFiles, [{ file: "internal/core/big_test.go", net: 201 }]);
  assert.deepEqual([quietScan.semanticReviewDelta.addedRoutes, quietScan.semanticReviewDelta.addedTables, quietScan.semanticReviewDelta.adrDocs], [["GET /api/v1/only-one-new"], [], []]);
  assert.equal(evaluateSemanticReviewWarning(quietScan.semanticReviewDelta), null);
  const quietRes = evaluateRatchet(quietScan, {});
  assert.equal(quietRes.passed, true);
  assert.deepEqual(quietRes.warnings.filter((w) => w.rule === "semantic-review-warn"), []);

  const bloatWarn = evaluateSemanticReviewWarning({ ...quietScan.semanticReviewDelta, netBizLoc: 10, testAdd: 320, testNetLoc: 300, topTestFiles: [{ file: "internal/engine/peer_test.go", net: 300 }] });
  assert.ok(bloatWarn?.reasons.some((r) => r.includes("internal/engine/peer_test.go +300") && r.includes("表驱动/共享夹具")));
  assert.equal(evaluateSemanticReviewWarning({ ...quietScan.semanticReviewDelta, netBizLoc: 200, testAdd: 500, testNetLoc: 480 }), null);

  repo.write("cmd/clowder-desktop/bridge.m", Array.from({ length: 500 }, (_, i) => `int m${i}(void) { return ${i}; }`).join("\n") + "\n");
  repo.write("cmd/clowder-desktop/新 桥接.h", Array.from({ length: 350 }, (_, i) => `static inline int h${i}(void) { return ${i}; }`).join("\n") + "\n");
  repo.write("internal/server/routes_moved.go", 'package server\nfunc registerMoved() {\n  _ = "POST /api/v1/ping"\n  _ = "POST /api/v1/second-new"\n}\n');
  repo.write("internal/store/store_schema.go", "package store\nconst coreSchemaSQL = `\nCREATE TABLE IF NOT EXISTS topics (id TEXT PRIMARY KEY, title TEXT);\nCREATE TABLE IF NOT EXISTS shadow_audit (id TEXT PRIMARY KEY);\n`\n");
  fs.appendFileSync(path.join(repo.dir, "docs/ADR.md"), "\n## 999: relaxed rule\n");

  const loudScan = scanWorkspace(repo.dir), delta = loudScan.semanticReviewDelta;
  assert.ok(delta.baseRef === "main" && delta.netBizLoc >= SEMANTIC_REVIEW_THRESHOLDS.netBizLoc);
  assert.deepEqual([delta.addedRoutes, delta.addedTables, delta.adrDocs, delta.topSubsystems[0].name], [["GET /api/v1/only-one-new", "POST /api/v1/second-new"], ["shadow_audit"], ["docs/ADR.md"], "cmd/clowder-desktop"]);
  const loudRes = evaluateRatchet(loudScan, {});
  const reviewWarns = loudRes.warnings.filter((w) => w.rule === "semantic-review-warn");
  assert.ok(loudRes.passed && reviewWarns.length === 1 && reviewWarns[0].reasons.length === 4);
  assert.ok(reviewWarns[0].message.includes("cmd/clowder-desktop") && reviewWarns[0].message.includes("shadow_audit") && reviewWarns[0].message.includes("docs/ADR.md"));

  const ratchet = buildInitialRatchet(loudScan, DEFAULT_LIMITS);
  assert.equal(Object.hasOwn(ratchet.limits, "semanticReview"), false);
  assert.equal(Object.hasOwn(computeRatcheted(loudScan, ratchet).next.limits, "semanticReview"), false);

  repo.installScripts(HEALTH_CHECK_SCRIPTS);
  repo.write("scripts/health/ratchet.json", JSON.stringify(ratchet, null, 2) + "\n");
  const summaryFile = path.join(repo.dir, "step_summary.md");
  const res = repo.runNode("scripts/health/check.mjs", ["--json", "--github-summary", "--base", "main"], { env: { ...process.env, GITHUB_STEP_SUMMARY: summaryFile } });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.ok(parsed.passed && parsed.warnings.filter((w) => w.rule === "semantic-review-warn").length === 1);
  const summaryMd = fs.readFileSync(summaryFile, "utf8");
  assert.ok(summaryMd.includes("### Warnings (non-blocking)") && summaryMd.includes("[semantic-review-warn]"));
});

test("collect.mjs matches web-test matrix job names and records failed runs without dropping them", async () => {
  const matrixJobs = [
    { name: "go-test (ubuntu-latest)", conclusion: "success", steps: [{ name: "Run Go tests (Linux with race detector)", started_at: "2026-12-23T00:00:00Z", completed_at: "2026-12-23T00:02:05Z" }] },
    { name: "web-test (ubuntu-latest)", conclusion: "success", steps: [{ name: "Lint, typecheck, test, and verify entry bundle budget (Linux)", started_at: "2026-12-23T00:00:10Z", completed_at: "2026-12-23T00:00:55Z" }] },
    { name: "web-test (windows-latest)", conclusion: "failure", steps: [{ name: "Run web tests (Windows native)", started_at: "2026-12-23T00:00:10Z", completed_at: "2026-12-23T00:01:40Z" }] },
  ];
  assert.deepEqual(extractCIJobDurations(matrixJobs), { goSec: 125, webSec: 45, failedJobs: ["web-test (windows-latest)"] });
  assert.deepEqual(extractCIJobDurations([{ name: "web-test (windows-latest)", conclusion: "success", steps: [{ name: "Run web tests (Windows native)", started_at: "2026-12-23T00:00:00Z", completed_at: "2026-12-23T00:01:10Z" }] }]), { goSec: null, webSec: 70, failedJobs: [] });

  const runs = [
    { id: 300, head_sha: "sha_fail_fast", conclusion: "failure", updated_at: "2026-12-23T03:00:00Z" },
    { id: 299, head_sha: "sha_cancelled", conclusion: "cancelled", updated_at: "2026-12-23T02:50:00Z" },
    { id: 298, head_sha: "sha_rerun", conclusion: "success", updated_at: "2026-12-23T02:40:00Z" },
    { id: 290, head_sha: "sha_rerun", conclusion: "failure", updated_at: "2026-12-23T02:30:00Z" },
    { id: 250, head_sha: "sha_legacy", conclusion: "success", updated_at: "2026-12-22T19:00:00Z" },
  ];
  const jobsByRunId = { 300: { jobs: [{ name: "go-test (ubuntu-latest)", conclusion: "failure", steps: [] }] }, 298: { jobs: matrixJobs.slice(0, 2) }, 250: { jobs: matrixJobs.slice(0, 2) } };
  const fetchedIds = [];
  const { cache, fetched } = await collectCIDurations(runs, async (id) => (fetchedIds.push(id), jobsByRunId[id] || null), { sha_legacy: { runId: 250, goSec: 125, webSec: null, totalSec: null, at: "2026-12-22T19:00:00Z" } });
  assert.deepEqual([fetched, fetchedIds, cache.sha_cancelled, cache.sha_fail_fast.conclusion, cache.sha_fail_fast.failedJobs, cache.sha_fail_fast.goSec, cache.sha_rerun.runId, cache.sha_rerun.conclusion, cache.sha_rerun.webSec, cache.sha_legacy.webSec, cache.sha_legacy.totalSec], [
    3, [300, 298, 250], undefined, "failure", ["go-test (ubuntu-latest)"], null, 298, "success", 45, 45, 170,
  ]);
});

test("same CI run refreshes on attempt, conclusion or timestamp and clears resolved failures", async () => {
  const sha = "8691f08c55e76f5e87f4aaa28fcbd59292104c2f";
  const run = { head_sha: sha, id: 51265289425, run_attempt: 2, conclusion: "success", updated_at: "2026-12-23T06:50:47Z" };
  const prev = { runId: run.id, conclusion: "failure", at: "2026-12-23T06:38:48Z", failedJobs: ["go-test (ubuntu-latest)", "go-test (windows-latest)"], goSec: 209, webSec: 77, totalSec: 286 };
  const jobs = [
    { name: "go-test (ubuntu-latest)", conclusion: "success", steps: [{ name: "Run Go tests (Linux with race detector)", started_at: "2026-12-23T06:40:27Z", completed_at: "2026-12-23T06:43:25Z" }] },
    { name: "web-test (ubuntu-latest)", conclusion: "success", steps: [{ name: "Lint, typecheck, test, and verify entry bundle budget (Linux)", started_at: "2026-12-23T06:23:51Z", completed_at: "2026-12-23T06:25:08Z" }] },
  ];
  for (const old of [prev, { ...prev, conclusion: "success", at: run.updated_at }, { ...prev, runAttempt: 2, at: run.updated_at }, { ...prev, runAttempt: 2, conclusion: "success" }]) {
    const { cache } = await collectCIDurations([run], async () => ({ jobs }), { [sha]: old });
    assert.deepEqual(normalizeCacheEntry(cache[sha]), { runId: run.id, runAttempt: 2, conclusion: "success", at: run.updated_at, goSec: 178, webSec: 77, totalSec: 255 });
  }
});

test("CORE_BENCH_MEM_KEYS includes high-frequency queries and alerts on worst single-item regression instead of geometric mean", (t) => {
  for (const k of ["ListTopics300", "ListAttentionTopics300", "HTTPListTopics300", "HTTPInbox300", "SearchFTS3000Messages"]) {
    assert.ok(CORE_BENCH_MEM_KEYS.includes(k));
  }
  const baseGo = { BuildSummary3000Calls: { ns: 100, bytes: 1e7 }, ACPParserLongReply: { ns: 100, bytes: 5e6 }, HTTPListMessagesPageHeavyTools: { ns: 100, bytes: 1.5e7 }, ListTopics300: { ns: 100, bytes: 1e6 }, ListAttentionTopics300: { ns: 100, bytes: 3e4 }, HTTPListTopics300: { ns: 100, bytes: 1.8e6 }, HTTPInbox300: { ns: 100, bytes: 4.5e4 }, SearchFTS3000Messages: { ns: 100, bytes: 2e5 } };
  const repo = makeTempRepo(t, {
    "bench-history.json": JSON.stringify({
      version: 1,
      records: [
        { hash: "base111", ts: 1700000000, go: baseGo, web: {} },
        { hash: "reg222", ts: 1700003600, go: { ...baseGo, BuildSummary3000Calls: { ns: 100, bytes: 6e6 }, ACPParserLongReply: { ns: 100, bytes: 3e6 }, HTTPListMessagesPageHeavyTools: { ns: 100, bytes: 9e6 }, ListTopics300: { ns: 100, bytes: 1.3e6 }, HTTPListTopics300: { ns: 100, bytes: 2.124e6 } }, web: {} },
      ],
    }),
  }, { prefix: "bench-worst-" });
  const norm = loadNormalizedBenchHistory(path.join(repo.dir, "bench-history.json"));
  assert.ok(norm.length === 2 && norm[1].memIdx < 1.0);
  assert.deepEqual([norm[1].memWorstRatio, norm[1].memWorstKey, norm[1].memWorstDeltaPct, norm[1].memRegressions.map((r) => r.key)], [1.3, "ListTopics300", 30, ["ListTopics300", "HTTPListTopics300"]]);
});

test("CREATE [VIRTUAL] TABLE scanning covers internal/**/*.go (including internal/memory/schema.go) and ignores prompt prose", (t) => {
  const repo = makeTempRepo(t, {
    "AGENTS.md": "# ok\n",
    "internal/store/store_schema.go": "package store\nconst s = `\nCREATE TABLE IF NOT EXISTS topics (id TEXT PRIMARY KEY);\nCREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, val TEXT);\n`",
    "internal/store/search.go": "package store\nconst fts = `CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(content);`",
    "internal/companion/prompts.go": 'package companion\nconst p = "- create lazily with `CREATE TABLE IF NOT EXISTS lessons (id INT)`"',
  }, { initGit: true, branch: "main", commitMsg: "init" });
  repo.git("checkout", "-qb", "feat/memory-tables");
  repo.write("internal/memory/schema.go", "package memory\nconst schemaSQL = `\nCREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, text TEXT);\nCREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(text, tokenize='unicode61');\nCREATE TABLE IF NOT EXISTS dream_runs (id TEXT PRIMARY KEY);\nCREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);\n`");
  const scan = scanWorkspace(repo.dir);
  assert.equal(scan.summary.sqliteTables, 7);
  assert.deepEqual(scan.storeTables.filter((tbl) => tbl.table === "settings").map((tbl) => tbl.pkg).sort(), ["internal/memory", "internal/store"]);
  assert.deepEqual(scan.semanticReviewDelta.addedTables, ["dream_runs", "internal/memory/settings", "memories", "memories_fts"]);
});

test("web state complexity counts useRef alongside useState (aliases, generics, namespace) and respects ratchet", (t) => {
  const repo = makeTempRepo(t, {
    "AGENTS.md": "# ok\n",
    "web/src/RefHeavy.tsx": 'import React, { useState, useRef as myRef } from "react";\nexport function RefHeavy() {\n' + "  const [s, setS] = useState(0);\n".repeat(15) + "  const r = myRef<HTMLDivElement | null>(null);\n".repeat(8) + "  const n = React.useRef(null);\n".repeat(2) + "  return null;\n}",
  });
  const scan = scanWorkspace(repo.dir, { files: repo.files });
  assert.deepEqual([scan.webComponents.get("web/src/RefHeavy.tsx").states, scan.webComponents.get("web/src/RefHeavy.tsx").refs], [15, 10]);
  const res = evaluateRatchet(scan, {});
  assert.deepEqual([res.passed, res.violations[0].rule, res.violations[0].actual], [false, "new-web-state-overload", 25]);
  const ratchet = buildInitialRatchet(scan, DEFAULT_LIMITS);
  assert.equal(ratchet.webStates["web/src/RefHeavy.tsx"], 25);
  assert.equal(evaluateRatchet(scan, ratchet).passed, true);

  repo.write("web/src/RefHeavy.tsx", 'import React, { useState, useRef } from "react";\nexport function RefHeavy() {\n' + "  useState(0);\n".repeat(15) + "  useRef(null);\n".repeat(14) + "  return null;\n}");
  const grown = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files }), ratchet);
  assert.deepEqual([grown.passed, grown.violations[0].rule, grown.violations[0].actual], [false, "legacy-web-state-growth", 29]);

  repo.write("web/src/RefHeavy.tsx", 'import { useState, useRef } from "react";\nexport function RefHeavy() { useState(0); useRef(null); return null; }\n');
  assert.equal(computeRatcheted(scanWorkspace(repo.dir, { files: repo.files }), ratchet).next.webStates["web/src/RefHeavy.tsx"], undefined);
});

test("PR template has no substantive text after CI strips comments and headings", () => {
  const body = fs.readFileSync(new URL("../../.github/PULL_REQUEST_TEMPLATE.md", import.meta.url), "utf8");
  const lines = body.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/).map((l) => l.trim());
  assert.equal(lines.filter((l) => l && !l.startsWith("#")).join("\n").length, 0);
});

test("semantic review compares pinned commits and reports missing history without blocking", (t) => {
  const repo = makeTempRepo(t, { "docs/ADR.md": "# ADR\n", "internal/server/routes.go": "package server\n" }, { initGit: true, branch: "isolated", commitMsg: "base" });
  const missing = scanWorkspace(repo.dir, { reviewBase: "main" });
  assert.equal(missing.semanticReviewStatus, "unavailable");
  assert.ok(evaluateRatchet(missing, {}).passed && evaluateRatchet(missing, {}).warnings.some((w) => w.rule === "semantic-review-unavailable"));
  const disabled = scanWorkspace(repo.dir, { reviewBase: "none" });
  assert.ok(disabled.semanticReviewStatus === "disabled" && !evaluateRatchet(disabled, {}).warnings.some((w) => w.rule === "semantic-review-unavailable"));

  repo.write("docs/ADR.md", "# Updated\n");
  repo.write("internal/server/routes.go", 'package server\nconst route = "GET /api/v1/health"\nconst sql = `CREATE TABLE topics (id TEXT);`\n');
  repo.write("internal/server/routes_test.go", "package server\n");
  repo.commit("head");
  repo.git("checkout", "-q", "HEAD~1");
  repo.write("internal/server/dirty.go", 'package server\nconst route = "POST /api/v1/ping"\n');
  const delta = scanSemanticReviewDelta(repo.dir, { baseRef: "HEAD", headRef: "isolated" });
  assert.deepEqual([delta.netBizLoc, delta.changedFileCount, delta.adrDocs, delta.addedRoutes, delta.addedTables], [2, 3, ["docs/ADR.md"], ["GET /api/v1/health"], ["topics"]]);

  const summary = path.join(repo.dir, "summary.md");
  const cli = (base, head) => JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(new URL("./review_warn.mjs", import.meta.url)), "--base", base, "--head", head, "--github-summary", "--json",
  ], { cwd: repo.dir, env: { ...process.env, GITHUB_STEP_SUMMARY: summary }, stdio: "pipe" }));
  assert.equal(cli("HEAD", "HEAD").status, "clean");
  assert.equal(cli("HEAD", "isolated").status, "warning");
  assert.deepEqual(cli("missing", "HEAD"), { status: "unavailable", warning: null, reason: "未能比较（缺少可用 Git 比较基线）" });
  const md = fs.readFileSync(summary, "utf8");
  assert.match(md, /docs\/ADR.md/);
  assert.match(md, /未能比较/);
});

test("go-serial-tests ratchet blocks new unparallelized isolated tests and respects env/serial opt-outs", (t) => {
  const repo = makeTempRepo(t, {
    "internal/a/a_test.go": [
      'package a\nimport ("os"; "testing")',
      "func TestParallelOK(t *testing.T) { t.Parallel() }",
      'func TestSetenvOK(t *testing.T) { t.Setenv("X", "1") }',
      'func TestChdirOK(t *testing.T) { _ = os.Chdir(".") }',
      "// serial: mutates global hook\nfunc TestExplicitSerialOK(t *testing.T) { _ = t }",
      "func TestHelperProcess(t *testing.T) { _ = t }",
      "func TestLegacySerial(t *testing.T) { _ = t }", "",
    ].join("\n"),
  });
  const baseScan = scanWorkspace(repo.dir, { files: repo.files, reviewBase: "none" });
  assert.deepEqual([baseScan.summary.goSerialTests, baseScan.goSerialTests.map((x) => x.name)], [1, ["TestLegacySerial"]]);
  const ratchet = buildInitialRatchet(baseScan, DEFAULT_LIMITS);
  assert.equal(ratchet.limits.maxGoSerialTests, 1);
  assert.equal(evaluateRatchet(baseScan, ratchet).passed, true);

  fs.appendFileSync(path.join(repo.dir, "internal/a/a_test.go"), "func TestNewUnparallelized(t *testing.T) { _ = t }\n");
  const grown = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files, reviewBase: "none" }), ratchet);
  assert.equal(grown.passed, false);
  assert.ok(grown.violations.some((v) => v.rule === "go-serial-tests"));

  repo.write("internal/a/a_test.go", 'package a\nimport "testing"\nfunc TestLegacySerial(t *testing.T) { t.Parallel() }\n');
  const slimScan = scanWorkspace(repo.dir, { files: repo.files, reviewBase: "none" });
  assert.equal(slimScan.summary.goSerialTests, 0);
  const { next, tightened } = computeRatcheted(slimScan, ratchet);
  assert.ok(tightened >= 1 && next.limits.maxGoSerialTests === 0);
});

test("scripts/health self-guard ratchet blocks watchdog bloat (incl. .cjs), sets default file cap on init, and tightens downward", (t) => {
  const repo = makeTempRepo(t, {
    "scripts/health/a.mjs": "export const a = 1;\n".repeat(40),
    "scripts/health/b.js": "const b = 2;\n".repeat(30),
  });
  const baseScan = scanWorkspace(repo.dir, { files: repo.files, reviewBase: "none" });
  assert.equal(baseScan.summary.healthSelfLoc, 70);
  // Default buildInitialRatchet (--init-ratchet) must populate both total and single-file caps.
  const defaultRatchet = buildInitialRatchet(baseScan, DEFAULT_LIMITS);
  assert.equal(defaultRatchet.limits.maxHealthSelfLoc, 70);
  assert.equal(defaultRatchet.limits.healthSelfMaxFileLoc, 1250);

  const ratchet = buildInitialRatchet(baseScan, { ...DEFAULT_LIMITS, healthSelfMaxFileLoc: 50 });
  assert.equal(evaluateRatchet(baseScan, ratchet).passed, true);

  // Growing a file past both single-file and total self-ratchet limits must fail both rules.
  repo.write("scripts/health/a.mjs", "export const a = 1;\n".repeat(60));
  const bloated = evaluateRatchet(scanWorkspace(repo.dir, { files: repo.files, reviewBase: "none" }), ratchet);
  const rules = new Set(bloated.violations.map((v) => v.rule));
  assert.equal(bloated.passed, false);
  assert.ok(rules.has("health-self-bloat") && rules.has("health-self-file-size"));

  // Adding a .cjs file must also be tracked and blocked (no extension bypass).
  repo.write("scripts/health/a.mjs", "export const a = 1;\n".repeat(10));
  repo.write("scripts/health/extra.cjs", "module.exports = 1;\n".repeat(60));
  const cjsScan = scanWorkspace(repo.dir, { files: repo.files, reviewBase: "none" });
  assert.equal(cjsScan.summary.healthSelfLoc, 100);
  const cjsRes = evaluateRatchet(cjsScan, ratchet);
  assert.equal(cjsRes.passed, false);
  assert.ok(cjsRes.violations.some((v) => v.rule === "health-self-file-size" && v.file === "scripts/health/extra.cjs"));

  // Slimming down strictly tightens maxHealthSelfLoc downward and never raises it on later growth.
  repo.write("scripts/health/extra.cjs", "");
  repo.write("scripts/health/a.mjs", "export const a = 1;\n".repeat(20));
  const slimScan = scanWorkspace(repo.dir, { files: repo.files, reviewBase: "none" });
  const { next, tightened } = computeRatcheted(slimScan, ratchet);
  assert.ok(tightened >= 1 && next.limits.maxHealthSelfLoc === 50);

  repo.write("scripts/health/a.mjs", "export const a = 1;\n".repeat(35));
  const { next: afterGrow, tightened: t2 } = computeRatcheted(scanWorkspace(repo.dir, { files: repo.files, reviewBase: "none" }), next);
  assert.equal(t2, 0);
  assert.equal(afterGrow.limits.maxHealthSelfLoc, 50);
});
