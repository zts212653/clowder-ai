import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { buildInitialRatchet, evaluateRatchet, scanWorkspace } from "./check.mjs";
import {
  benchLagFromGit, collectRecentFixChurn, compactReport, compileRouteMatcher,
  evaluateRsiProbe, evaluateRuntimeSlow, monitorStaleReasons, parseGoDurationMs,
  parseServerLogText, readServerLogFiles,
} from "./rsi_probe.mjs";
import { extractHttpRoutes } from "./analyzer.mjs";
import { isFixCommitSubject, summarizeRecentChurn } from "./churn.mjs";

const row = { runId: 50610216706, goSec: 171, webSec: 0, totalSec: 171, at: new Date().toISOString() };
const cache = { "354fa070edc45f80ec1326de966d2dee8da156f6": row };
const NOW = 1798100000000;
const fp = (kind, key) => createHash("sha256").update(kind + ":" + key).digest("hex").slice(0, 20);
const cand = (result) => (result ? result.report.candidate : undefined);

test("priority, remaining hits and UTF-8 budget", () => {
  const input = {
    head: "abc1234", cache, files: new Map([["a.go", { loc: 940 }], ["b.go", { loc: 250 }]]),
    ratchet: { limits: { fileBuffer: 50 }, files: { "a.go": 900 } },
    churn: new Map([["b.go", 3]]),
    result: { violations: [{ rule: "test", target: "x.go", message: "证据🐾".repeat(3000) }], improvements: ["a.go"] },
  };
  const check = (kind, count) => {
    const result = evaluateRsiProbe(input);
    assert.ok(result, `expected candidate ${kind}`);
    assert.equal(result.report.candidate.kind, kind);
    assert.equal(result.report.runnerUpCount, count);
    return result.report;
  };
  // violation(outranks collection-integrity even though collection-integrity is always tested first)
  check("ratchet-violation", 3);
  input.cache = {};
  const text = compactReport(check("ratchet-violation", 2), 512);
  assert.ok(Buffer.byteLength(text) <= 512);
  assert.ok(JSON.parse(text).candidate.evidence[0].startsWith("证据"));
  input.result.violations = [];
  input.cache = { x: row };
  check("collection-integrity", 2);
  input.cache = {};
  check("rework-hotspot", 1);
  input.result.improvements = ["a.go"];
  input.churn = new Map();
  check("ratchet-tighten", 0);
  input.result.improvements = [];
  assert.equal(evaluateRsiProbe(input), null);
});

test("full static file without rework stays silent; enough fixes wake rework-hotspot", () => {
  const base = {
    head: "abc1234", ratchet: { limits: { fileBuffer: 50 }, files: {} },
    result: { violations: [], improvements: [] }, maxHeadroom: 15,
  };
  // desktopBridge-style: 800 lines, left=0, no fixes -> no candidate
  const staticFull = evaluateRsiProbe({ ...base, files: new Map([["web/src/lib/desktopBridge.ts", { loc: 800 }]]), churn: new Map() });
  assert.equal(staticFull, null);
  // over-limit and CSS behave as before
  assert.equal(evaluateRsiProbe({ ...base, files: new Map([["over.go", { loc: 816 }], ["style.css", { loc: 800 }]]), churn: new Map() }), null);
  // with real rework the same file must wake
  const noisy = evaluateRsiProbe({
    ...base, files: new Map([["web/src/lib/desktopBridge.ts", { loc: 800 }]]),
    churn: new Map([["web/src/lib/desktopBridge.ts", { fixCount: 3, reworkCount: 1, totalCount: 9 }]]),
  });
  assert.equal(noisy.report.candidate.kind, "rework-hotspot");
  assert.equal(noisy.report.candidate.path, "web/src/lib/desktopBridge.ts");
});

test("same-file signals merge into one candidate with combined evidence and no duplicate runner-up", () => {
  const file = "internal/friends/groups_manager.go";
  const report = cand(evaluateRsiProbe({
    head: "abc1234", files: new Map([[file, { loc: 797 }]]),
    ratchet: { limits: { fileBuffer: 50 }, files: { [file]: 720 } },
    churn: new Map([[file, { fixCount: 5, reworkCount: 2, totalCount: 12 }]]),
    result: { violations: [], improvements: [] },
    hotspots: new Set([file]),
  }));
  assert.equal(report.kind, "rework-hotspot");
  assert.equal(report.path, file);
  assert.ok(report.evidence.length >= 2, "evidence must include merged headroom/complexity context");
  assert.ok(report.evidence.join(" ").includes("返修 2 次"));
  // single file => exactly one candidate, zero runner-ups
  const merged = evaluateRsiProbe({
    head: "abc1234", files: new Map([[file, { loc: 797 }]]),
    ratchet: { limits: { fileBuffer: 50 }, files: { [file]: 720 } },
    churn: new Map([[file, { fixCount: 5, reworkCount: 2, totalCount: 12 }]]),
    result: { violations: [], improvements: [] }, hotspots: new Set([file]),
  }).report;
  assert.equal(merged.runnerUpCount, 0);
});

test("hard violation outranks regression, monitor staleness and rework regardless of input order", () => {
  const report = evaluateRsiProbe({
    head: "abc1234",
    files: new Map([["a.go", { loc: 795 }]]),
    ratchet: { limits: { fileBuffer: 50 }, files: { "a.go": 760 } },
    churn: new Map([["a.go", { fixCount: 5, reworkCount: 2, totalCount: 8 }]]),
    result: { violations: [{ rule: "legacy-file-growth", target: "a.go", message: "膨胀" }], improvements: ["x"] },
    benchHistory: [{ memRegressions: [{ key: "ListTopics300", deltaPct: 30, baseBytes: 1, curBytes: 2, ratio: 2 }] }],
    benchMeta: { status: "missing" },
    ciMeta: { empty: true },
    hotspots: new Set(["a.go"]),
  }).report;
  assert.equal(report.candidate.kind, "ratchet-violation");
});

test("monitor staleness signals missing/corrupt/empty/old data and commit lag, but not a 4-commit lag", () => {
  assert.deepEqual(monitorStaleReasons({ now: NOW }), []);
  const missing = monitorStaleReasons({ now: NOW, benchMeta: { status: "missing" } });
  assert.match(missing[0], /缺失/);
  const corrupt = monitorStaleReasons({ now: NOW, benchMeta: { status: "unparsable" } });
  assert.match(corrupt[0], /无法解析/);
  const empty = monitorStaleReasons({ now: NOW, benchMeta: { status: "empty" } });
  assert.match(empty[0], /为空/);
  const sample = (lag, days = 0) => ({ status: "ok", samples: [{ domain: "Go", record: { ts: (NOW - days * 86400000) / 1000 }, lag }] });
  const old = monitorStaleReasons({ now: NOW, benchMeta: sample(0, 9) });
  assert.match(old[0], /过旧/);
  const oldCi = monitorStaleReasons({ now: NOW, ciMeta: { empty: false, latestAt: NOW - 9 * 86400000 } });
  assert.match(oldCi[0], /CI 样本过旧/);
  assert.deepEqual(monitorStaleReasons({ now: NOW, benchMeta: sample(4) }), []);
  const lag = monitorStaleReasons({ now: NOW, benchMeta: sample(9) });
  assert.match(lag[0], /落后当前 HEAD 9 个提交/);
  // empty CI cache is stale, non-empty is not
  assert.match(monitorStaleReasons({ now: NOW, ciMeta: { empty: true } })[0], /为空/);
  assert.deepEqual(monitorStaleReasons({ now: NOW, ciMeta: { empty: false, latestAt: NOW - 1000 } }), []);
});

test("monitor-stale is a candidate (exit 0 path), never silently healthy", () => {
  const report = evaluateRsiProbe({
    head: "abc1234", benchMeta: { status: "unparsable" },
    files: new Map(), ratchet: { limits: { fileBuffer: 50 }, files: {} },
    churn: new Map(), result: { violations: [], improvements: [] },
  }).report;
  assert.equal(report.candidate.kind, "monitor-stale");
  assert.match(report.candidate.reason, /不能当作健康结论/);
});

test("cooldown skips a cooled top candidate and falls through to the next reportable item", () => {
  const files = new Map([["a.go", { loc: 946 }], ["b.go", { loc: 940 }]]);
  const base = {
    head: "abc1234", files,
    ratchet: { limits: { fileBuffer: 50 }, files: { "a.go": 900, "b.go": 900 } },
    churn: new Map([["a.go", { fixCount: 6, reworkCount: 4, totalCount: 20 }], ["b.go", { fixCount: 4, reworkCount: 2, totalCount: 12 }]]),
    result: { violations: [], improvements: [] }, cooldown: 7 * 86400000, now: NOW,
  };
  const first = evaluateRsiProbe({ ...base, state: {} });
  assert.equal(first.report.candidate.path, "a.go");
  assert.equal(first.report.runnerUpCount, 1);
  // a.go is cooled and unchanged -> report b.go instead, keeping a.go's timestamp
  const second = evaluateRsiProbe({ ...base, state: first.nextState });
  assert.equal(second.report.candidate.path, "b.go");
  assert.equal(second.report.runnerUpCount, 0);
  assert.equal(second.nextState.reported[fp("rework-hotspot", "a.go")].at, NOW);
  assert.equal(second.nextState.reported[fp("rework-hotspot", "b.go")].at, NOW);
  // both cooled and unchanged -> nothing to report
  assert.equal(evaluateRsiProbe({ ...base, state: second.nextState }), null);
  // both cooled, but a.go's reworkCount grows (4 -> 5): native deterioration re-opens it
  const worse = evaluateRsiProbe({
    ...base, state: second.nextState,
    churn: new Map([["a.go", { fixCount: 6, reworkCount: 5, totalCount: 20 }], ["b.go", { fixCount: 4, reworkCount: 2, totalCount: 12 }]]),
  });
  assert.equal(worse.report.candidate.path, "a.go");
  assert.equal(worse.nextState.reported[fp("rework-hotspot", "a.go")].facts.reworkCount, 5);
});

test("monitor-stale outranks rework-hotspot and tracks a new stale reason", () => {
  const files = new Map([["a.go", { loc: 500 }]]);
  const base = {
    head: "abc1234", files,
    ratchet: { limits: { fileBuffer: 50 }, files: { "a.go": 450 } },
    churn: new Map([["a.go", { fixCount: 6, reworkCount: 2, totalCount: 20 }]]),
    result: { violations: [], improvements: [] }, now: NOW, cooldown: 7 * 86400000,
  };
  const stale = evaluateRsiProbe({ ...base, state: {}, benchMeta: { status: "missing" } });
  assert.equal(stale.report.candidate.kind, "monitor-stale");
  assert.equal(stale.report.runnerUpCount, 1);
  // cooled and same reason -> rework-hotspot falls through
  const fallthrough = evaluateRsiProbe({ ...base, state: stale.nextState, benchMeta: { status: "missing" } });
  assert.equal(fallthrough.report.candidate.kind, "rework-hotspot");
  // a brand new stale reason (unparsable) re-opens monitor-stale during cooldown
  const reopened = evaluateRsiProbe({ ...base, state: stale.nextState, benchMeta: { status: "unparsable" } });
  assert.equal(reopened.report.candidate.kind, "monitor-stale");
  assert.ok(reopened.nextState.reported[fp("monitor-stale", "monitor")].facts.reasons.includes("bench:unparsable"));
});

test("v1 bare-number state is tolerated and deterioration updates facts", () => {
  const legacy = { reported: { [fp("rework-hotspot", "a.go")]: NOW - 1000 } };
  const report = evaluateRsiProbe({
    head: "abc1234", files: new Map([["a.go", { loc: 400 }]]),
    ratchet: { limits: { fileBuffer: 50 }, files: { "a.go": 350 } },
    churn: new Map([["a.go", { fixCount: 3, reworkCount: 1, totalCount: 9 }]]),
    result: { violations: [], improvements: [] }, state: legacy, cooldown: 86400000, now: NOW,
  });
  // no prior facts -> cannot prove deterioration, so cooldown wins and nothing is reported
  assert.equal(report, null);
  // a fresh schema v2 record carries facts and reacts to real deterioration
  const v2 = {
    schemaVersion: 2, reported: { [fp("bench-mem-regression", "bench-mem:ListTopics300")]: {
      at: NOW - 1000, kind: "bench-mem-regression", key: "bench-mem:ListTopics300", facts: { keys: ["ListTopics300"], deltaPct: 12 },
    } },
  };
  const worse = evaluateRsiProbe({
    head: "abc1234", benchHistory: [{ memRegressions: [{ key: "ListTopics300", deltaPct: 30, baseBytes: 100, curBytes: 130, ratio: 1.3 }] }],
    files: new Map(), ratchet: { limits: { fileBuffer: 50 }, files: {} },
    churn: new Map(), result: { violations: [], improvements: [] }, state: v2, cooldown: 86400000, now: NOW,
  });
  assert.equal(worse.report.candidate.kind, "bench-mem-regression");
  assert.equal(worse.nextState.reported[fp("bench-mem-regression", "bench-mem:ListTopics300")].facts.deltaPct, 30);
  // equal deltaPct stays cooled
  const same = evaluateRsiProbe({
    head: "abc1234", benchHistory: [{ memRegressions: [{ key: "ListTopics300", deltaPct: 12, baseBytes: 100, curBytes: 112, ratio: 1.12 }] }],
    files: new Map(), ratchet: { limits: { fileBuffer: 50 }, files: {} },
    churn: new Map(), result: { violations: [], improvements: [] }, state: v2, cooldown: 86400000, now: NOW,
  });
  assert.equal(same, null);
});

test("non-exempt files: static full files are not candidates, equal headroom favors more frequent fixes", () => {
  for (const limits of [{}, { newFileMaxLoc: 600 }]) {
    const limit = limits.newFileMaxLoc ?? 800;
    const input = { head: "abc1234", ratchet: { files: {}, limits }, churn: new Map(),
      result: { violations: [], improvements: [] }, maxHeadroom: 15,
      files: new Map([["style.css", { loc: limit }], ["over.go", { loc: limit + 1 }], ["safe.go", { loc: limit - 16 }]]) };
    assert.equal(evaluateRsiProbe(input), null);
    // tight file without rework is display-only
    input.files.set("edge.go", { loc: limit - 15 });
    assert.equal(evaluateRsiProbe(input), null);
  }
  const report = evaluateRsiProbe({
    head: "abc1234", files: new Map([["a.go", { loc: 940 }], ["b.go", { loc: 940 }]]),
    ratchet: { limits: { fileBuffer: 50 }, files: { "a.go": 900, "b.go": 900 } },
    churn: new Map([
      ["a.go", { fixCount: 3, reworkCount: 1, totalCount: 6 }],
      ["b.go", { fixCount: 4, reworkCount: 2, totalCount: 9 }],
    ]), result: { violations: [], improvements: [] },
  }).report;
  assert.equal(report.candidate.path, "b.go");
});

function repo(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
    { cwd, windowsHide: true, stdio: "pipe" });
  git("init", "-q");
  const commit = subject => {
    git("add", "-A");
    git("commit", "-qm", subject);
  };
  return { cwd, git, commit };
}

test("churn.mjs: rename carries fixes, deletions are cleared, tests excluded, 20-commit rework", () => {
  assert.equal(isFixCommitSubject("fix(core): x"), true);
  assert.equal(isFixCommitSubject("修复好友同步"), true);
  assert.equal(isFixCommitSubject("feat: x"), false);
  // rename replay + deletion clearing
  const commits = [
    { subject: "fix: init", files: [["old.go", "old.go"]] },
    { subject: "refactor: rename", files: [["old.go", "new.go"]] },
    { subject: "fix(core): follow up", files: [["new.go", "new.go"]] },
    { subject: "chore: drop", files: [["gone.go", null]] },
  ];
  const summary = summarizeRecentChurn(commits);
  assert.deepEqual(summary.get("new.go"), { fixCount: 2, totalCount: 3, reworkCount: 1 });
  assert.equal(summary.has("old.go"), false);
  assert.equal(summary.has("gone.go"), false);
  // a fix touching a file also modified within the previous 20 commits is rework
  const reworkCommits = [
    { subject: "feat: add", files: [["a.go", "a.go"]] },
    { subject: "feat: extend", files: [["a.go", "a.go"]] },
    { subject: "fix: patch", files: [["a.go", "a.go"]] },
  ];
  assert.equal(summarizeRecentChurn(reworkCommits).get("a.go").reworkCount, 1);
  // the very first touch in the window is never rework
  const firstTouch = [{ subject: "fix: patch", files: [["c.go", "c.go"]] }];
  assert.equal(summarizeRecentChurn(firstTouch).get("c.go").reworkCount, 0);
});

test("first-parent fixes follow renames and exclude tests and removed files", t => {
  const { cwd, git, commit } = repo(t);
  for (const name of ["old.go", "old_test.go", "gone.go"]) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), "package example\n");
  }
  commit("fix: initial");
  git("mv", "old.go", "new.go");
  fs.writeFileSync(path.join(cwd, "ordinary.go"), "package example\n");
  commit("refactor: rename");
  fs.appendFileSync(path.join(cwd, "new.go"), "var N = 1\n");
  commit("fix(core): follow up");
  // delete gone.go via worktree removal; the last touch of a fix file stays in summary
  fs.unlinkSync(path.join(cwd, "gone.go"));
  commit("chore: delete");
  const churn = collectRecentFixChurn(cwd);
  assert.equal(churn.get("new.go").fixCount, 2);
  assert.equal(churn.has("old_test.go"), false);
  assert.equal(churn.has("gone.go"), false);
  assert.equal(churn.has("ordinary.go"), false);
  assert.equal(churn.get("ordinary.go"), undefined);
});

test("CLI: skip/error/match, cooldown fallthrough and state untouched without --state", t => {
  const { cwd, commit } = repo(t);
  const dir = path.join(cwd, "scripts/health");
  fs.mkdirSync(dir, { recursive: true });
  for (const file of ["check.mjs", "collect.mjs", "review_warn.mjs", "analyzer.mjs", "ts_scan.mjs", "rsi_probe.mjs", "churn.mjs"]) {
    fs.copyFileSync(new URL(file, import.meta.url), path.join(dir, file));
  }
  commit("initial");
  const run = (status, ...args) => {
    const res = spawnSync(process.execPath, ["scripts/health/check.mjs", "--rsi-probe", ...args],
      { cwd, windowsHide: true, encoding: "utf8" });
    assert.equal(res.status, status, res.stderr);
    if (status !== 0) assert.equal(res.stdout, "");
    if (status === 2) assert.ok(res.stderr);
    return res.stdout;
  };
  run(2, "--ratchet-file", "missing.json");
  run(2, "--max-headroom", "-1");
  run(2, "--ratchet");
  fs.writeFileSync(path.join(dir, "ratchet.json"), JSON.stringify(buildInitialRatchet(scanWorkspace(cwd))));
  run(1);
  const bench = path.join(cwd, "bench.json");
  const fullHash = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
  const record = { fullHash, ts: Math.floor(Date.now() / 1000), go: { ListTopics300: { ns: 123 } }, web: {} };
  const checkBench = (status, records = [record]) => {
    fs.writeFileSync(bench, JSON.stringify({ version: 1, records }));
    return run(status, "--bench-history", bench);
  };
  assert.match(checkBench(0), /Web/);
  record.web.bootDomNodes = 120;
  checkBench(1);
  const nonCore = { ...record, go: { ClaudeParserLongReply: { ns: 120, bytes: 64 } } };
  assert.equal(JSON.parse(checkBench(0, [nonCore])).candidate.kind, "monitor-stale");
  checkBench(1, [record, nonCore]);
  record.ts = 0;
  assert.match(checkBench(0, [record, nonCore]), /monitor-stale/);
  assert.match(checkBench(0), /monitor-stale/);
  const args = ["--ci-cache", "ci.json"];
  const ci = path.join(cwd, "ci.json");
  run(2, ...args);
  for (const bad of [[], "oops", { abc: {} }, { abc: 42 }, { abc: { ...row, runId: 0 } },
    { abc: { ...row, goSec: -1 } }, { abc: { ...row, webSec: "0" } }]) {
    fs.writeFileSync(ci, JSON.stringify(bad));
    run(2, ...args);
  }
  fs.writeFileSync(ci, JSON.stringify({ abc: { ...row, webSec: null } }));
  assert.equal(JSON.parse(run(0, ...args)).candidate.kind, "collection-integrity");
  const broken = path.join(cwd, "broken.json");
  fs.writeFileSync(broken, '{"reported":[]}');
  run(2, ...args, "--state", broken);
  assert.equal(fs.readFileSync(broken, "utf8"), '{"reported":[]}');
  fs.writeFileSync(ci, JSON.stringify(cache));
  const before = fs.readdirSync(cwd);
  const output = run(0, ...args);
  assert.ok(Buffer.byteLength(output) <= 4096);
  assert.equal(JSON.parse(output).candidate.kind, "collection-integrity");
  assert.deepEqual(fs.readdirSync(cwd), before);
  args.push("--state", "cache/state.json");
  assert.equal(run(0, ...args), output);
  run(1, ...args);
  assert.equal(run(0, ...args, "--cooldown-days", "0"), output);
  // state file now carries schema v2 with facts
  const saved = JSON.parse(fs.readFileSync(path.join(cwd, "cache/state.json"), "utf8"));
  assert.equal(saved.schemaVersion, 2);
  assert.ok(Object.values(saved.reported).every((v) => typeof v === "object" && typeof v.at === "number" && "facts" in v));
});

test("failed CI runs do not false-trigger collection-integrity and bench alerts on worst single-item memory regression", () => {
  const failedCache = {
    "deadbeef": { runId: 9001, conclusion: "failure", failedJobs: ["go-test (ubuntu-latest)"], goSec: null, webSec: null, totalSec: null, at: "2026-12-23T01:00:00Z" },
    "cafebabe": { runId: 9002, conclusion: "success", goSec: 120, webSec: 45, totalSec: 165, at: "2026-12-23T02:00:00Z" },
  };
  const noIntegrityReport = evaluateRsiProbe({
    head: "abc1234", cache: failedCache, files: new Map(),
    ratchet: { limits: { fileBuffer: 50 }, files: {} }, churn: new Map(),
    result: { violations: [], improvements: [] },
  });
  assert.equal(noIntegrityReport, null, "failed CI run with null timings must not be misreported as collection-integrity");

  const report = evaluateRsiProbe({
    head: "abc1234", cache: failedCache,
    benchHistory: [{
      hash: "bbb2222", memIdx: 0.88, memWorstRatio: 1.3, memWorstKey: "ListTopics300",
      memRegressions: [{ key: "ListTopics300", ratio: 1.3, deltaPct: 30.0, baseBytes: 1000000, curBytes: 1300000, deltaBytes: 300000 }],
    }],
    files: new Map(), ratchet: { limits: { fileBuffer: 50 }, files: {} }, churn: new Map(),
    result: { violations: [], improvements: [] },
  }).report;
  assert.equal(report.candidate.kind, "bench-mem-regression");
  assert.match(report.candidate.reason, /ListTopics300/);
  assert.match(report.candidate.evidence[0], /\+30\.0%/);
});

test("benchLagFromGit reports distance from latest bench hash to HEAD", t => {
  const { cwd, commit } = repo(t);
  fs.writeFileSync(path.join(cwd, "a.txt"), "1\n");
  commit("one");
  const first = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(cwd, "a.txt"), "2\n");
  commit("two");
  fs.writeFileSync(path.join(cwd, "a.txt"), "3\n");
  commit("three");
  assert.equal(benchLagFromGit(cwd, [{ fullHash: first }]), 2);
  assert.equal(benchLagFromGit(cwd, []), null);
  assert.equal(benchLagFromGit(cwd, [{ fullHash: "deadbeef" }]), null);
});

test("rename on fix retains touch, deletion resets lifetime, window includes exactly 20 commits", () => {
  const change = (from, to) => ({ subject: "fix: edit", files: [[from, to]] });
  const first = change("a.go", "a.go");
  const rename = change("a.go", "b.go");
  for (const distance of [1, 20, 21]) {
    const gap = Array(distance - 1).fill({ subject: "docs: unrelated", files: [] });
    const summary = summarizeRecentChurn([first, ...gap, rename]);
    assert.equal(summary.get("b.go").reworkCount, distance <= 20 ? 1 : 0);
  }
  assert.deepEqual([...summarizeRecentChurn([first, change("a.go", null), first])],
    [["a.go", { fixCount: 1, totalCount: 1, reworkCount: 0 }]]);
});

const probe = (input) => evaluateRsiProbe({
  now: NOW, cooldown: 7 * 86400000, files: new Map(), result: {}, ...input,
});

test("one file produces one alert even if several rules and churn apply", () => {
  const input = {
    files: new Map([["a.go", { loc: 820 }]]), churn: new Map([["a.go", 4]]),
    ratchet: { files: {}, limits: {} },
    result: { violations: ["growth", "complexity"].map(rule => ({ rule, target: "a.go", message: rule })) },
  };
  const { report, nextState } = probe(input);
  assert.equal(report.runnerUpCount, 0);
  assert.equal(report.candidate.kind, "ratchet-violation");
  assert.deepEqual(report.candidate.evidence.slice(0, 2), ["growth", "complexity"]);
  assert.match(report.candidate.evidence[2], /4/);
  assert.equal(probe({ ...input, state: nextState }), null);
});

test("aging data and fresh successful runs do not reopen unchanged alerts", () => {
  const ciMeta = { latestAt: NOW - 9 * 86400000 };
  const stale = probe({ ciMeta });
  assert.equal(probe({ ciMeta, state: stale.nextState, now: NOW + 86400000 }), null);
  assert.equal(probe({ ciMeta: { latestAt: 0 } }).report.candidate.kind, "monitor-stale");
  const bad = { ...row, at: new Date(NOW - 1000).toISOString() };
  const state = probe({ cache: { bad } }).nextState;
  const good = { ...row, runId: row.runId + 1, webSec: 10, at: new Date(NOW).toISOString() };
  assert.equal(probe({ cache: { bad, good }, state }), null);
});

test("a non-leading benchmark can deteriorate during cooldown", () => {
  const history = (second) => [{ memRegressions: [40, second].map((deltaPct, i) => ({
    key: ["ListTopics300", "ListMessages"][i], baseBytes: 100, curBytes: 100 + deltaPct,
    ratio: 1 + deltaPct / 100, deltaPct,
  })) }];
  const state = probe({ benchHistory: history(12) }).nextState;
  assert.equal(probe({ benchHistory: history(12), state }), null);
  assert.equal(probe({ benchHistory: history(22), state }).report.candidate.kind, "bench-mem-regression");
});

test("line-numbered function violations and file churn share one cooldown", t => {
  const { cwd, commit } = repo(t);
  const file = "internal/engine/groups.go";
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), "package engine\n");
  commit("initial");
  const scan = scanWorkspace(cwd);
  const ratchet = buildInitialRatchet(scan);
  scan.goFuncs.set("Large", { key: "Large", displayName: "Large", path: file, line: 38, loc: 1000 });
  const result = evaluateRatchet(scan, ratchet);
  const input = { result, ratchet, files: new Map([[file, { loc: 795 }]]), churn: new Map([[file, 4]]) };
  const { report, nextState } = probe(input);
  assert.equal(report.candidate.path, file + ":38");
  assert.equal(report.runnerUpCount, 0);
  assert.match(report.candidate.evidence.join(" "), /修复 4 次/);
  assert.equal(probe({ ...input, state: nextState, now: NOW + 86400000 }), null);
});

test("ci-duration-regression triggers on sustained median bloat, ignores single spikes, and reopens on worsening", () => {
  const mkCache = (pairs) => Object.fromEntries(pairs.map(([goSec, webSec], i) => [
    `sha${i}`,
    { runId: 1000 + i, goSec, webSec, totalSec: goSec + webSec, conclusion: "success", at: new Date(NOW - (pairs.length - i) * 60000).toISOString() },
  ]));

  // Single spike among healthy runs stays quiet (median Go=90s, Total=150s).
  const singleSpike = probe({ cache: mkCache([[85, 60], [90, 60], [260, 95], [88, 60], [92, 60]]) });
  assert.equal(singleSpike, null);

  // Sustained regression (median Go=180s > 150s, Total=260s > 240s) emits ci-duration-regression.
  const slowCache = mkCache([[175, 80], [180, 80], [190, 85], [170, 78], [185, 82]]);
  const hit = probe({ cache: slowCache });
  assert.ok(hit);
  assert.equal(hit.report.candidate.kind, "ci-duration-regression");
  assert.match(hit.report.candidate.reason, /Go 180s/);
  assert.equal(probe({ cache: slowCache, state: hit.nextState, now: NOW + 86400000 }), null);

  // Further worsening (+20s Go median) reopens during cooldown.
  const worseCache = mkCache([[200, 85], [205, 85], [210, 90], [198, 82], [202, 85]]);
  const reopened = probe({ cache: worseCache, state: hit.nextState, now: NOW + 86400000 });
  assert.ok(reopened);
  assert.equal(reopened.report.candidate.kind, "ci-duration-regression");
});

const fmtLocalTs = (ms) => {
  const d = new Date(ms);
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
};

test("runtime-slow parses Go durations and real request.slow lines with runningVersion", () => {
  assert.equal(parseGoDurationMs("0"), 0);
  assert.equal(parseGoDurationMs("5200ms"), 5200);
  assert.equal(parseGoDurationMs("6.2s"), 6200);
  assert.equal(parseGoDurationMs("1m2.3s"), 62300);
  assert.equal(parseGoDurationMs("1h2m3s"), 3723000);
  assert.equal(parseGoDurationMs("bad"), null);

  const routes = extractHttpRoutes(`
    mux.HandleFunc("GET /api/v1/topics/{id}/worktrees", h1)
    mux.HandleFunc("GET /api/v1/search", h2)
    mux.HandleFunc("GET /api/v1/works/{id}/versions/{ver}", h3)
  `);
  const matcher = compileRouteMatcher(routes);
  const baseTs = NOW - 2 * 3600 * 1000;
  const log = [
    `${fmtLocalTs(baseTs - 20 * 3600 * 1000)} INF [desktop] start version=v2.0.50 pid=100 takingOver=false quietHidden=false`,
    `${fmtLocalTs(baseTs - 10 * 60 * 1000)} INF [desktop] start version=v2.1.0 pid=200 takingOver=false quietHidden=false`,
    `${fmtLocalTs(baseTs)} WRN [http] request.slow method=GET path=/api/v1/topics/11111111-2222-3333-4444-555555555555/worktrees status=200 dur=6.2s`,
    `${fmtLocalTs(baseTs + 1000)} WRN [http] request.slow method=GET path=/api/v1/topics/11111111-2222-3333-4444-555555555555/worktrees status=499 dur=1m2.3s`,
    `${fmtLocalTs(baseTs + 2000)} WRN [http] request.slow method=GET path=/api/v1/secret/99999999-aaaa-bbbb-cccc-dddddddddddd?token=TOPSECRET status=200 dur=9.1s`,
    `${fmtLocalTs(baseTs + 3000)} WRN [http] request.slow method=GET path=/api/v1/search?q=supersecret status=200 dur=5400ms`,
  ].join("\n");

  const parsed = parseServerLogText(log, matcher, { now: NOW });
  assert.equal(parsed.latestVersion, "v2.1.0");
  assert.equal(parsed.events.length, 2);
  assert.equal(parsed.cancelledCount, 1);
  assert.equal(parsed.unmatchedCount, 1);
  assert.equal(parsed.events[0].route, "GET /api/v1/topics/{id}/worktrees");
  assert.equal(parsed.events[0].durMs, 6200);
  assert.equal(parsed.events[1].route, "GET /api/v1/search");
  assert.equal(parsed.events[1].durMs, 5400);
  const serialized = JSON.stringify(parsed);
  assert.doesNotMatch(serialized, /11111111|99999999|TOPSECRET|supersecret|\/secret\//);
});

test("runtime-slow swap-test: burst, cross-route congestion, 24h sustained, and anti-noise counterexamples", () => {
  const routes = extractHttpRoutes(`
    mux.HandleFunc("GET /api/v1/search", h1)
    mux.HandleFunc("GET /api/v1/works", h2)
    mux.HandleFunc("GET /api/v1/plugins", h3)
    mux.HandleFunc("GET /api/v1/friends", h4)
    mux.HandleFunc("GET /api/v1/storage", h5)
  `);
  const matcher = compileRouteMatcher(routes);
  const line = (ts, pathStr, status = 200, dur = "6.5s") =>
    `${fmtLocalTs(ts)} WRN [http] request.slow method=GET path=${pathStr} status=${status} dur=${dur}`;

  // Counterexample 1: fewer than 5 non-499 slow requests in 5m stays silent.
  const quiet = parseServerLogText(
    [0, 1000, 2000, 3000].map((d) => line(NOW - 60000 + d, "/api/v1/search")).join("\n"),
    matcher, { now: NOW },
  );
  assert.equal(evaluateRuntimeSlow(quiet), null);

  // Counterexample 2: pure 499 burst never triggers.
  const only499 = parseServerLogText(
    [0, 1, 2, 3, 4, 5, 6].map((i) => line(NOW - 60000 + i * 1000, "/api/v1/search", 499, "12s")).join("\n"),
    matcher, { now: NOW },
  );
  assert.equal(evaluateRuntimeSlow(only499), null);

  // Swap-Test 1: 5m cross-route congestion across >=3 non-hardcoded routes with >=10 total hits.
  const congLines = [
    line(NOW - 22 * 3600 * 1000, "/api/v1/health-marker", 200, "1s"),
    ...Array.from({ length: 4 }, (_, i) => line(NOW - 120000 + i * 1000, "/api/v1/search")),
    ...Array.from({ length: 3 }, (_, i) => line(NOW - 110000 + i * 1000, "/api/v1/works")),
    ...Array.from({ length: 3 }, (_, i) => line(NOW - 100000 + i * 1000, "/api/v1/plugins")),
    line(NOW - 95000, "/api/v1/search", 499, "8s"),
  ];
  const congHit = evaluateRuntimeSlow(parseServerLogText(congLines.join("\n"), matcher, { now: NOW }));
  assert.ok(congHit);
  assert.ok(congHit.facts.triggers.includes("跨接口拥堵"));
  assert.match(congHit.evidence.join("\n"), /499 客户端取消 1 次/);
  assert.doesNotMatch(congHit.evidence.join("\n"), /日志覆盖仅/);

  // Swap-Test 2: 24h sustained (>=5 hits across >=2 distinct hours) without 5m burst.
  const sustainedLines = [
    line(NOW - 5 * 3600 * 1000, "/api/v1/friends"),
    line(NOW - 4 * 3600 * 1000, "/api/v1/friends"),
    line(NOW - 3 * 3600 * 1000, "/api/v1/friends"),
    line(NOW - 2 * 3600 * 1000, "/api/v1/friends"),
    line(NOW - 1 * 3600 * 1000, "/api/v1/friends", 200, "15s"),
  ];
  const susHit = evaluateRuntimeSlow(parseServerLogText(sustainedLines.join("\n"), matcher, { now: NOW }));
  assert.ok(susHit);
  assert.deepEqual(susHit.facts.triggers, ["24h持续"]);
  assert.match(susHit.evidence.join("\n"), /日志覆盖仅/);
});

test("runtime-slow outranks bench/ci/stale inside layer 1 and supports cooldown deterioration", () => {
  const runtimeSlow = {
    reason: "近 24h 检测到服务端慢请求（5m爆发，共 6 次，峰值 8.0s）",
    evidence: ["GET /api/v1/search: 6 次（中位 6.5s / 最大 8.0s）"],
    facts: { totalSlow: 6, maxDurMs: 8000, hitRouteCount: 1, topRoutes: ["GET /api/v1/search"], triggers: ["5m爆发"] },
  };
  const base = {
    head: "abc1234",
    files: new Map([["a.go", { loc: 500 }]]),
    ratchet: { limits: { fileBuffer: 50 }, files: { "a.go": 450 } },
    churn: new Map([["a.go", { fixCount: 5, reworkCount: 2, totalCount: 8 }]]),
    result: { violations: [], improvements: [] },
    benchHistory: [{ memRegressions: [{ key: "ListTopics300", deltaPct: 30, baseBytes: 1, curBytes: 2, ratio: 2 }] }],
    benchMeta: { status: "missing" },
    now: NOW, cooldown: 7 * 86400000,
  };
  const first = evaluateRsiProbe({ ...base, runtimeSlow });
  assert.equal(first.report.candidate.kind, "runtime-slow");

  // Unchanged during cooldown falls through to bench-mem-regression.
  const cooled = evaluateRsiProbe({ ...base, runtimeSlow, state: first.nextState });
  assert.equal(cooled.report.candidate.kind, "bench-mem-regression");

  // New top route reopens runtime-slow during cooldown.
  const newRoute = {
    ...runtimeSlow,
    facts: { ...runtimeSlow.facts, topRoutes: ["GET /api/v1/search", "GET /api/v1/works"] },
  };
  assert.equal(evaluateRsiProbe({ ...base, runtimeSlow: newRoute, state: first.nextState }).report.candidate.kind, "runtime-slow");

  // Count climb reopens runtime-slow during cooldown.
  const moreHits = { ...runtimeSlow, facts: { ...runtimeSlow.facts, totalSlow: 12 } };
  assert.equal(evaluateRsiProbe({ ...base, runtimeSlow: moreHits, state: first.nextState }).report.candidate.kind, "runtime-slow");

  // Max duration jump reopens runtime-slow during cooldown.
  const slowerMax = { ...runtimeSlow, facts: { ...runtimeSlow.facts, maxDurMs: 15000 } };
  assert.equal(evaluateRsiProbe({ ...base, runtimeSlow: slowerMax, state: first.nextState }).report.candidate.kind, "runtime-slow");
});

test("CLI: --server-log reads rotated logs, hides unmatched paths/secrets, and --state-out keeps --state untouched", t => {
  const { cwd, commit } = repo(t);
  const dir = path.join(cwd, "scripts/health");
  const srv = path.join(cwd, "internal/server");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(srv, { recursive: true });
  for (const file of ["check.mjs", "collect.mjs", "review_warn.mjs", "analyzer.mjs", "ts_scan.mjs", "rsi_probe.mjs", "churn.mjs", "scan.go"]) {
    fs.copyFileSync(new URL(file, import.meta.url), path.join(dir, file));
  }
  fs.writeFileSync(path.join(cwd, "go.mod"), "module example.com/test\n\ngo 1.22\n");
  fs.writeFileSync(path.join(srv, "routes.go"), `package server\nfunc r() { _ = "GET /api/v1/topics/{id}/worktrees" }\n`);
  fs.writeFileSync(path.join(dir, "ratchet.json"), JSON.stringify(buildInitialRatchet(scanWorkspace(cwd))));
  commit("initial");

  const logPath = path.join(cwd, "server.log");
  const now = Date.now();
  const hit = (offsetMs, p = "/api/v1/topics/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/worktrees?secret=LEAKME") =>
    `${fmtLocalTs(now - offsetMs)} WRN [http] request.slow method=GET path=${p} status=200 dur=7.1s`;
  // Put 3 hits in rotated .1 backup and 3 in active log => 6 total in 5m window.
  fs.writeFileSync(`${logPath}.1`, [hit(180000), hit(170000), hit(160000)].join("\n") + "\n");
  fs.writeFileSync(logPath, [
    `${fmtLocalTs(now - 200000)} INF [desktop] start version=v2.1.0 pid=123 takingOver=false quietHidden=false`,
    hit(150000), hit(140000), hit(130000),
    hit(120000, "/api/v1/private/99999999-0000-1111-2222-333333333333?token=MYSECRET"),
  ].join("\n") + "\n");

  const stateIn = path.join(cwd, "state-in.json");
  const stateOut = path.join(cwd, "out", "state-out.json");
  fs.writeFileSync(stateIn, JSON.stringify({ schemaVersion: 2, reported: {} }));

  const res = spawnSync(process.execPath, [
    "scripts/health/check.mjs", "--rsi-probe",
    "--server-log", logPath, "--state", stateIn, "--state-out", stateOut,
  ], { cwd, windowsHide: true, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stdout + res.stderr, /aaaaaaaa|99999999|LEAKME|MYSECRET|\/private\//);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.candidate.kind, "runtime-slow");
  assert.match(parsed.candidate.evidence.join("\n"), /GET \/api\/v1\/topics\/\{id\}\/worktrees: 6 次/);
  assert.match(parsed.candidate.evidence.join("\n"), /v2\.1\.0/);
  // Original --state is completely untouched while --state-out receives the updated state.
  assert.deepEqual(JSON.parse(fs.readFileSync(stateIn, "utf8")).reported, {});
  const savedOut = JSON.parse(fs.readFileSync(stateOut, "utf8"));
  assert.equal(Object.keys(savedOut.reported).length, 1);

  // Missing --server-log fails cleanly without leaking content.
  const bad = spawnSync(process.execPath, [
    "scripts/health/check.mjs", "--rsi-probe", "--server-log", path.join(cwd, "missing.log"),
  ], { cwd, windowsHide: true, encoding: "utf8" });
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /Invalid --server-log/);
});

test("runtime-slow rejects spoofed start/slow headers in error bodies and handles truncated tails + 150k events", t => {
  const routes = extractHttpRoutes(`mux.HandleFunc("GET /api/v1/search", h1)`);
  const matcher = compileRouteMatcher(routes);
  const ts = fmtLocalTs(NOW - 60000);
  const spoofedLog = [
    `${ts} INF [desktop] start version=v2.1.0 pid=100 takingOver=false quietHidden=false`,
    `${ts} ERR [http] request.5xx method=GET path=/api/v1/search status=500 dur=500ms err="[desktop] start version=PRIVATE_MARKER"`,
    `${ts} ERR [http] request.5xx method=GET path=/api/v1/search status=500 dur=500ms err="WRN [http] request.slow method=GET path=/api/v1/search status=200 dur=9.9s"`,
    `${ts} INF [http] request.slow method=GET path=/api/v1/search status=200 dur=9.9s`,
    ...Array.from({ length: 5 }, (_, i) =>
      `${fmtLocalTs(NOW - 50000 + i * 1000)} WRN [http] request.slow method=GET path=/api/v1/search status=200 dur=6.0s`),
  ].join("\n");

  const parsed = parseServerLogText(spoofedLog, matcher, { now: NOW });
  assert.equal(parsed.latestVersion, "v2.1.0");
  assert.equal(parsed.events.length, 5);
  const hit = evaluateRuntimeSlow(parsed);
  assert.ok(hit);
  assert.equal(hit.facts.runningVersion, "v2.1.0");
  assert.doesNotMatch(JSON.stringify(hit), /PRIVATE_MARKER|9\.9s/);

  // Truncated tail with no newline must discard the incomplete fragment and return "".
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-tail-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const longFile = path.join(tmpDir, "no-nl.log");
  fs.writeFileSync(longFile, `${ts} WRN [http] request.slow method=GET path=/api/v1/search status=200 dur=7.0s`);
  assert.equal(readServerLogFiles(longFile, 32), "");

  // Large sample (>=150k events) must not overflow the call stack.
  const largeEvents = Array.from({ length: 150000 }, (_, i) => ({
    ts: NOW - 60000 + (i % 1000),
    route: "GET /api/v1/search",
    status: 200,
    durMs: i === 123456 ? 19500 : 5500,
  }));
  const largeHit = evaluateRuntimeSlow({
    events: largeEvents,
    minTs: NOW - 24 * 3600 * 1000,
    maxTs: NOW,
    cancelledCount: 0,
    latestVersion: "v2.1.0",
  });
  assert.ok(largeHit);
  assert.equal(largeHit.facts.totalSlow, 150000);
  assert.equal(largeHit.facts.maxDurMs, 19500);
});
