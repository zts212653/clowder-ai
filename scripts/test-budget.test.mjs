import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createGoStreamParser,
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
    allowSlowTests: {
      "cmd/clowder::TestHotReload": 10,
    },
    allowSlowPackages: {
      "internal/server": 70,
    },
  },
  web: {
    maxTestSec: 1.5,
    allowSlowTests: {},
  },
};

test("createGoStreamParser extracts top-level tests, skips subtests & cached packages, and surfaces failure logs", () => {
  const failLogs = [];
  const donePkgs = [];
  const p = createGoStreamParser("github.com/meow-club/clowder-ai-air/");
  const events = [
    { Action: "pass", Package: "github.com/meow-club/clowder-ai-air/internal/store", Test: "TestFast/sub1", Elapsed: 9.5 },
    { Action: "skip", Package: "github.com/meow-club/clowder-ai-air/internal/store", Test: "TestFast/skipsub", Elapsed: 0 },
    { Action: "skip", Package: "github.com/meow-club/clowder-ai-air/internal/store", Test: "TestSkippedTop", Elapsed: 0 },
    { Action: "pass", Package: "github.com/meow-club/clowder-ai-air/internal/store", Test: "TestFast", Elapsed: 1.25 },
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
  assert.equal(res.tests.length, 2);
  assert.equal(res.tests[0].key, "internal/store::TestFast");
  assert.equal(res.tests[0].sec, 1.25);
  assert.equal(res.failedTests, 1);
  assert.equal(res.failedPackages, 1);
  assert.equal(res.skippedTests, 1);
  assert.ok(failLogs.some((s) => s.includes("boom: assertion failed")));
  assert.equal(donePkgs.find((x) => x.pkg === "internal/cached")?.cached, true);
  assert.equal(donePkgs.find((x) => x.pkg === "internal/store")?.sec, 5.5);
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
      { key: "internal/store::TestFast", sec: 3.9 },
      { key: "cmd/clowder::TestHotReload", sec: 9.8 },
    ],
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

  // Invalid budget config must fail closed rather than silently disabling enforcement.
  assert.throws(() => evaluateBudget({ mode: "go", budget: { go: { maxTestSec: 0 } }, tests: [] }));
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
