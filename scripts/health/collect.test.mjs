import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { scanWorkspace } from "./check.mjs";
import { isBulkSyncCommitSubject } from "./churn.mjs";
import { JOB_SPECS, buildCIWorkflowRunsPath, buildCiCountsSummary, collectCIDurations, extractCIJobDurations, extractCiCountsFromJobs, fetchGithubText, filterMainlineCIRuns, normalizeCacheEntry, parseTestBudgetCounts, selectPublicProbeTargets } from "./collect.mjs";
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
    "cmd/clowder-desktop/bridge.m": Array.from({ length: 30 }, (_, i) => `int f${i}() { return ${i}; }`).join("\n") + "\n",
    "web/src/PanelA.tsx": dupBody,
    "web/src/PanelB.tsx": dupBody.replace("PanelA", "PanelB"),
  }, { prefix: "clowder-health-collect-", initGit: true, branch: "main", commitMsg: "feat(init): initial files" });

  repo.write("internal/store/store.go", "package store\n// TODO: fixture debt marker\nfunc Open() {}\nfunc Close() {}\n");
  repo.write("cmd/clowder/main.go", "package main\nfunc main() {}\n");
  repo.write("docs/ADR.md", "# ADR\n");
  repo.write("cmd/clowder-desktop/bridge.m", Array.from({ length: 35 }, (_, i) => (i < 15 ? `int f${i}() { return ${i}; }` : `int g${i}() { return ${i * 2}; }`)).join("\n") + "\n");
  repo.commit("feat: add second commit\n\n* feat: core\n* fix: first\n* fix: second");
  const sinceSha = repo.git("rev-parse", "HEAD").trim();

  repo.write("cmd/clowder/main.go", "package main\nfunc main() { print(1) }\n");
  repo.write("internal/store/more.go", "package store\nfunc More() {}\n");
  repo.commit("perf: third commit");

  repo.write("cmd/clowder/main.go", "package main\nfunc main() { print(2) }\n");
  repo.commit("feat: fourth commit");
  repo.write("internal/store/bundle.go", `package store\nvar big = "${"z".repeat(70 * 1024)}"\n`);
  repo.commit("chore(sync): bundle local fixes");

  repo.installScripts(HEALTH_COLLECT_SCRIPTS);
  const histPath = repo.write("bench-history.json", JSON.stringify({
    version: 1,
    records: [
      { hash: "1111aaa", fullHash: "1111aaa000", tag: "v1.0.0", ts: 1700000000, msg: "base", go: { BuildSummary3000Calls: { ns: 5e7, bytes: 2e7, allocs: 2e5 }, ACPParserLongReply: { ns: 2e7, bytes: 1e7, allocs: 1e5 } }, web: { streamScriptMs: 1000, bootDomNodes: 4000, streamHeapPeakMB: 200 } },
      { hash: "2222bbb", fullHash: "2222bbb000", tag: "opt", ts: 1700003600, msg: "2x faster", go: { BuildSummary3000Calls: { ns: 2.5e7, bytes: 1e7, allocs: 1e5 }, ACPParserLongReply: { ns: 1e7, bytes: 5e6, allocs: 5e4 } }, web: { streamScriptMs: 500, bootDomNodes: 2000, streamHeapPeakMB: 100 } },
    ],
  }));
  const run = (extraArgs, outSub) => {
    const out = path.join(repo.dir, "dist", outSub);
    const res = repo.runNode("scripts/health/collect.mjs", ["--skip-ci", ...extraArgs, "--out", out]);
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    return JSON.parse(fs.readFileSync(path.join(out, "metrics.json"), "utf8"));
  };
  const rootSha = repo.git("rev-list", "--max-parents=0", "HEAD").trim();
  const full = run(["--bench-history", histPath], "full");
  const since = run(["--since-commit", sinceSha, "--bench-history", path.join(repo.dir, "missing.json")], "since");
  const rootSince = run(["--since-commit", rootSha, "--bench-history", histPath], "since-root");

  assert.equal(full.commits.length, 5);
  assert.equal(full.commits[4].cogTokK, full.commits[3].cogTokK);
  assert.ok(full.commits[4].wsKB > 60 && isBulkSyncCommitSubject("chore(release): v1") && !isBulkSyncCommitSubject("chore(engine): trim"));
  assert.deepEqual([full.benchCount, full.benchHistory[0].perfIdx, full.benchHistory[1].perfIdx, full.benchHistory[1].memIdx, since.benchCount], [2, 1, 0.5, 0.5, 0]);
  assert.deepEqual([full.commits[0].adrChanged, full.commits[0].modDelta["cmd/clowder-desktop"], full.commits[1].adrChanges20, full.commits[1].innerFixes], [true, 30, 2, 2]);
  assert.ok(full.commits[1].churnRate > 0 && full.subsystemLocs["cmd/clowder-desktop"] === 35);
  const html = fs.readFileSync(path.join(repo.dir, "dist/full/index.html"), "utf8");
  assert.ok(html.includes('id="structCabin"') && html.includes('id="perfCabin"'));
  assert.equal(since.commits.length, 4);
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

test("CI collector aligns with real ci.yml, aggregates Go shards, skips filtered runs without 1s, and follows 302 logs", async () => {
  const ciYml = fs.readFileSync(path.resolve(import.meta.dirname, "../../.github/workflows/ci.yml"), "utf8");
  const shards = ciYml.match(/go-linux-shard:[\s\S]*?shard:\s*\[([^\]]+)\]/)?.[1].split(",").map((s) => s.trim()).filter(Boolean) || [];
  const goStep = ciYml.match(/name:\s*(Run Go tests \(Linux[^\n]+)/)?.[1]?.trim();
  const webStep = ciYml.match(/name:\s*([^\n]*unit test web[^\n]*)/i)?.[1]?.trim();
  const webBuildStep = ciYml.match(/name:\s*([^\n]*bundle budget[^\n]*)/i)?.[1]?.trim();
  assert.ok(shards.length >= 2 && goStep && webStep && webBuildStep && JOB_SPECS[0].linuxRe.test(goStep.replace(/\$\{\{[^}]+\}\}/g, shards[0])) && JOB_SPECS[1].linuxRe.test(webStep) && JOB_SPECS[1].linuxRe.test(webBuildStep));

  const mkJobs = (sha, id, { goSkipped = false, webSkipped = false } = {}) => [
    ...shards.map((sh, i) => ({
      id: id * 10 + i + 1, run_id: id, run_attempt: 1, head_sha: sha, name: `go-linux-shard (${sh})`, conclusion: "success",
      steps: [{ name: goStep.replace(/\$\{\{[^}]+\}\}/g, sh), conclusion: goSkipped ? "skipped" : "success", started_at: "2026-12-26T00:00:00Z", completed_at: goSkipped ? "2026-12-26T00:00:00Z" : `2026-12-26T00:00:${String(20 + i * 5).padStart(2, "0")}Z` }],
    })),
    { id: id * 10 + 9, run_id: id, run_attempt: 1, head_sha: sha, name: "go-test (ubuntu-latest)", conclusion: "success", steps: [{ name: "Verify Linux Go shards passed", conclusion: "success", started_at: "2026-12-26T00:00:40Z", completed_at: "2026-12-26T00:00:41Z" }] },
    { id: id * 10 + 8, run_id: id, run_attempt: 1, head_sha: sha, name: "web-test (ubuntu-latest)", conclusion: "success", steps: [
      { name: webStep, conclusion: webSkipped ? "skipped" : "success", started_at: "2026-12-26T00:00:00Z", completed_at: webSkipped ? "2026-12-26T00:00:00Z" : "2026-12-26T00:00:18Z" },
      { name: webBuildStep, conclusion: webSkipped ? "skipped" : "success", started_at: "2026-12-26T00:00:18Z", completed_at: webSkipped ? "2026-12-26T00:00:18Z" : "2026-12-26T00:00:55Z" },
    ] },
  ];

  const goJobs = mkJobs("head_go", 200, { webSkipped: true }), webJobs = mkJobs("prev_web", 199, { goSkipped: true });
  const expectedGoSum = shards.reduce((sum, _, i) => sum + 20 + i * 5, 0);
  assert.deepEqual(extractCIJobDurations(goJobs), { goSec: expectedGoSum, webSec: null, webRunSkipped: true, failedJobs: [] });
  assert.deepEqual(extractCIJobDurations(webJobs), { goSec: null, webSec: 55, goRunSkipped: true, failedJobs: [] });

  const logCalls = [];
  const fetchLog = async (_id, job) => (logCalls.push(job.name), { ok: true, text: job.name.startsWith("go-linux-shard") ? "[test-budget-counts:go] passed=100 skipped=1 failed=0" : "[test-budget-counts:web] passed=545 skipped=0 failed=0" });
  const collected = await collectCIDurations(
    [{ id: 200, run_attempt: 1, head_sha: "head_go", conclusion: "success", updated_at: "2026-12-26T19:22:58Z" }, { id: 199, run_attempt: 1, head_sha: "prev_web", conclusion: "success", updated_at: "2026-12-26T18:57:23Z" }],
    async (id) => ({ jobs: id === 200 ? goJobs : webJobs }),
    { head_go: { runId: 200, runAttempt: 1, conclusion: "success", goSec: 35, webSec: 1, totalSec: 36, at: "2026-12-26T19:22:58Z" } },
    (_r, jobs, modes) => extractCiCountsFromJobs(jobs, fetchLog, modes),
    "head_go",
  );
  const summary = buildCiCountsSummary(collected.cache, "head_go", true, collected.countsError, collected.countsErrorReason);
  assert.deepEqual([collected.countsError, collected.cache.head_go.webSec, collected.cache.head_go.webRunSkipped, summary.status, summary.stale, summary.goPassed, summary.goSkipped, summary.webPassed, summary.goMeasuredSha, summary.webMeasuredSha, logCalls.filter((n) => n === "web-test (ubuntu-latest)").length], [false, null, true, "ok", false, shards.length * 100, shards.length, 545, "head_go", "prev_web", 1]);

  const broken = await extractCiCountsFromJobs(goJobs, async () => ({ ok: false, text: "", error: "HTTP 500" }), ["go"]);
  assert.ok(broken.countsError && /HTTP 500/.test(broken.countsErrorReason));

  const seenAuth = [];
  const logRes = await fetchGithubText("repos/a/b/actions/jobs/1/logs", async (url, opts) => {
    seenAuth.push(Boolean(opts?.headers?.Authorization));
    return String(url).startsWith("https://api.github.com/")
      ? { status: 302, ok: false, headers: new Headers({ location: "https://blob.example/log.txt?sig=1" }) }
      : { status: 200, ok: true, text: async () => "\x1b[32m[test-budget-counts:go] passed=12 skipped=0 failed=0\x1b[0m" };
  });
  assert.deepEqual([logRes.ok, seenAuth[1], parseTestBudgetCounts(logRes.text, "go")], [true, false, { passed: 12, skipped: 0, failed: 0 }]);

  // Failed/cancelled/rerun/fallback matrix durations and same-run attempt refresh.
  const winJob = { name: "web-test (windows-latest)", conclusion: "failure", steps: [{ name: "Run web tests (Windows native)", started_at: "2026-12-23T00:00:10Z", completed_at: "2026-12-23T00:01:40Z" }] };
  const matrix = [
    { name: "go-test (ubuntu-latest)", conclusion: "success", steps: [{ name: "Run Go tests (Linux with race detector)", started_at: "2026-12-23T00:00:00Z", completed_at: "2026-12-23T00:02:05Z" }] },
    { name: "web-test (ubuntu-latest)", conclusion: "success", steps: [{ name: "Lint, typecheck, test, and verify entry bundle budget (Linux)", started_at: "2026-12-23T00:00:10Z", completed_at: "2026-12-23T00:00:55Z" }] },
    winJob,
  ];
  assert.deepEqual(extractCIJobDurations(matrix), { goSec: 125, webSec: 45, failedJobs: ["web-test (windows-latest)"] });
  assert.deepEqual(extractCIJobDurations([{ ...winJob, conclusion: "success" }]), { goSec: null, webSec: 90, failedJobs: [] });
  const mRuns = [
    { id: 300, head_sha: "sha_fail", conclusion: "failure", updated_at: "2026-12-23T03:00:00Z" },
    { id: 299, head_sha: "sha_cancel", conclusion: "cancelled", updated_at: "2026-12-23T02:50:00Z" },
    { id: 298, head_sha: "sha_rerun", conclusion: "success", updated_at: "2026-12-23T02:40:00Z" },
    { id: 290, head_sha: "sha_rerun", conclusion: "failure", updated_at: "2026-12-23T02:30:00Z" },
    { id: 250, head_sha: "sha_legacy", conclusion: "success", updated_at: "2026-12-22T19:00:00Z" },
  ];
  const mJobs = { 300: { jobs: [{ name: "go-test (ubuntu-latest)", conclusion: "failure", steps: [] }] }, 298: { jobs: matrix.slice(0, 2) }, 250: { jobs: matrix.slice(0, 2) } };
  const ids = [];
  const mr = await collectCIDurations(mRuns, async (id) => (ids.push(id), mJobs[id] || null), { sha_legacy: { runId: 250, goSec: 125, webSec: null, totalSec: null, at: "2026-12-22T19:00:00Z" } });
  assert.deepEqual([mr.fetched, ids, mr.cache.sha_cancel, mr.cache.sha_fail.failedJobs, mr.cache.sha_rerun.runId, mr.cache.sha_legacy.totalSec], [3, [300, 298, 250], undefined, ["go-test (ubuntu-latest)"], 298, 170]);
  const sameRun = { head_sha: "sha_same", id: 51265, run_attempt: 2, conclusion: "success", updated_at: "2026-12-23T06:50:47Z" };
  const prev = { runId: 51265, conclusion: "failure", at: "2026-12-23T06:38:48Z", failedJobs: ["go-test (ubuntu-latest)"], goSec: 209, webSec: 77, totalSec: 286 };
  for (const old of [prev, { ...prev, conclusion: "success", at: sameRun.updated_at }, { ...prev, runAttempt: 2, at: sameRun.updated_at }, { ...prev, runAttempt: 2, conclusion: "success" }]) {
    const { cache: c2 } = await collectCIDurations([sameRun], async () => ({ jobs: matrix.slice(0, 2) }), { sha_same: old });
    assert.deepEqual(normalizeCacheEntry(c2.sha_same), { runId: 51265, runAttempt: 2, conclusion: "success", at: sameRun.updated_at, goSec: 125, webSec: 45, totalSec: 170 });
  }
});

test("module topology distinguishes outer cycles, Web runtime vs import-type cycles, and Go intra-package function calls", (t) => {
  const repo = makeTempRepo(t, {
    "AGENTS.md": "# ok\n",
    "internal/core/a.go": "package core\ntype S struct{ Helper int }\nfunc Alpha() int { return Helper() }\n",
    "internal/core/b.go": "package core\nfunc Helper() int { return Alpha() }\nfunc FieldOnly(s S) int { return s.Helper }\n",
    "internal/core/c.go": "package core\nfunc Leaf(s S) int { return s.Helper }\n",
    "web/src/lib/a.ts": 'import { bVal } from "./b";\nexport interface AType { v: number }\nexport const aVal = () => bVal() + 1;\n',
    "web/src/lib/b.ts": 'import type { AType } from "./a";\nimport { type AType as A2 } from "./a";\nexport const bVal = () => 2;\nexport const useT = (x: AType, y: A2) => x.v + y.v;\n',
    "web/src/components/chat/x.ts": 'import { y } from "../sidebar/y";\nexport const x = () => y();\n',
    "web/src/components/sidebar/y.ts": 'import { x } from "../chat/x";\nexport const y = () => x();\n',
  }, { initGit: true, branch: "main", commitMsg: "init" });
  const scan = scanWorkspace(repo.dir, { files: repo.files, reviewBase: "none", includeSymbols: true });
  const topo = scan.topology;
  assert.equal(topo.outer.cycleNodes, 2);
  assert.equal(topo.outer.cycleRate, 50); // 2 of 4 modules (core, lib, chat, sidebar)
  assert.ok(topo.outer.e.some(([, , kind]) => kind === 2));

  const lib = topo.inner["web/src/lib"];
  assert.deepEqual([lib.rc.length, lib.ac.length, lib.ac[0].length], [0, 1, 2]);
  assert.equal(lib.e.filter(([, , rt]) => rt === 1).length, 1);

  const core = topo.inner["internal/core"];
  assert.deepEqual([core.cn, core.mc], [2, 2]);
  // c.go only accesses struct field `s.Helper`, so it must NOT create a false function-call edge to b.go.
  const cIdx = core.n.findIndex(([name]) => name === "c.go");
  assert.equal(core.e.some(([src]) => src === cIdx), false);
  assert.ok(core.e.some(([, , syms]) => syms.includes("Helper")) && core.e.some(([, , syms]) => syms.includes("Alpha")));

  repo.installScripts(HEALTH_COLLECT_SCRIPTS);
  const out = path.join(repo.dir, "dist/h");
  assert.equal(repo.runNode("scripts/health/collect.mjs", ["--skip-ci", "--out", out]).status, 0);
  const metrics = JSON.parse(fs.readFileSync(path.join(out, "metrics.json"), "utf8"));
  assert.deepEqual([metrics.commits.at(-1).cycleRate, metrics.commits.at(-1).moduleCount, metrics.topology.outer.cycleNodes], [50, 4, 2]);
});
