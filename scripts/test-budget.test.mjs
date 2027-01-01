import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createGoStreamParser,
  defaultWebConcurrency,
  evaluateBudget,
  expandSimpleGlobs,
  parseNodeTapLines,
} from "./test-budget.mjs";

const SAMPLE_BUDGET = {
  profiles: {
    local: { scale: 1 },
    "ci-linux": { scale: 2 },
  },
  go: {
    maxTestSec: 4,
    maxPackageSec: 40,
    maxPackageSerialSec: 6,
    allowSlowTests: {
      "cmd/clowder::TestHotReload": 10,
    },
    allowSlowPackages: {
      "internal/server": 70,
    },
    allowSerialPackages: {
      "internal/server": 12,
    },
  },
  web: {
    maxTestSec: 1.5,
    maxSuiteSec: 5.0,
    allowSlowTests: {},
  },
};

test("createGoStreamParser extracts top-level tests, tracks subtests, skips cached packages, and surfaces failure logs", () => {
  const failLogs = [];
  const donePkgs = [];
  const p = createGoStreamParser("github.com/meow-club/clowder-ai-air/");
  const events = [
    { Action: "pause", Package: "github.com/meow-club/clowder-ai-air/internal/store", Test: "TestFast" },
    { Action: "pass", Package: "github.com/meow-club/clowder-ai-air/internal/store", Test: "TestFast/sub1", Elapsed: 9.5 },
    { Action: "skip", Package: "github.com/meow-club/clowder-ai-air/internal/store", Test: "TestFast/skipsub", Elapsed: 0 },
    { Action: "skip", Package: "github.com/meow-club/clowder-ai-air/internal/store", Test: "TestSkippedTop", Elapsed: 0 },
    { Action: "pass", Package: "github.com/meow-club/clowder-ai-air/internal/store", Test: "TestFast", Elapsed: 1.25 },
    { Action: "pass", Package: "github.com/meow-club/clowder-ai-air/internal/store", Test: "TestSerial", Elapsed: 2.5 },
    { Action: "output", Package: "github.com/meow-club/clowder-ai-air/internal/engine", Test: "TestBroken", Output: "    boom: assertion failed\n" },
    { Action: "fail", Package: "github.com/meow-club/clowder-ai-air/internal/engine", Test: "TestBroken", Elapsed: 0.42 },
    { Action: "output", Package: "github.com/meow-club/clowder-ai-air/internal/cached", Output: "ok  \tgithub.com/meow-club/clowder-ai-air/internal/cached\t(cached)\n" },
    { Action: "pass", Package: "github.com/meow-club/clowder-ai-air/internal/cached", Elapsed: 0 },
    { Action: "pass", Package: "github.com/meow-club/clowder-ai-air/internal/store", Elapsed: 5.5 },
    { Action: "fail", Package: "github.com/meow-club/clowder-ai-air/internal/engine", Elapsed: 12.1 },
  ];
  for (const ev of events) {
    p.feedLine(JSON.stringify(ev), {
      onFailOutput: (txt) => failLogs.push(txt),
      onPackageDone: (rec) => donePkgs.push(rec),
    });
  }
  const res = p.result();
  assert.equal(res.tests.length, 3);
  assert.equal(res.subtests.length, 1);
  assert.equal(res.subtests[0].key, "internal/store::TestFast/sub1");
  assert.equal(res.subtests[0].sec, 9.5);
  assert.equal(res.tests[0].key, "internal/store::TestFast");
  assert.equal(res.tests[0].parallel, true);
  assert.equal(res.tests[1].parallel, false);
  assert.equal(res.failedTests, 1);
  assert.equal(res.failedPackages, 1);
  assert.equal(res.skippedTests, 1);
  assert.ok(failLogs.some((s) => s.includes("boom: assertion failed")));
  assert.equal(donePkgs.find((x) => x.pkg === "internal/cached")?.cached, true);
  assert.equal(donePkgs.find((x) => x.pkg === "internal/store")?.sec, 5.5);
  assert.equal(donePkgs.find((x) => x.pkg === "internal/store")?.serialSec, 2.5);
});

test("createGoStreamParser surfaces output of tests left unfinished when the package binary crashes", () => {
  const failLogs = [];
  const p = createGoStreamParser("github.com/meow-club/clowder-ai-air/");
  const pkg = "github.com/meow-club/clowder-ai-air/internal/engine";
  const events = [
    { Action: "run", Package: pkg, Test: "TestOK" },
    { Action: "pass", Package: pkg, Test: "TestOK", Elapsed: 0 },
    { Action: "run", Package: pkg, Test: "TestCrash" },
    { Action: "output", Package: pkg, Test: "TestCrash", Output: "panic: background goroutine boom\n" },
    { Action: "output", Package: pkg, Test: "TestCrash", Output: "goroutine 21 [running]:\n" },
    { Action: "run", Package: pkg, Test: "TestParallelPeer" },
    { Action: "pause", Package: pkg, Test: "TestParallelPeer" },
    { Action: "output", Package: pkg, Output: `FAIL\t${pkg}\t9.983s\n` },
    { Action: "fail", Package: pkg, Elapsed: 9.983 },
  ];
  for (const ev of events) p.feedLine(JSON.stringify(ev), { onFailOutput: (txt) => failLogs.push(txt) });
  const res = p.result();
  const all = failLogs.join("");
  assert.equal(res.failedTests, 0);
  assert.equal(res.failedPackages, 1);
  assert.ok(all.includes("internal/engine::TestCrash 未上报结果即随包退出"));
  assert.ok(all.includes("panic: background goroutine boom"));
  assert.ok(all.includes("internal/engine 另有 1 个单测未上报结果且无其他输出：TestParallelPeer\n"));
  assert.ok(!all.includes("TestOK"));
  assert.ok(all.indexOf("panic: background goroutine boom") < all.indexOf(`FAIL\t${pkg}`));
});

test("createGoStreamParser keeps output that follows a passed test's report line when the package fails", () => {
  const pkg = "github.com/meow-club/clowder-ai-air/internal/engine";
  const run = (pkgAction) => {
    const failLogs = [];
    const p = createGoStreamParser("github.com/meow-club/clowder-ai-air/");
    const events = [
      { Action: "run", Package: pkg, Test: "TestPeer" },
      { Action: "run", Package: pkg, Test: "TestLate" },
      { Action: "output", Package: pkg, Test: "TestPeer", Output: "    peer log before report\n" },
      { Action: "output", Package: pkg, Test: "TestPeer", Output: "--- PASS: TestPeer (0.01s)\n" },
      { Action: "output", Package: pkg, Test: "TestPeer", Output: "panic: misattributed crash" },
      { Action: "pass", Package: pkg, Test: "TestPeer", Elapsed: 0.01 },
      { Action: "output", Package: pkg, Test: "TestLate", Output: "--- SKIP: TestLate (0.00s)\n" },
      { Action: "skip", Package: pkg, Test: "TestLate", Elapsed: 0 },
      { Action: "output", Package: pkg, Test: "TestLate", Output: "fatal error: after skip event\n" },
      { Action: pkgAction, Package: pkg, Elapsed: 1 },
    ];
    for (const ev of events) p.feedLine(JSON.stringify(ev), { onFailOutput: (txt) => failLogs.push(txt) });
    return failLogs;
  };
  const failLogs = run("fail");
  const all = failLogs.join("");
  assert.ok(all.includes("internal/engine::TestPeer 结果行之后仍有输出\npanic: misattributed crash\n"));
  assert.ok(all.includes("internal/engine::TestLate 结果行之后仍有输出\nfatal error: after skip event\n"));
  assert.ok(!all.includes("peer log before report"));
  assert.ok(failLogs.every((s) => s.endsWith("\n")));
  assert.deepEqual(run("pass"), []);
});

test("createGoStreamParser drops trailing output once a later test frame starts", () => {
  const failLogs = [];
  const p = createGoStreamParser("github.com/meow-club/clowder-ai-air/");
  const pkg = "github.com/meow-club/clowder-ai-air/internal/engine";
  const events = [
    { Action: "run", Package: pkg, Test: "TestEarly" },
    { Action: "output", Package: pkg, Test: "TestEarly", Output: "--- PASS: TestEarly (0.00s)\n" },
    { Action: "output", Package: pkg, Test: "TestEarly", Output: "stale background log\n" },
    { Action: "pass", Package: pkg, Test: "TestEarly", Elapsed: 0 },
    { Action: "cont", Package: pkg, Test: "TestCrash" },
    { Action: "output", Package: pkg, Test: "TestCrash", Output: "--- PASS: TestCrash (0.00s)\n" },
    { Action: "output", Package: pkg, Test: "TestCrash", Output: "panic: test timed out after 1s\n" },
    { Action: "pass", Package: pkg, Test: "TestCrash", Elapsed: 0 },
    { Action: "fail", Package: pkg, Elapsed: 1 },
  ];
  for (const ev of events) p.feedLine(JSON.stringify(ev), { onFailOutput: (txt) => failLogs.push(txt) });
  const all = failLogs.join("");
  assert.ok(all.includes("internal/engine::TestCrash 结果行之后仍有输出\npanic: test timed out after 1s\n"));
  assert.ok(!all.includes("stale background log"));
});

test("createGoStreamParser stays quiet about finished tests when a package passes", () => {
  const failLogs = [];
  const p = createGoStreamParser("github.com/meow-club/clowder-ai-air/");
  const pkg = "github.com/meow-club/clowder-ai-air/internal/store";
  const events = [
    { Action: "run", Package: pkg, Test: "TestA" },
    { Action: "run", Package: pkg, Test: "TestA/sub" },
    { Action: "output", Package: pkg, Test: "TestA/sub", Output: "    log line\n" },
    { Action: "pass", Package: pkg, Test: "TestA/sub", Elapsed: 0 },
    { Action: "pass", Package: pkg, Test: "TestA", Elapsed: 0 },
    { Action: "pass", Package: pkg, Elapsed: 0.1 },
  ];
  for (const ev of events) p.feedLine(JSON.stringify(ev), { onFailOutput: (txt) => failLogs.push(txt) });
  assert.deepEqual(failLogs, []);
});

test(
  "go mode keeps the full failure log when stderr is a slow pipe",
  { skip: process.platform === "win32" ? "fake go binary relies on a POSIX shebang" : false },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-budget-fake-go-"));
    try {
      const pkg = "github.com/meow-club/clowder-ai-air/internal/engine";
      const fakeGo = path.join(dir, "go");
      const events = [
        { Action: "run", Package: pkg, Test: "TestCrash" },
        { Action: "output", Package: pkg, Test: "TestCrash", Output: `${"A".repeat(512 * 1024)}\n` },
        { Action: "output", Package: pkg, Test: "TestCrash", Output: "panic: SENTINEL_PANIC\n" },
        { Action: "output", Package: pkg, Output: `FAIL\t${pkg}\t1.000s\n` },
        { Action: "fail", Package: pkg, Elapsed: 1 },
      ];
      fs.writeFileSync(
        fakeGo,
        `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(events.map((ev) => JSON.stringify(ev)).join("\n") + "\n")}, () => process.exit(1));\n`,
        { mode: 0o755 },
      );
      const script = fileURLToPath(new URL("./test-budget.mjs", import.meta.url));
      const child = spawn(process.execPath, [script, "go", "--", "./internal/engine"], {
        env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` },
        stdio: ["ignore", "ignore", "pipe"],
      });
      const chunks = [];
      child.stderr.once("data", (chunk) => {
        chunks.push(chunk);
        child.stderr.pause();
        setTimeout(() => {
          child.stderr.on("data", (c) => chunks.push(c));
          child.stderr.resume();
        }, 250);
      });
      const code = await new Promise((resolve) => child.on("close", resolve));
      const stderr = Buffer.concat(chunks).toString("utf8");
      assert.equal(code, 1);
      assert.ok(stderr.includes("panic: SENTINEL_PANIC"), `stderr truncated at ${stderr.length} bytes`);
      assert.ok(stderr.includes(`FAIL\t${pkg}`));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("web mode keeps the full failure log when stderr is a slow pipe", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-budget-web-slow-"));
  try {
    const failing = path.join(dir, "failing.test.mjs");
    fs.writeFileSync(
      failing,
      `import test from "node:test";\ntest("noisy failure", () => {\n  console.log("A".repeat(512 * 1024));\n  throw new Error("SENTINEL_WEB_FAILURE");\n});\n`,
    );
    const script = fileURLToPath(new URL("./test-budget.mjs", import.meta.url));
    // Drop the parent runner's context so the nested `node --test` reports normally.
    const { NODE_TEST_CONTEXT: _ctx, ...env } = process.env;
    const child = spawn(process.execPath, [script, "web", "--", failing], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
    });
    const chunks = [];
    child.stderr.once("data", (chunk) => {
      chunks.push(chunk);
      child.stderr.pause();
      setTimeout(() => {
        child.stderr.on("data", (c) => chunks.push(c));
        child.stderr.resume();
      }, 250);
    });
    const code = await new Promise((resolve) => child.on("close", resolve));
    const stderr = Buffer.concat(chunks).toString("utf8");
    assert.equal(code, 1);
    assert.ok(stderr.includes("SENTINEL_WEB_FAILURE"), `stderr truncated at ${stderr.length} bytes`);
    assert.match(stderr, /^# fail 1$/m);
    assert.match(stderr, /# duration_ms [\d.]+\n$/, "TAP summary tail missing");
    assert.match(stdout, /\[test-budget-counts:web\] passed=0 skipped=0 failed=1/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseNodeTapLines parses top-level TAP durations and ignores nested subtest lines", () => {
  const tap = [
    "TAP version 13",
    "ok 1 - fast unit test",
    "  ---",
    "  duration_ms: 42.5",
    "  ...",
    "    ok 1 - nested subtest",
    "      ---",
    "      duration_ms: 9999.0",
    "      ...",
    "not ok 2 - slow guard test",
    "  ---",
    "  duration_ms: 2150.4",
    "  ...",
    "ok 3 - skipped unit # SKIP reason",
    "# duration_ms 2300.0",
  ];
  const parsed = parseNodeTapLines(tap);
  assert.equal(parsed.passCount, 1);
  assert.equal(parsed.skipCount, 1);
  assert.equal(parsed.failedTests, 1);
  assert.deepEqual(parsed.summary, { passed: null, skipped: null, failed: null });
  const nested = parseNodeTapLines([
    "ok 1 - suite",
    "    ok 1 - a",
    "    ok 2 - b",
    "    ok 3 - c # SKIP",
    "# pass 2",
    "# fail 0",
    "# skipped 1",
  ]);
  assert.deepEqual(nested.summary, { passed: 2, skipped: 1, failed: 0 });
  assert.equal(parsed.totalSec, 2.3);
  assert.deepEqual(
    parsed.tests.map((t) => [t.key, t.sec, t.failed]),
    [
      ["fast unit test", 0.04, false],
      ["slow guard test", 2.15, true],
    ],
  );
});

test("evaluateBudget enforces per-test, per-package, allowlist caps, and profile scaling", () => {
  const ok = evaluateBudget({
    mode: "go",
    budget: SAMPLE_BUDGET,
    profile: "local",
    tests: [
      { key: "internal/store::TestFast", pkg: "internal/store", sec: 3.9 },
      { key: "cmd/clowder::TestHotReload", pkg: "cmd/clowder", sec: 9.8 },
      { key: "internal/engine::TestCachedStaleSlow", pkg: "internal/engine", sec: 99 },
    ],
    subtests: [{ key: "internal/engine::TestCachedStaleSlow/sub", pkg: "internal/engine", test: "TestCachedStaleSlow/sub", sec: 99 }],
    packages: [
      { pkg: "internal/store", sec: 12, cached: false },
      { pkg: "internal/server", sec: 65, cached: false },
      { pkg: "internal/engine", sec: 999, cached: true },
    ],
  });
  assert.equal(ok.passed, true);

  const bad = evaluateBudget({
    mode: "go",
    budget: SAMPLE_BUDGET,
    profile: "local",
    tests: [
      { key: "internal/store::TestNewSlow", sec: 5.2 },
      { key: "cmd/clowder::TestHotReload", sec: 10.5 },
    ],
    packages: [{ pkg: "internal/engine", sec: 45, cached: false }],
  });
  assert.equal(bad.passed, false);
  assert.equal(bad.violations.length, 3);
  assert.deepEqual(
    bad.violations.map((v) => `${v.kind}:${v.key}`),
    ["slow-test:internal/store::TestNewSlow", "slow-test:cmd/clowder::TestHotReload", "slow-package:internal/engine"],
  );

  // Under ci-linux (scale=2), limits double cleanly without duplicating allowlist values.
  const scaled = evaluateBudget({
    mode: "go",
    budget: SAMPLE_BUDGET,
    profile: "ci-linux",
    tests: [{ key: "internal/store::TestNewSlow", sec: 7.5 }],
    packages: [{ pkg: "internal/engine", sec: 75, cached: false }],
  });
  assert.equal(scaled.passed, true);
  assert.equal(scaled.limits.maxTestSec, 8);
  assert.equal(scaled.limits.maxPackageSec, 80);

  // Parallel subtest slowness must be caught even when the parent reports 0.00s.
  const slowSub = evaluateBudget({
    mode: "go", budget: SAMPLE_BUDGET, profile: "local",
    tests: [{ key: "internal/runtime::TestParent", pkg: "internal/runtime", test: "TestParent", sec: 0 }],
    subtests: [{ key: "internal/runtime::TestParent/cold", pkg: "internal/runtime", test: "TestParent/cold", sec: 6.5 }],
  });
  assert.deepEqual(slowSub.violations.map((v) => `${v.kind}:${v.key}`), ["slow-test:internal/runtime::TestParent/cold"]);

  // Per-package serial duration cap catches serial creep even when individual tests are short.
  const slowSerial = evaluateBudget({
    mode: "go", budget: SAMPLE_BUDGET, profile: "local",
    packages: [{ pkg: "internal/runtime", sec: 10, serialSec: 7.5, cached: false }, { pkg: "internal/server", sec: 20, serialSec: 11, cached: false }],
  });
  assert.deepEqual(slowSerial.violations.map((v) => `${v.kind}:${v.key}`), ["serial-package:internal/runtime"]);

  // Web suite wall-clock budget enforces total duration scaled by profile.
  assert.deepEqual(
    evaluateBudget({ mode: "web", budget: SAMPLE_BUDGET, profile: "local", tests: [{ key: "fast", sec: 0.2 }], suiteSec: 6.2 }).violations.map((v) => `${v.kind}:${v.key}`),
    ["slow-suite:web"],
  );
  assert.equal(evaluateBudget({ mode: "web", budget: SAMPLE_BUDGET, profile: "ci-linux", tests: [{ key: "fast", sec: 0.2 }], suiteSec: 9.5 }).passed, true);
  const suiteScaled = evaluateBudget({
    mode: "web", budget: { ...SAMPLE_BUDGET, profiles: { slow: { scale: 1, suiteScale: 1.4 } } }, profile: "slow",
    tests: [{ key: "slow", sec: 1.6 }], suiteSec: 6.9,
  });
  assert.equal(suiteScaled.limits.maxSuiteSec, 7);
  assert.deepEqual(suiteScaled.violations.map((v) => v.kind), ["slow-test"], "suiteScale must not loosen the per-test cap");

  // Invalid budget config must fail closed rather than silently disabling enforcement.
  for (const suiteScale of ["Infinity", 0, null]) {
    assert.throws(() => evaluateBudget({ mode: "web", budget: { ...SAMPLE_BUDGET, profiles: { slow: { scale: 1, suiteScale } } }, profile: "slow" }), /suiteScale/);
  }
  assert.throws(() => evaluateBudget({ mode: "go", budget: { go: { maxTestSec: 0 } }, tests: [] }));
});

test("defaultWebConcurrency caps high-core hosts without starving small CI runners", () => {
  assert.equal(defaultWebConcurrency(2), 2);
  assert.equal(defaultWebConcurrency(4), 3);
  assert.equal(defaultWebConcurrency(8), 6);
  assert.equal(defaultWebConcurrency(12), 6);
  assert.equal(defaultWebConcurrency(0), 3);
});

test("expandSimpleGlobs expands wildcard patterns deterministically across platforms", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "budget-glob-"));
  try {
    fs.writeFileSync(path.join(dir, "b.test.ts"), "");
    fs.writeFileSync(path.join(dir, "a.test.ts"), "");
    fs.writeFileSync(path.join(dir, "helper.ts"), "");
    const expanded = expandSimpleGlobs(["--concurrency=4", "*.test.ts"], dir);
    assert.deepEqual(expanded, ["--concurrency=4", "a.test.ts", "b.test.ts"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
