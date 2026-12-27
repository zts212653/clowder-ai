import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { scanWorkspace } from "./check.mjs";
import { buildCIWorkflowRunsPath, buildCiCountsSummary, collectCIDurations, filterMainlineCIRuns, parseTestBudgetCounts, selectPublicProbeTargets } from "./collect.mjs";
import { compareProbeCandidates } from "./rsi_probe.mjs";
import { HEALTH_COLLECT_SCRIPTS, makeTempRepo } from "./test_helpers.mjs";

test("buildCIWorkflowRunsPath pins branch=main and event=push with capped per_page", () => {
  const p = buildCIWorkflowRunsPath("zts212653/clowder-ai", 100);
  assert.match(p, /^repos\/zts212653\/clowder-ai\/actions\/workflows\/ci\.yml\/runs\?/);
  assert.match(p, /branch=main/);
  assert.match(p, /event=push/);
  assert.match(p, /status=completed/);
  assert.match(p, /per_page=100$/);
  assert.match(buildCIWorkflowRunsPath("a/b", 500), /per_page=100$/);
  assert.match(buildCIWorkflowRunsPath("a/b", 25), /per_page=25$/);
});

test("filterMainlineCIRuns drops pre-migration v1 commits and fork PR runs", () => {
  const valid = new Set(["v2_a", "v2_b"]);
  const runs = [
    { id: 1, head_sha: "v2_a", event: "push" },
    { id: 2, head_sha: "v1_old", event: "push" },
    { id: 3, head_sha: "fork_pr", event: "pull_request" },
    { id: 4, head_sha: "v2_b", event: "push" },
    { id: 5, event: "push" },
    null,
  ];
  assert.deepEqual(filterMainlineCIRuns(runs, valid).map((r) => r.id), [1, 4]);
  assert.deepEqual(filterMainlineCIRuns(runs, ["v2_b"]).map((r) => r.id), [4]);
  assert.deepEqual(filterMainlineCIRuns(null, valid), []);
});

test("collect.mjs --since-commit seeds state from <sha>^ and matches full-history HEAD metrics", (t) => {
  const longBody = Array.from({ length: 205 }, (_, i) => `  _ = ${i}`);
  const dupBody = [
    'import React from "react";',
    "export function PanelA() {",
    "  const value = 1;",
    ...Array.from({ length: 15 }, (_, i) => `  const item${i} = value + ${i};`),
    "  return <section>{value}</section>;",
    "}", "",
  ].join("\n");
  const repo = makeTempRepo(t, {
    "AGENTS.md": "# rules\n",
    "internal/store/schema.go": "package store\nconst schemaSQL = `\nCREATE TABLE IF NOT EXISTS topics (id TEXT PRIMARY KEY);\nCREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, topic_id TEXT);\n`\n",
    "internal/store/store.go": "package store\n// TODO: fixture debt marker\nfunc Open() {}\n",
    "internal/server/routes.go": 'package server\nfunc register() {\n  _ = "GET /api/v1/health"\n  _ = "POST /api/v1/topics"\n}\n',
    "internal/server/routes_test.go": 'package server\nimport "testing"\nfunc TestRoutesFixture(t *testing.T) {\n  t.Skip("fixture skip")\n}\n',
    "internal/legacy/big.go": ["package legacy", "func Big() {", ...longBody, "}", ""].join("\n"),
    "internal/legacy/old.go": "package legacy\nfunc Old() {}\n",
    "web/src/PanelA.tsx": dupBody,
    "web/src/PanelB.tsx": dupBody.replace("PanelA", "PanelB"),
  }, { prefix: "clowder-health-collect-", initGit: true, branch: "main", commitMsg: "feat(init): initial files" });

  repo.write("internal/store/store.go", "package store\n// TODO: fixture debt marker\nfunc Open() {}\nfunc Close() {}\n");
  repo.write("cmd/clowder/main.go", "package main\nfunc main() {}\n");
  repo.commit("feat: add second commit");
  const sinceSha = repo.git("rev-parse", "HEAD").trim();

  repo.write("cmd/clowder/main.go", "package main\nfunc main() { print(1) }\n");
  repo.write("internal/store/more.go", "package store\nfunc More() {}\n");
  repo.commit("perf: third commit");

  repo.write("cmd/clowder/main.go", "package main\nfunc main() { print(2) }\n");
  repo.commit("feat: fourth commit");

  repo.installScripts(HEALTH_COLLECT_SCRIPTS);
  const run = (extraArgs, outSub) => {
    const out = path.join(repo.dir, "dist", outSub);
    const res = repo.runNode("scripts/health/collect.mjs", ["--skip-ci", ...extraArgs, "--out", out]);
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    return JSON.parse(fs.readFileSync(path.join(out, "metrics.json"), "utf8"));
  };
  const rootSha = repo.git("rev-list", "--max-parents=0", "HEAD").trim();
  const full = run([], "full");
  const since = run(["--since-commit", sinceSha], "since");
  const rootSince = run(["--since-commit", rootSha], "since-root");

  assert.equal(full.commits.length, 4);
  assert.equal(since.commits.length, 3);
  assert.equal(since.commits[0].hash, sinceSha);
  assert.equal(since.commits.at(-1).hash, repo.git("rev-parse", "HEAD").trim());
  assert.equal(since.commits[0].i, 1);

  const headFields = [
    "total", "goBiz", "webBiz", "goTest", "webTest", "complexity", "wFileLoc",
    "branches", "goBranches", "webBranches", "depEdges", "goDepEdges", "webDepEdges",
    "longFuncs", "goLongFuncs", "webLongFuncs", "coupling", "goCoupling", "webCoupling",
    "totalCoupling", "webTotalCoupling", "maxChainDepth", "webCycleNodes",
    "tables", "routes", "surface", "debt", "codeDebt", "testSkips", "tests",
    "bigFiles", "maxLoc", "maxFile", "dupRate", "dupLines", "bootKB", "deps", "goDeps", "webDeps", "testRatio",
  ];
  const fullHead = full.commits.at(-1), sinceHead = since.commits.at(-1);
  for (const field of headFields) assert.deepEqual(sinceHead[field], fullHead[field], `HEAD field ${field} must match full replay`);
  assert.ok(fullHead.tables >= 2 && fullHead.routes >= 2 && fullHead.longFuncs >= 1 && fullHead.debt >= 1);
  const ws = scanWorkspace(repo.dir, { files: repo.files, reviewBase: "none" }).summary;
  assert.deepEqual([ws.complexity, ws.surface, ws.branches, ws.depEdges], [fullHead.complexity, fullHead.surface, fullHead.branches, fullHead.depEdges]);
  assert.deepEqual(since.subsystemLocs, full.subsystemLocs);
  assert.deepEqual(since.topDuplicates, full.topDuplicates);

  assert.equal(rootSince.commits.length, full.commits.length);
  assert.equal(rootSince.commits[0].hash, rootSha);
  assert.deepEqual(rootSince.commits.at(-1), full.commits.at(-1));
});

test("collect.mjs --since-commit rejects refs outside first-parent HEAD history", (t) => {
  const repo = makeTempRepo(t, { "AGENTS.md": "# rules\n" }, { prefix: "clowder-health-collect-", initGit: true, branch: "main", commitMsg: "init" });
  repo.installScripts(HEALTH_COLLECT_SCRIPTS);
  const bad = repo.runNode("scripts/health/collect.mjs", ["--skip-ci", "--since-commit", "deadbeefdeadbeef", "--out", path.join(repo.dir, "dist/bad")]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--since-commit .* not a valid commit/);

  repo.git("checkout", "-qb", "side"); repo.write("side.txt", "side\n"); repo.git("add", "side.txt"); repo.git("commit", "-qm", "side commit");
  const sideSha = repo.git("rev-parse", "HEAD").trim(); repo.git("checkout", "-q", "main");
  const offChain = repo.runNode("scripts/health/collect.mjs", ["--skip-ci", "--since-commit", sideSha, "--out", path.join(repo.dir, "dist/off-chain")]);
  assert.notEqual(offChain.status, 0);
  assert.match(offChain.stderr, /not on the first-parent history of HEAD/);
});

test("PR-3b: shared probe targets stay public/sorted and parse CI counts without guessing", async () => {
  assert.deepEqual(selectPublicProbeTargets([], compareProbeCandidates), []);
  const targets = selectPublicProbeTargets([
    { kind: "rework-hotspot", layer: 3, path: "a.go:42", reason: "r", evidence: ["e"], fingerprint: "secret", nextStep: "x", facts: {} },
    { kind: "ratchet-violation", layer: 0, path: "b.go", reason: "v", evidence: ["e2"], facts: {} },
  ], compareProbeCandidates);
  assert.deepEqual(targets.map((t) => [t.kind, t.path, t.line]), [["ratchet-violation", "b.go", 1], ["rework-hotspot", "a.go", 42]]);
  assert.ok(!("fingerprint" in targets[0]) && !("nextStep" in targets[0]));
  assert.deepEqual([parseTestBudgetCounts("[test-budget-counts:go] passed=10 skipped=2 failed=0", "go"), parseTestBudgetCounts("[web-tests] 602 passed (12.0s)", "web"), parseTestBudgetCounts("68 tests passed", "go")],
    [{ passed: 10, skipped: 2, failed: 0 }, { passed: 602, skipped: null, failed: null }, { passed: null, skipped: null, failed: null }]);
  assert.deepEqual([buildCiCountsSummary({ old: { conclusion: "success", goPassed: 1, at: "2026-01-01T00:00:00Z", runId: 1 } }, "head", true).stale, buildCiCountsSummary({}, "head", false).status], [true, "error"]);
  const oldRuns = Array.from({ length: 100 }, (_, i) => ({ id: 100 - i, run_attempt: i ? 1 : 2, head_sha: `s${i}`, conclusion: "success", updated_at: "2026-01-01T00:00:00Z" }));
  const oldCache = Object.fromEntries(oldRuns.map((r) => [r.head_sha, { runId: r.id, runAttempt: 1, conclusion: "success", goSec: 5, webSec: 5, at: r.updated_at }]));
  const job = (att) => ({ total_count: 1, jobs: [{ id: 9, run_id: 100, run_attempt: att, head_sha: "s0", name: "go-test (ubuntu-latest)", steps: [{ name: "Run Go tests (Linux)", started_at: "2026-01-01T00:00:00Z", completed_at: "2026-01-01T00:00:10Z" }] }] });
  let calls = 0, cntCalls = 0;
  for (const res of [job(1), { total_count: 0, jobs: [] }]) {
    calls = 0;
    const r = await collectCIDurations(oldRuns, async () => { calls++; return res; }, oldCache, async () => null, "s0");
    assert.deepEqual([calls, r.countsError, "goPassed" in r.cache.s0], [1, true, false]);
  }
  const r2 = await collectCIDurations([oldRuns[0]], async () => job(2), { s0: oldCache.s0 }, async () => (++cntCalls === 1 ? { webPassed: 608, webSkipped: 0, webFailed: 0, countsError: true } : { goPassed: 1785, goSkipped: 6, goFailed: 0 }), "s0");
  assert.deepEqual([r2.countsError, "countsError" in r2.cache.s0, "goPassed" in r2.cache.s0], [true, false, false]);
  const r3 = await collectCIDurations([oldRuns[0]], async () => job(2), r2.cache, async () => ({ goPassed: 1785, goSkipped: 6, goFailed: 0 }), "s0");
  assert.deepEqual([r3.countsError, r3.cache.s0.goPassed, r3.cache.s0.webPassed], [false, 1785, 608]);
});
