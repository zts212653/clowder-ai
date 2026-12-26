import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { buildInitialRatchet, evaluateRatchet, scanWorkspace } from "./check.mjs";
import {
  benchLagFromGit, collectRecentFixChurn, compactReport, compileRouteMatcher,
  evaluateRsiProbe, evaluateRuntimeSlow, monitorStaleReasons, parseGoDurationMs,
  parseServerLogText, readServerLogFiles,
} from "./rsi_probe.mjs";
import { extractHttpRoutes, isNonTestSource } from "./analyzer.mjs";
import { isFixCommitSubject, summarizeConservedWindow, summarizeRecentChurn } from "./churn.mjs";
import { HEALTH_PROBE_SCRIPTS, makeTempRepo } from "./test_helpers.mjs";

const row = { runId: 50610216706, goSec: 171, webSec: 0, totalSec: 171, at: new Date().toISOString() };
const cache = { "354fa070edc45f80ec1326de966d2dee8da156f6": row };
const NOW = 1798100000000;
const DAY = 86400000;
const fp = (kind, key) => createHash("sha256").update(`${kind}:${key}`).digest("hex").slice(0, 20);
const probe = (input) => evaluateRsiProbe({
  head: "abc1234", files: new Map(), ratchet: { limits: { fileBuffer: 50 }, files: {} },
  churn: new Map(), result: { violations: [], improvements: [] }, ...input,
});
const cooledProbe = (input) => probe({ now: NOW, cooldown: 7 * DAY, ...input });
const oneFile = (loc, base, fixCount, reworkCount = 2, totalCount = 20) => ({
  files: new Map([["a.go", { loc }]]),
  ratchet: { limits: { fileBuffer: 50 }, files: { "a.go": base } },
  churn: new Map([["a.go", { fixCount, reworkCount, totalCount }]]),
});
const fmtLocalTs = (ms) => {
  const d = new Date(ms), p = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
};

test("priority, remaining hits and UTF-8 budget", () => {
  const input = {
    cache, files: new Map([["a.go", { loc: 940 }], ["b.go", { loc: 250 }]]),
    ratchet: { limits: { fileBuffer: 50 }, files: { "a.go": 900 } },
    churn: new Map([["b.go", 3]]),
    result: { violations: [{ rule: "test", target: "x.go", message: "证据🐾".repeat(3000) }], improvements: ["a.go"] },
  };
  const check = (kind, count) => {
    const res = probe(input);
    assert.ok(res, `expected candidate ${kind}`);
    assert.equal(res.report.candidate.kind, kind);
    assert.equal(res.report.runnerUpCount, count);
    return res.report;
  };
  check("ratchet-violation", 3);
  input.cache = {};
  const text = compactReport(check("ratchet-violation", 2), 512);
  assert.ok(Buffer.byteLength(text) <= 512 && JSON.parse(text).candidate.evidence[0].startsWith("证据"));
  input.result.violations = [];
  input.cache = { x: row };
  check("collection-integrity", 2);
  input.cache = {};
  check("rework-hotspot", 1);
  input.churn = new Map();
  check("ratchet-tighten", 0);
  input.result.improvements = [];
  assert.equal(probe(input), null);
});

test("non-exempt static full files stay silent; enough fixes or short-term rewrites wake rework-hotspot", () => {
  for (const limits of [{}, { newFileMaxLoc: 600 }]) {
    const limit = limits.newFileMaxLoc ?? 800;
    const files = new Map([["style.css", { loc: limit }], ["over.go", { loc: limit + 1 }], ["safe.go", { loc: limit - 16 }], ["edge.go", { loc: limit - 15 }]]);
    assert.equal(probe({ ratchet: { files: {}, limits }, maxHeadroom: 15, files }), null);
  }
  const noisy = probe({
    maxHeadroom: 15, files: new Map([["web/src/lib/desktopBridge.ts", { loc: 800 }]]),
    churn: new Map([["web/src/lib/desktopBridge.ts", { fixCount: 3, reworkCount: 1, totalCount: 9 }]]),
  });
  assert.equal(noisy.report.candidate.kind, "rework-hotspot");
  assert.equal(noisy.report.candidate.path, "web/src/lib/desktopBridge.ts");
  // Title-free short-term rewrites (fixCount=0, reworkCount>=2) also trigger rework-hotspot.
  const rewriteHit = probe({
    files: new Map([["internal/server/evolution.go", { loc: 320 }]]),
    churn: new Map([["internal/server/evolution.go", { fixCount: 0, reworkCount: 2, totalCount: 4 }]]),
  });
  assert.equal(rewriteHit.report.candidate.kind, "rework-hotspot");
  assert.match(rewriteHit.report.candidate.reason, /反复重写/);
  const tie = probe({
    files: new Map([["a.go", { loc: 940 }], ["b.go", { loc: 940 }]]),
    ratchet: { limits: { fileBuffer: 50 }, files: { "a.go": 900, "b.go": 900 } },
    churn: new Map([["a.go", { fixCount: 3, reworkCount: 1, totalCount: 6 }], ["b.go", { fixCount: 4, reworkCount: 2, totalCount: 9 }]]),
  }).report;
  assert.equal(tie.candidate.path, "b.go");
});

test("same-file signals merge into one candidate with combined evidence and no duplicate runner-up", () => {
  const file = "internal/friends/groups_manager.go";
  const merged = probe({
    files: new Map([[file, { loc: 797 }]]),
    ratchet: { limits: { fileBuffer: 50 }, files: { [file]: 720 } },
    churn: new Map([[file, { fixCount: 5, reworkCount: 2, totalCount: 12 }]]),
    hotspots: new Set([file]),
  }).report;
  assert.equal(merged.candidate.kind, "rework-hotspot");
  assert.equal(merged.candidate.path, file);
  assert.ok(merged.candidate.evidence.length >= 2 && merged.candidate.evidence.join(" ").includes("返修 2 次"));
  assert.equal(merged.runnerUpCount, 0);
});

test("hard violation outranks regression, monitor staleness and rework regardless of input order", () => {
  const report = probe({
    ...oneFile(795, 760, 5, 2, 8),
    result: { violations: [{ rule: "legacy-file-growth", target: "a.go", message: "膨胀" }], improvements: ["x"] },
    benchHistory: [{ memRegressions: [{ key: "ListTopics300", deltaPct: 30, baseBytes: 1, curBytes: 2, ratio: 2 }] }],
    benchMeta: { status: "missing" }, ciMeta: { empty: true }, hotspots: new Set(["a.go"]),
  }).report;
  assert.equal(report.candidate.kind, "ratchet-violation");
});

test("monitor staleness signals missing/corrupt/empty/old data and commit lag, but not a 4-commit lag", () => {
  const sample = (lag, days = 0) => ({ status: "ok", samples: [{ domain: "Go", record: { ts: (NOW - days * DAY) / 1000 }, lag }] });
  assert.deepEqual(monitorStaleReasons({ now: NOW }), []);
  for (const [input, re] of [
    [{ benchMeta: { status: "missing" } }, /缺失/],
    [{ benchMeta: { status: "unparsable" } }, /无法解析/],
    [{ benchMeta: { status: "empty" } }, /为空/],
    [{ benchMeta: sample(0, 9) }, /过旧/],
    [{ ciMeta: { empty: false, latestAt: NOW - 9 * DAY } }, /CI 样本过旧/],
    [{ benchMeta: sample(9) }, /落后当前 HEAD 9 个提交/],
    [{ ciMeta: { empty: true } }, /为空/],
    [{ missingL1: ["ci-cache", "server-log"] }, /缺少 L1 数据源 --ci-cache/],
  ]) assert.match(monitorStaleReasons({ now: NOW, ...input })[0], re);
  assert.deepEqual(monitorStaleReasons({ now: NOW, benchMeta: sample(4) }), []);
  assert.deepEqual(monitorStaleReasons({ now: NOW, ciMeta: { empty: false, latestAt: NOW - 1000 } }), []);
  const ciMeta = { latestAt: NOW - 9 * DAY };
  const stale = cooledProbe({ ciMeta });
  assert.equal(cooledProbe({ ciMeta, state: stale.nextState, now: NOW + DAY }), null);
  assert.equal(cooledProbe({ ciMeta: { latestAt: 0 } }).report.candidate.kind, "monitor-stale");
  const bad = { ...row, at: new Date(NOW - 1000).toISOString() };
  const st = cooledProbe({ cache: { bad } }).nextState;
  assert.equal(cooledProbe({ cache: { bad, good: { ...row, runId: row.runId + 1, webSec: 10, at: new Date(NOW).toISOString() } }, state: st }), null);
});

test("cooldown skips a cooled top candidate and falls through to the next reportable item", () => {
  const base = {
    files: new Map([["a.go", { loc: 946 }], ["b.go", { loc: 940 }]]),
    ratchet: { limits: { fileBuffer: 50 }, files: { "a.go": 900, "b.go": 900 } },
    churn: new Map([["a.go", { fixCount: 6, reworkCount: 4, totalCount: 20 }], ["b.go", { fixCount: 4, reworkCount: 2, totalCount: 12 }]]),
  };
  const first = cooledProbe({ ...base, state: {} });
  assert.equal(first.report.candidate.path, "a.go");
  assert.equal(first.report.runnerUpCount, 1);
  const second = cooledProbe({ ...base, state: first.nextState });
  assert.equal(second.report.candidate.path, "b.go");
  assert.equal(second.report.runnerUpCount, 0);
  assert.equal(second.nextState.reported[fp("rework-hotspot", "a.go")].at, NOW);
  assert.equal(second.nextState.reported[fp("rework-hotspot", "b.go")].at, NOW);
  assert.equal(cooledProbe({ ...base, state: second.nextState }), null);
  const worse = cooledProbe({
    ...base, state: second.nextState,
    churn: new Map([["a.go", { fixCount: 6, reworkCount: 5, totalCount: 20 }], ["b.go", { fixCount: 4, reworkCount: 2, totalCount: 12 }]]),
  });
  assert.equal(worse.report.candidate.path, "a.go");
  assert.equal(worse.nextState.reported[fp("rework-hotspot", "a.go")].facts.reworkCount, 5);
});

test("monitor-stale outranks rework-hotspot and tracks a new stale reason", () => {
  const base = oneFile(500, 450, 6);
  const stale = cooledProbe({ ...base, state: {}, benchMeta: { status: "missing" } });
  assert.equal(stale.report.candidate.kind, "monitor-stale");
  assert.match(stale.report.candidate.reason, /不能当作健康结论/);
  assert.equal(stale.report.runnerUpCount, 1);
  assert.equal(cooledProbe({ ...base, state: stale.nextState, benchMeta: { status: "missing" } }).report.candidate.kind, "rework-hotspot");
  const reopened = cooledProbe({ ...base, state: stale.nextState, benchMeta: { status: "unparsable" } });
  assert.equal(reopened.report.candidate.kind, "monitor-stale");
  assert.ok(reopened.nextState.reported[fp("monitor-stale", "monitor")].facts.reasons.includes("bench:unparsable"));
});

test("v1 bare-number state is tolerated and bench deterioration (incl. non-leading) reopens cooldown", () => {
  const legacy = { reported: { [fp("rework-hotspot", "a.go")]: NOW - 1000 } };
  assert.equal(probe({ ...oneFile(400, 350, 3, 1, 9), state: legacy, cooldown: DAY, now: NOW }), null);
  const v2 = {
    schemaVersion: 2, reported: {
      [fp("bench-mem-regression", "bench-mem:ListTopics300")]: {
        at: NOW - 1000, kind: "bench-mem-regression", key: "bench-mem:ListTopics300", facts: { keys: ["ListTopics300"], deltaPct: 12 },
      },
    },
  };
  const mkHist = (d0, d1) => [{ memRegressions: [d0, ...(d1 === undefined ? [] : [d1])].map((deltaPct, i) => ({
    key: ["ListTopics300", "ListMessages"][i], baseBytes: 100, curBytes: 100 + deltaPct, ratio: 1 + deltaPct / 100, deltaPct,
  })) }];
  const worse = probe({ benchHistory: mkHist(30), state: v2, cooldown: DAY, now: NOW });
  assert.equal(worse.report.candidate.kind, "bench-mem-regression");
  assert.equal(worse.nextState.reported[fp("bench-mem-regression", "bench-mem:ListTopics300")].facts.deltaPct, 30);
  assert.equal(probe({ benchHistory: mkHist(12), state: v2, cooldown: DAY, now: NOW }), null);
  const st2 = cooledProbe({ benchHistory: mkHist(40, 12) }).nextState;
  assert.equal(cooledProbe({ benchHistory: mkHist(40, 12), state: st2 }), null);
  assert.equal(cooledProbe({ benchHistory: mkHist(40, 22), state: st2 }).report.candidate.kind, "bench-mem-regression");
});

test("churn.mjs: rename/delete, 20-commit rework, wiring noise filter, title-free rewrites, and conserved window", () => {
  assert.deepEqual([isFixCommitSubject("fix(core): x"), isFixCommitSubject("修复好友同步"), isFixCommitSubject("feat: x")], [true, true, false]);
  const summary = summarizeRecentChurn([
    { subject: "fix: init", files: [["old.go", "old.go"]] },
    { subject: "refactor: rename", files: [["old.go", "new.go"]] },
    { subject: "fix(core): follow up", files: [["new.go", "new.go"]] },
    { subject: "chore: drop", files: [["gone.go", null]] },
  ]);
  assert.deepEqual(summary.get("new.go"), { fixCount: 2, totalCount: 3, reworkCount: 1 });
  assert.equal(summary.has("old.go") || summary.has("gone.go"), false);

  const change = (from, to) => ({ subject: "fix: edit", files: [[from, to]] });
  for (const distance of [1, 20, 21]) {
    const s = summarizeRecentChurn([change("a.go", "a.go"), ...Array(distance - 1).fill({ subject: "docs: x", files: [] }), change("a.go", "b.go")]);
    assert.equal(s.get("b.go").reworkCount, distance <= 20 ? 1 : 0);
  }
  assert.deepEqual([...summarizeRecentChurn([change("a.go", "a.go"), change("a.go", null), change("a.go", "a.go")])], [["a.go", { fixCount: 1, totalCount: 1, reworkCount: 0 }]]);

  // Tiny wiring touches (<10 lines) are ignored; non-fix short-term rewrites (deleted >= 20) count as rework.
  const real = summarizeRecentChurn([
    { subject: "feat: build", files: [["internal/server/evo.go", "internal/server/evo.go", 200, 0], ["cmd/main.go", "cmd/main.go", 3, 1]] },
    { subject: "feat: rewrite 1", files: [["internal/server/evo.go", "internal/server/evo.go", 80, 45]] },
    { subject: "feat: rewrite 2", files: [["internal/server/evo.go", "internal/server/evo.go", 60, 30]] },
    { subject: "fix: wire 1", files: [["cmd/main.go", "cmd/main.go", 2, 1]] },
    { subject: "fix: wire 2", files: [["cmd/main.go", "cmd/main.go", 4, 2]] },
    { subject: "fix: wire 3", files: [["cmd/main.go", "cmd/main.go", 1, 3]] },
  ]);
  assert.deepEqual(real.get("internal/server/evo.go"), { fixCount: 0, totalCount: 3, reworkCount: 2 });
  assert.deepEqual(real.get("cmd/main.go"), { fixCount: 0, totalCount: 4, reworkCount: 0 });

  const cw = summarizeConservedWindow([
    { subject: "feat: 1", files: [["internal/a/x.go", "internal/a/x.go", 400, 0], ["internal/a/x_test.go", "internal/a/x_test.go", 900, 0]] },
    { subject: "feat: 2", files: [["internal/a/x.go", "internal/a/x.go", 100, 120]] },
  ], isNonTestSource);
  assert.deepEqual([cw.mass20, cw.winBizAdd, cw.winShortDel, cw.churnRate], [380, 500, 120, 24]);
});

test("conserved-spike surfaces mass20/churnRate/routes20 spikes, ignores tiny churn samples, and reopens on worsening", () => {
  assert.equal(cooledProbe({ conserved: { mass20: 1200, churnRate: 40, winBizAdd: 100, winShortDel: 40, routesDelta20: 2 } }), null);
  const hit = cooledProbe({ conserved: { mass20: 6500, churnRate: 18.5, winBizAdd: 500, winShortDel: 93, routesDelta20: 9 } });
  assert.equal(hit.report.candidate.kind, "conserved-spike");
  assert.match(hit.report.candidate.evidence.join("\n"), /mass20|\+6500/);
  assert.equal(cooledProbe({ conserved: { mass20: 6800, churnRate: 19, winBizAdd: 500, winShortDel: 95, routesDelta20: 9 }, state: hit.nextState, now: NOW + DAY }), null);
  assert.equal(cooledProbe({ conserved: { mass20: 7800, churnRate: 19, winBizAdd: 500, winShortDel: 95, routesDelta20: 9 }, state: hit.nextState, now: NOW + DAY }).report.candidate.kind, "conserved-spike");
});

test("first-parent fixes follow renames, exclude tests/removed/tiny-wiring, and capture title-free rewrites", (t) => {
  const ten = (pfx) => Array.from({ length: 12 }, (_, i) => `var ${pfx}${i} = ${i}\n`).join("");
  const repo = makeTempRepo(t, {
    "old.go": "package example\n" + ten("a"),
    "old_test.go": "package example\n" + ten("t"),
    "gone.go": "package example\n" + ten("g"),
    "wiring.go": "package example\nvar w = 1\n",
  }, { prefix: "rsi-", initGit: true, commitMsg: "fix: initial" });
  repo.git("mv", "old.go", "new.go");
  repo.write("ordinary.go", "package example\n" + ten("o"));
  repo.commit("refactor: rename");
  fs.appendFileSync(path.join(repo.dir, "new.go"), ten("b"));
  fs.appendFileSync(path.join(repo.dir, "wiring.go"), "var w2 = 2\n");
  repo.commit("fix(core): follow up");
  fs.unlinkSync(path.join(repo.dir, "gone.go"));
  repo.commit("chore: delete");
  const churn = collectRecentFixChurn(repo.dir);
  assert.equal(churn.get("new.go").fixCount, 2);
  assert.equal(churn.has("old_test.go") || churn.has("gone.go") || churn.has("wiring.go"), false);
  assert.equal(churn.get("ordinary.go"), undefined);
});

test("CLI: P0 missing L1 alerts monitor-stale, auto-discovers dist/health, supports none, and preserves cooldown/state", (t) => {
  const repo = makeTempRepo(t, {}, { prefix: "rsi-", initGit: true });
  const dir = repo.installScripts(HEALTH_PROBE_SCRIPTS);
  repo.commit("initial");
  const run = (status, ...args) => {
    const res = repo.runNode("scripts/health/check.mjs", ["--rsi-probe", ...args]);
    assert.equal(res.status, status, res.stderr);
    if (status !== 0) assert.equal(res.stdout, "");
    if (status === 2) assert.ok(res.stderr);
    return res.stdout;
  };
  run(2, "--ratchet-file", "missing.json");
  run(2, "--max-headroom", "-1");
  run(2, "--ratchet");
  fs.writeFileSync(path.join(dir, "ratchet.json"), JSON.stringify(buildInitialRatchet(scanWorkspace(repo.dir))));
  // Omitting all L1 inputs must report monitor-stale instead of silently exiting 1.
  const noL1 = JSON.parse(run(0));
  assert.equal(noL1.candidate.kind, "monitor-stale");
  assert.match(noL1.candidate.evidence.join("\n"), /--ci-cache[\s\S]*--bench-history[\s\S]*--server-log/);
  // Explicit `none` opts out cleanly.
  const noneL1 = ["--ci-cache", "none", "--bench-history", "none", "--server-log", "none"];
  run(1, ...noneL1);

  const bench = path.join(repo.dir, "bench.json");
  const fullHash = repo.git("rev-parse", "HEAD").trim();
  const record = { fullHash, ts: Math.floor(Date.now() / 1000), go: { ListTopics300: { ns: 123 } }, web: {} };
  const checkBench = (status, records = [record]) => {
    fs.writeFileSync(bench, JSON.stringify({ version: 1, records }));
    return run(status, "--bench-history", bench, "--ci-cache", "none", "--server-log", "none");
  };
  assert.match(checkBench(0), /Web/);
  record.web.bootDomNodes = 120;
  checkBench(1);
  // Auto-discovery picks up dist/health/{ci-cache,bench-history}.json without explicit flags.
  repo.write("dist/health/bench-history.json", JSON.stringify({ version: 1, records: [record] }));
  repo.write("dist/health/ci-cache.json", JSON.stringify({ ok: { ...row, webSec: 40, totalSec: 211 } }));
  run(1, "--server-log", "none");
  fs.rmSync(path.join(repo.dir, "dist"), { recursive: true, force: true });

  const nonCore = { ...record, go: { ClaudeParserLongReply: { ns: 120, bytes: 64 } } };
  assert.equal(JSON.parse(checkBench(0, [nonCore])).candidate.kind, "monitor-stale");
  checkBench(1, [record, nonCore]);
  record.ts = 0;
  assert.match(checkBench(0, [record, nonCore]), /monitor-stale/);
  assert.match(checkBench(0), /monitor-stale/);

  const args = ["--ci-cache", "ci.json", "--bench-history", "none", "--server-log", "none"], ci = path.join(repo.dir, "ci.json");
  run(2, ...args);
  for (const bad of [[], "oops", { abc: {} }, { abc: 42 }, { abc: { ...row, runId: 0 } }, { abc: { ...row, goSec: -1 } }, { abc: { ...row, webSec: "0" } }]) {
    fs.writeFileSync(ci, JSON.stringify(bad));
    run(2, ...args);
  }
  fs.writeFileSync(ci, JSON.stringify({ abc: { ...row, webSec: null } }));
  assert.equal(JSON.parse(run(0, ...args)).candidate.kind, "collection-integrity");
  const broken = repo.write("broken.json", '{"reported":[]}');
  run(2, ...args, "--state", broken);
  assert.equal(fs.readFileSync(broken, "utf8"), '{"reported":[]}');
  fs.writeFileSync(ci, JSON.stringify(cache));
  const before = fs.readdirSync(repo.dir);
  const output = run(0, ...args);
  assert.ok(Buffer.byteLength(output) <= 4096 && JSON.parse(output).candidate.kind === "collection-integrity");
  assert.deepEqual(fs.readdirSync(repo.dir), before);
  args.push("--state", "cache/state.json");
  assert.equal(run(0, ...args), output);
  run(1, ...args);
  assert.equal(run(0, ...args, "--cooldown-days", "0"), output);
  const saved = JSON.parse(fs.readFileSync(path.join(repo.dir, "cache/state.json"), "utf8"));
  assert.equal(saved.schemaVersion, 2);
  assert.ok(Object.values(saved.reported).every((v) => typeof v === "object" && typeof v.at === "number" && "facts" in v));
});

test("failed CI runs do not false-trigger collection-integrity and bench alerts on worst single-item memory regression", () => {
  const failedCache = {
    deadbeef: { runId: 9001, conclusion: "failure", failedJobs: ["go-test (ubuntu-latest)"], goSec: null, webSec: null, totalSec: null, at: "2026-12-23T01:00:00Z" },
    cafebabe: { runId: 9002, conclusion: "success", goSec: 120, webSec: 45, totalSec: 165, at: "2026-12-23T02:00:00Z" },
  };
  assert.equal(probe({ cache: failedCache }), null);
  const report = probe({
    cache: failedCache,
    benchHistory: [{ hash: "bbb2222", memIdx: 0.88, memWorstRatio: 1.3, memWorstKey: "ListTopics300", memRegressions: [{ key: "ListTopics300", ratio: 1.3, deltaPct: 30, baseBytes: 1e6, curBytes: 1.3e6, deltaBytes: 3e5 }] }],
  }).report;
  assert.equal(report.candidate.kind, "bench-mem-regression");
  assert.match(report.candidate.reason, /ListTopics300/);
  assert.match(report.candidate.evidence[0], /\+30\.0%/);
});

test("benchLagFromGit reports distance from latest bench hash to HEAD", (t) => {
  const repo = makeTempRepo(t, { "a.txt": "1\n" }, { prefix: "rsi-", initGit: true, commitMsg: "one" });
  const first = repo.git("rev-parse", "HEAD").trim();
  repo.write("a.txt", "2\n"); repo.commit("two");
  repo.write("a.txt", "3\n"); repo.commit("three");
  assert.equal(benchLagFromGit(repo.dir, [{ fullHash: first }]), 2);
  assert.equal(benchLagFromGit(repo.dir, []), null);
  assert.equal(benchLagFromGit(repo.dir, [{ fullHash: "deadbeef" }]), null);
});

test("one file produces one alert even if several rules and churn apply", () => {
  const input = {
    files: new Map([["a.go", { loc: 820 }]]), churn: new Map([["a.go", 4]]), ratchet: { files: {}, limits: {} },
    result: { violations: ["growth", "complexity"].map((rule) => ({ rule, target: "a.go", message: rule })) },
  };
  const { report, nextState } = cooledProbe(input);
  assert.equal(report.runnerUpCount, 0);
  assert.equal(report.candidate.kind, "ratchet-violation");
  assert.deepEqual(report.candidate.evidence.slice(0, 2), ["growth", "complexity"]);
  assert.match(report.candidate.evidence[2], /4/);
  assert.equal(cooledProbe({ ...input, state: nextState }), null);
});

test("line-numbered function violations and file churn share one cooldown", (t) => {
  const file = "internal/engine/groups.go";
  const repo = makeTempRepo(t, { [file]: "package engine\n" }, { prefix: "rsi-", initGit: true, commitMsg: "initial" });
  const scan = scanWorkspace(repo.dir), ratchet = buildInitialRatchet(scan);
  scan.goFuncs.set("Large", { key: "Large", displayName: "Large", path: file, line: 38, loc: 1000 });
  const input = { result: evaluateRatchet(scan, ratchet), ratchet, files: new Map([[file, { loc: 795 }]]), churn: new Map([[file, 4]]) };
  const { report, nextState } = cooledProbe(input);
  assert.equal(report.candidate.path, `${file}:38`);
  assert.equal(report.runnerUpCount, 0);
  assert.match(report.candidate.evidence.join(" "), /修复 4 次/);
  assert.equal(cooledProbe({ ...input, state: nextState, now: NOW + DAY }), null);
});

test("ci-duration-regression triggers on sustained median bloat, ignores single spikes, and reopens on worsening", () => {
  const mkCache = (pairs) => Object.fromEntries(pairs.map(([goSec, webSec], i) => [
    `sha${i}`, { runId: 1000 + i, goSec, webSec, totalSec: goSec + webSec, conclusion: "success", at: new Date(NOW - (pairs.length - i) * 60000).toISOString() },
  ]));
  assert.equal(cooledProbe({ cache: mkCache([[85, 60], [90, 60], [260, 95], [88, 60], [92, 60]]) }), null);
  const slowCache = mkCache([[175, 80], [180, 80], [190, 85], [170, 78], [185, 82]]);
  const hit = cooledProbe({ cache: slowCache, missingL1: ["bench-history", "server-log"] });
  assert.equal(hit.report.candidate.kind, "ci-duration-regression");
  assert.match(hit.report.candidate.reason, /Go 180s/);
  assert.match(hit.report.candidate.evidence.join("\n"), /--bench-history.*--server-log/);
  assert.equal(cooledProbe({ cache: slowCache, state: hit.nextState, now: NOW + DAY }), null);
  const worseCache = mkCache([[200, 85], [205, 85], [210, 90], [198, 82], [202, 85]]);
  assert.equal(cooledProbe({ cache: worseCache, state: hit.nextState, now: NOW + DAY }).report.candidate.kind, "ci-duration-regression");

  // Odd-length fractional median (150.4s > 150s) must keep exact fractional value instead of rounding down to 150s.
  const fracHit = cooledProbe({ cache: mkCache([[150.4, 60], [150.4, 60], [150.4, 60]]) });
  assert.ok(fracHit);
  assert.equal(fracHit.report.candidate.kind, "ci-duration-regression");
  assert.match(fracHit.report.candidate.reason, /Go 150\.4s/);
});

test("runtime-slow parses Go durations and real request.slow lines with runningVersion", () => {
  for (const [raw, ms] of [["0", 0], ["5200ms", 5200], ["6.2s", 6200], ["1m2.3s", 62300], ["1h2m3s", 3723000], ["bad", null]]) {
    assert.equal(parseGoDurationMs(raw), ms);
  }
  const matcher = compileRouteMatcher(extractHttpRoutes(`
    mux.HandleFunc("GET /api/v1/topics/{id}/worktrees", h1)
    mux.HandleFunc("GET /api/v1/search", h2)
    mux.HandleFunc("GET /api/v1/works/{id}/versions/{ver}", h3)
  `));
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
  assert.deepEqual([parsed.events.length, parsed.cancelledCount, parsed.unmatchedCount], [2, 1, 1]);
  assert.deepEqual(parsed.events.map((e) => [e.route, e.durMs]), [["GET /api/v1/topics/{id}/worktrees", 6200], ["GET /api/v1/search", 5400]]);
  assert.doesNotMatch(JSON.stringify(parsed), /11111111|99999999|TOPSECRET|supersecret|\/secret\//);
});

test("runtime-slow swap-test: burst, cross-route congestion, 24h sustained, and anti-noise counterexamples", () => {
  const matcher = compileRouteMatcher(extractHttpRoutes(`
    mux.HandleFunc("GET /api/v1/search", h1)
    mux.HandleFunc("GET /api/v1/works", h2)
    mux.HandleFunc("GET /api/v1/plugins", h3)
    mux.HandleFunc("GET /api/v1/friends", h4)
    mux.HandleFunc("GET /api/v1/storage", h5)
  `));
  const line = (ts, p, status = 200, dur = "6.5s") => `${fmtLocalTs(ts)} WRN [http] request.slow method=GET path=${p} status=${status} dur=${dur}`;
  const evalLines = (lines) => evaluateRuntimeSlow(parseServerLogText(lines.join("\n"), matcher, { now: NOW }));

  assert.equal(evalLines([0, 1, 2, 3].map((i) => line(NOW - 60000 + i * 1000, "/api/v1/search"))), null);
  assert.equal(evalLines([0, 1, 2, 3, 4, 5, 6].map((i) => line(NOW - 60000 + i * 1000, "/api/v1/search", 499, "12s"))), null);

  const congHit = evalLines([
    line(NOW - 22 * 3600 * 1000, "/api/v1/health-marker", 200, "1s"),
    ...Array.from({ length: 4 }, (_, i) => line(NOW - 120000 + i * 1000, "/api/v1/search")),
    ...Array.from({ length: 3 }, (_, i) => line(NOW - 110000 + i * 1000, "/api/v1/works")),
    ...Array.from({ length: 3 }, (_, i) => line(NOW - 100000 + i * 1000, "/api/v1/plugins")),
    line(NOW - 95000, "/api/v1/search", 499, "8s"),
  ]);
  assert.ok(congHit?.facts.triggers.includes("跨接口拥堵"));
  assert.match(congHit.evidence.join("\n"), /499 客户端取消 1 次/);
  assert.doesNotMatch(congHit.evidence.join("\n"), /日志覆盖仅/);

  const susHit = evalLines([5, 4, 3, 2, 1].map((h) => line(NOW - h * 3600 * 1000, "/api/v1/friends", 200, h === 1 ? "15s" : "6.5s")));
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
    ...oneFile(500, 450, 5, 2, 8),
    benchHistory: [{ memRegressions: [{ key: "ListTopics300", deltaPct: 30, baseBytes: 1, curBytes: 2, ratio: 2 }] }],
    benchMeta: { status: "missing" },
  };
  const first = cooledProbe({ ...base, runtimeSlow });
  assert.equal(first.report.candidate.kind, "runtime-slow");
  assert.equal(cooledProbe({ ...base, runtimeSlow, state: first.nextState }).report.candidate.kind, "bench-mem-regression");
  for (const patch of [{ topRoutes: ["GET /api/v1/search", "GET /api/v1/works"] }, { totalSlow: 12 }, { maxDurMs: 15000 }]) {
    const res = cooledProbe({ ...base, runtimeSlow: { ...runtimeSlow, facts: { ...runtimeSlow.facts, ...patch } }, state: first.nextState });
    assert.equal(res.report.candidate.kind, "runtime-slow");
  }
});

test("CLI: --server-log reads rotated logs, hides unmatched paths/secrets, and --state-out keeps --state untouched", (t) => {
  const repo = makeTempRepo(t, {
    "go.mod": "module example.com/test\n\ngo 1.22\n",
    "internal/server/routes.go": 'package server\nfunc r() { _ = "GET /api/v1/topics/{id}/worktrees" }\n',
  }, { prefix: "rsi-", initGit: true });
  const dir = repo.installScripts(HEALTH_PROBE_SCRIPTS);
  fs.writeFileSync(path.join(dir, "ratchet.json"), JSON.stringify(buildInitialRatchet(scanWorkspace(repo.dir))));
  repo.commit("initial");

  const logPath = path.join(repo.dir, "server.log"), now = Date.now();
  const hit = (offsetMs, p = "/api/v1/topics/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/worktrees?secret=LEAKME") =>
    `${fmtLocalTs(now - offsetMs)} WRN [http] request.slow method=GET path=${p} status=200 dur=7.1s`;
  fs.writeFileSync(`${logPath}.1`, [180000, 170000, 160000].map((d) => hit(d)).join("\n") + "\n");
  fs.writeFileSync(logPath, [
    `${fmtLocalTs(now - 200000)} INF [desktop] start version=v2.1.0 pid=123 takingOver=false quietHidden=false`,
    hit(150000), hit(140000), hit(130000),
    hit(120000, "/api/v1/private/99999999-0000-1111-2222-333333333333?token=MYSECRET"),
  ].join("\n") + "\n");

  const stateIn = repo.write("state-in.json", JSON.stringify({ schemaVersion: 2, reported: {} }));
  const stateOut = path.join(repo.dir, "out", "state-out.json");
  const res = repo.runNode("scripts/health/check.mjs", ["--rsi-probe", "--server-log", logPath, "--state", stateIn, "--state-out", stateOut]);
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stdout + res.stderr, /aaaaaaaa|99999999|LEAKME|MYSECRET|\/private\//);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.candidate.kind, "runtime-slow");
  assert.match(parsed.candidate.evidence.join("\n"), /GET \/api\/v1\/topics\/\{id\}\/worktrees: 6 次/);
  assert.match(parsed.candidate.evidence.join("\n"), /v2\.1\.0/);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateIn, "utf8")).reported, {});
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(stateOut, "utf8")).reported).length, 1);

  const bad = repo.runNode("scripts/health/check.mjs", ["--rsi-probe", "--server-log", path.join(repo.dir, "missing.log")]);
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /Invalid --server-log/);
});

test("runtime-slow rejects spoofed start/slow headers in error bodies and handles truncated tails + 150k events", (t) => {
  const matcher = compileRouteMatcher(extractHttpRoutes(`mux.HandleFunc("GET /api/v1/search", h1)`));
  const ts = fmtLocalTs(NOW - 60000);
  const parsed = parseServerLogText([
    `${ts} INF [desktop] start version=v2.1.0 pid=100 takingOver=false quietHidden=false`,
    `${ts} ERR [http] request.5xx method=GET path=/api/v1/search status=500 dur=500ms err="[desktop] start version=PRIVATE_MARKER"`,
    `${ts} ERR [http] request.5xx method=GET path=/api/v1/search status=500 dur=500ms err="WRN [http] request.slow method=GET path=/api/v1/search status=200 dur=9.9s"`,
    `${ts} INF [http] request.slow method=GET path=/api/v1/search status=200 dur=9.9s`,
    ...Array.from({ length: 5 }, (_, i) => `${fmtLocalTs(NOW - 50000 + i * 1000)} WRN [http] request.slow method=GET path=/api/v1/search status=200 dur=6.0s`),
  ].join("\n"), matcher, { now: NOW });
  assert.equal(parsed.latestVersion, "v2.1.0");
  assert.equal(parsed.events.length, 5);
  const hit = evaluateRuntimeSlow(parsed);
  assert.equal(hit.facts.runningVersion, "v2.1.0");
  assert.doesNotMatch(JSON.stringify(hit), /PRIVATE_MARKER|9\.9s/);

  const repo = makeTempRepo(t, { "no-nl.log": `${ts} WRN [http] request.slow method=GET path=/api/v1/search status=200 dur=7.0s` }, { prefix: "rsi-tail-" });
  assert.equal(readServerLogFiles(path.join(repo.dir, "no-nl.log"), 32), "");

  const largeHit = evaluateRuntimeSlow({
    events: Array.from({ length: 150000 }, (_, i) => ({ ts: NOW - 60000 + (i % 1000), route: "GET /api/v1/search", status: 200, durMs: i === 123456 ? 19500 : 5500 })),
    minTs: NOW - DAY, maxTs: NOW, cancelledCount: 0, latestVersion: "v2.1.0",
  });
  assert.equal(largeHit.facts.totalSlow, 150000);
  assert.equal(largeHit.facts.maxDurMs, 19500);
});
