import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseBenchText } from "./run.mjs";
import {
  DEFAULT_THRESHOLDS,
  listChangedFiles,
  resolvePerfBase,
  evaluatePerfDiff,
  formatMarkdownSummary,
  selectBenchPackages,
  selectBenchOverrides,
  replaceBenchSample,
} from "./perf_diff.mjs";

test("server overrides replace an independent sample without mixing CPU groups", () => {
  const name = "BenchmarkHTTPListMessagesPageHeavyTools";
  const publish512 = "BenchmarkPublishWorkFromLocal/512MiB";
  const listTopics = "BenchmarkHTTPListTopics300";
  assert.deepEqual(selectBenchOverrides(["./internal/store"]), []);
  assert.deepEqual(selectBenchOverrides(["./internal/server"]).map(s => s.name), [name, publish512, listTopics]);
  const original = parseBenchText([
    name + "-16 3 500 ns/op 13000000 B/op 1590 allocs/op",
    "BenchmarkOther-16 3 200 ns/op 100 B/op 2 allocs/op",
  ].join("\n"));
  const stable = parseBenchText(name + " 20 490 ns/op 8460000 B/op 1574 allocs/op");
  const merged = replaceBenchSample(original, name, stable);
  assert.deepEqual(merged.get(name), stable.get(name));
  assert.deepEqual(merged.get("BenchmarkOther"), original.get("BenchmarkOther"));
  assert.deepEqual(replaceBenchSample(original, name, new Map()), original);
  assert.equal(replaceBenchSample(new Map(), name, new Map()).size, 0);
});

test("selectBenchPackages maps changed core paths to affected benchmark packages", () => {
  assert.deepEqual(selectBenchPackages(["README.md", "web/src/App.tsx", "internal/friends/client.go"]), []);
  assert.deepEqual(selectBenchPackages(["internal/store/store_topics.go"]), ["./internal/store", "./internal/server"]);
  assert.deepEqual(selectBenchPackages(["internal/engine/broker.go"]), ["./internal/engine", "./internal/server"]);
  assert.deepEqual(selectBenchPackages(["internal/server/handlers.go"]), ["./internal/server"]);
  assert.deepEqual(selectBenchPackages(["internal/runtime/acp.go"]), ["./internal/engine", "./internal/runtime"]);
  assert.deepEqual(selectBenchPackages(["internal/usage/summary.go"]), ["./internal/usage"]);
  assert.deepEqual(
    selectBenchPackages([".github/workflows/perf-diff.yml"]),
    ["./internal/store", "./internal/engine", "./internal/server", "./internal/runtime"],
  );
  // Non-Go files inside core directories do not trigger Go benchmarks
  assert.deepEqual(selectBenchPackages(["internal/store/README.md"]), []);
});

test("evaluatePerfDiff enforces dual gate (>10% AND absolute floor) on B/op and allocs/op, ignoring ns/op jitter", () => {
  const base = parseBenchText([
    "BenchmarkListTopics300-4          60   3000000 ns/op   1000000 B/op   10000 allocs/op",
    "BenchmarkMicroFast-4            5000     40000 ns/op       512 B/op      10 allocs/op",
    "BenchmarkBigStable-4              40   4000000 ns/op  15000000 B/op    1000 allocs/op",
    "BenchmarkCpuJitterOnly-4         100   1000000 ns/op    200000 B/op     500 allocs/op",
    "BenchmarkExactBoundary-4         100   1000000 ns/op     10000 B/op     100 allocs/op",
    "BenchmarkRemoved-4               100   1000000 ns/op     10000 B/op     100 allocs/op",
  ].join("\n"));

  const head = parseBenchText([
    // 1) +30% AND +300KB -> MUST BLOCK
    "BenchmarkListTopics300-4          50   3100000 ns/op   1300000 B/op   10000 allocs/op",
    // 2) Microbenchmark: +20% B/op (+102 B < 1024) AND +20% allocs (+2 < 5) -> MUST PASS (below_floor)
    "BenchmarkMicroFast-4            5000     41000 ns/op       614 B/op      12 allocs/op",
    // 3) Large baseline: +1.3% (+200KB >= 1024, but <= 10%) -> MUST PASS
    "BenchmarkBigStable-4              40   4100000 ns/op  15200000 B/op    1004 allocs/op",
    // 4) Pure ns/op +200% jitter with zero B/op & allocs/op change -> MUST PASS
    "BenchmarkCpuJitterOnly-4          30   3000000 ns/op    200000 B/op     500 allocs/op",
    // 5) Exact +10.0% B/op (+1000 < 1024) and exact +10.0% allocs (+10, not > 10%) -> MUST PASS
    "BenchmarkExactBoundary-4         100   1000000 ns/op     11000 B/op     110 allocs/op",
    // 6) Newly added benchmark -> MUST NOT BLOCK
    "BenchmarkBrandNew-4              100   1000000 ns/op     50000 B/op     100 allocs/op",
  ].join("\n"));

  const res = evaluatePerfDiff(base, head, DEFAULT_THRESHOLDS);
  assert.equal(res.passed, false);
  assert.deepEqual(res.blocked.map((r) => r.name), ["ListTopics300"]);

  const byName = new Map(res.rows.map((r) => [r.name, r]));
  assert.equal(byName.get("ListTopics300").status, "block");
  assert.equal(byName.get("MicroFast").status, "below_floor");
  assert.equal(byName.get("BigStable").status, "pass");
  assert.equal(byName.get("CpuJitterOnly").status, "pass");
  assert.equal(byName.get("ExactBoundary").status, "pass");
  assert.equal(byName.get("BrandNew").status, "new");
  assert.equal(byName.get("Removed").status, "removed");
});

test("evaluatePerfDiff blocks on allocs/op alone when both >10% and >=5 allocs/op", () => {
  const base = parseBenchText("BenchmarkAllocsReg-4 100 1000 ns/op 2000 B/op 40 allocs/op\n");
  const head = parseBenchText("BenchmarkAllocsReg-4 100 1000 ns/op 2100 B/op 46 allocs/op\n");
  const res = evaluatePerfDiff(base, head, DEFAULT_THRESHOLDS);
  assert.equal(res.passed, false);
  assert.equal(res.blocked.length, 1);
  assert.match(res.blocked[0].reasons[0], /allocs\/op \+15\.0% \(\+6\)/);
});

test("CLI --compare writes Markdown summary and returns exit 0 on pass and exit 1 on block", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-diff-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseFile = path.join(dir, "base.txt");
  const goodHead = path.join(dir, "good.txt");
  const badHead = path.join(dir, "bad.txt");
  const summaryPath = path.join(dir, "summary.md");

  fs.writeFileSync(baseFile, "BenchmarkListTopics300-4 60 3000000 ns/op 1000000 B/op 10000 allocs/op\n");
  fs.writeFileSync(goodHead, "BenchmarkListTopics300-4 60 3500000 ns/op 1050000 B/op 10200 allocs/op\n");
  fs.writeFileSync(badHead, "BenchmarkListTopics300-4 60 3000000 ns/op 1250000 B/op 12000 allocs/op\n");

  const passRun = spawnSync(
    process.execPath,
    ["scripts/bench/perf_diff.mjs", "--compare", baseFile, goodHead, "--github-summary"],
    { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: summaryPath } },
  );
  assert.equal(passRun.status, 0, passRun.stderr);
  assert.match(passRun.stdout, /Gate status: \*\*PASS\*\*/);
  assert.match(fs.readFileSync(summaryPath, "utf8"), /Core Package Deterministic Performance Diff/);

  const failRun = spawnSync(
    process.execPath,
    ["scripts/bench/perf_diff.mjs", "--compare", baseFile, badHead],
    { encoding: "utf8" },
  );
  assert.equal(failRun.status, 1);
  assert.match(failRun.stdout, /Gate status: \*\*FAIL\*\*/);
  assert.match(failRun.stdout, /❌ BLOCK/);
  assert.match(formatMarkdownSummary(evaluatePerfDiff(parseBenchText(fs.readFileSync(baseFile, "utf8")), parseBenchText(fs.readFileSync(badHead, "utf8")))), /Blocking Regressions/);
});

test("perf scope excludes main changes only for a matching PR merge parent", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "perf-base-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Perf Test");
  git("config", "user.email", "perf@example.invalid");
  git("config", "commit.gpgsign", "false");
  const commit = (file) => {
    fs.writeFileSync(path.join(cwd, file), file);
    git("add", file);
    git("commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  const base = commit("initial");
  git("checkout", "-qb", "pr");
  const pr = commit("pr-only");
  git("checkout", "-q", "main");
  const main = commit("main-only");
  assert.equal(resolvePerfBase(cwd, pr).sha, base);

  git("merge", "-q", "--no-ff", "pr", "-m", "synthetic merge");
  assert.deepEqual(listChangedFiles(cwd, base), ["main-only", "pr-only"]);
  const effective = resolvePerfBase(cwd, base);
  assert.equal(effective.sha, main);
  assert.deepEqual(listChangedFiles(cwd, effective.sha), ["pr-only"]);
  assert.equal(resolvePerfBase(cwd, main).sha, main);
  assert.equal(resolvePerfBase(cwd, pr).sha, pr);
});
