#!/usr/bin/env node
/**
 * Clowder-L Anti-Rot & System Complexity Collector (zero third-party dependencies).
 * Scans first-parent commits on HEAD, tracks size/tests/CI, AI complexity, conserved quantities, and RSI summary.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseNodeArgs } from "node:util";
import {
  BOOT_DOCS, COMPLEXITY_BASE, DuplicationTracker, analyzeCouplingGraph, analyzeGoSources, analyzeSourceBuffer,
  analyzeWebImports, batchReadGitBlobs, classifyFile, computeComplexityIndex,
  countCodeDebtMarkers, countInnerFixCommits, countLines, countTestSkips, countTrackedModules, execGit, isAdrOrRulesDoc,
  isBizNonCss, isComplexityTracked, isDebtTracked, isNonTestSource, isTestFile, median, readJsonFile, subsystemOf, topModule, tryExecGit,
} from "./analyzer.mjs";
import { isBulkSyncCommitSubject, isFixCommitSubject, churnLogArgs, recentBusinessChurn } from "./churn.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const SITE_HEALTH_DIR = path.join(REPO_ROOT, "site/health");
export const SITE_HEALTH_JS_FILES = ["shared.js", "chart.js", "perf.js", "evo.js", "topology.js", "app.js"];

export function inlineHealthModules(siteDir = SITE_HEALTH_DIR) {
  const parts = SITE_HEALTH_JS_FILES.map((name) => {
    const src = fs.readFileSync(path.join(siteDir, name), "utf8");
    return src
      .replace(/^\s*import\s+[\s\S]*?\s+from\s+["']\.\/[^"']+["'];?\s*\n?/gm, "")
      .replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, "");
  });
  return `(() => {\n${parts.join("\n")}\n})();`;
}

function parseArgs(argv) {
  const s = { type: "string" }, b = { type: "boolean" };
  const { values: v } = parseNodeArgs({
    args: argv.slice(2),
    options: { out: s, "ci-cache": s, "bench-history": s, "skip-ci": b, inline: b, "ci-limit": s, repo: s, "since-commit": s },
  });
  const outDir = v.out ? path.resolve(v.out) : path.join(REPO_ROOT, "dist/health");
  return {
    outDir,
    ciCache: v["ci-cache"] ? path.resolve(v["ci-cache"]) : path.join(REPO_ROOT, "dist/health/ci-cache.json"),
    benchHistory: v["bench-history"] ? path.resolve(v["bench-history"]) : path.join(outDir, "bench-history.json"),
    skipCI: Boolean(v["skip-ci"]),
    ciLimit: parseInt(v["ci-limit"], 10) || 100,
    inline: Boolean(v.inline),
    repoSlug: v.repo || "zts212653/clowder-ai",
    sinceCommit: v["since-commit"] || "",
  };
}

export const CORE_BENCH_CPU_KEYS = [
  "BuildSummary3000Calls", "ACPParserLongReply", "HTTPListMessagesPageHeavyTools", "ListTopics300", "SearchFTS3000Messages",
];
export const CORE_BENCH_MEM_KEYS = [
  "BuildSummary3000Calls", "ACPParserLongReply", "HTTPListMessagesPageHeavyTools", "ListTopics300",
  "ListAttentionTopics300", "HTTPListTopics300", "HTTPInbox300", "SearchFTS3000Messages",
];
export const BENCH_MEM_REGRESSION_THRESHOLD = 1.1;

export const hasCoreGoMeasurement = (go) => CORE_BENCH_CPU_KEYS.some((k) => go?.[k]?.ns > 0) || CORE_BENCH_MEM_KEYS.some((k) => go?.[k]?.bytes > 0);
export const hasCoreWebMeasurement = (w) => Boolean(w && (w.streamScriptMs > 0 || w.bootDomNodes > 0 || w.streamHeapPeakMB > 0));
const geoMean2 = (vals) => (vals.length ? Number(Math.pow(vals.reduce((a, b) => a * b, 1), 1 / vals.length).toFixed(2)) : null);

export function loadNormalizedBenchHistory(filePath) {
  const raw = readJsonFile(filePath), list = Array.isArray(raw?.records) ? raw.records : [];
  if (!list.length) return [];
  const baseGo = list.find((r) => hasCoreGoMeasurement(r?.go))?.go || null;
  const baseWeb = list.find((r) => hasCoreWebMeasurement(r?.web))?.web || null;
  let carriedGo = null, carriedWeb = null;
  return list.map((rec) => {
    const go = rec.go && typeof rec.go === "object" ? rec.go : {}, web = rec.web && typeof rec.web === "object" ? rec.web : {};
    if (hasCoreGoMeasurement(go)) carriedGo = go;
    if (hasCoreWebMeasurement(web)) carriedWeb = web;
    const effGo = carriedGo || go, effWeb = carriedWeb || web;
    const perfRatios = [
      ...(baseGo ? CORE_BENCH_CPU_KEYS.filter((k) => effGo[k]?.ns > 0 && baseGo[k]?.ns > 0).map((k) => effGo[k].ns / baseGo[k].ns) : []),
      ...(baseWeb ? ["streamScriptMs", "bootDomNodes"].filter((k) => effWeb[k] > 0 && baseWeb[k] > 0).map((k) => effWeb[k] / baseWeb[k]) : []),
    ];
    const memEntries = [
      ...(baseGo ? CORE_BENCH_MEM_KEYS.filter((k) => effGo[k]?.bytes > 0 && baseGo[k]?.bytes > 0).map((k) => ({ key: k, ratio: effGo[k].bytes / baseGo[k].bytes, baseBytes: baseGo[k].bytes, curBytes: effGo[k].bytes, deltaBytes: effGo[k].bytes - baseGo[k].bytes })) : []),
      ...(baseWeb && effWeb.streamHeapPeakMB > 0 && baseWeb.streamHeapPeakMB > 0 ? [{ key: "web:streamHeapPeakMB", ratio: effWeb.streamHeapPeakMB / baseWeb.streamHeapPeakMB, baseBytes: Math.round(baseWeb.streamHeapPeakMB * 1048576), curBytes: Math.round(effWeb.streamHeapPeakMB * 1048576), deltaBytes: Math.round((effWeb.streamHeapPeakMB - baseWeb.streamHeapPeakMB) * 1048576) }] : []),
    ];
    const worstMem = memEntries.reduce((w, e) => (!w || e.ratio > w.ratio ? e : w), null);
    const memRegressions = memEntries.filter((e) => e.ratio > BENCH_MEM_REGRESSION_THRESHOLD)
      .sort((a, b) => b.ratio - a.ratio || a.key.localeCompare(b.key))
      .map((e) => ({ key: e.key, ratio: Number(e.ratio.toFixed(2)), deltaPct: Number(((e.ratio - 1) * 100).toFixed(1)), baseBytes: e.baseBytes, curBytes: e.curBytes, deltaBytes: e.deltaBytes }));
    return {
      hash: rec.hash || "", fullHash: rec.fullHash || rec.hash || "", tag: rec.tag || "", ts: Number(rec.ts) || 0, msg: rec.msg || "", env: rec.env || "",
      perfIdx: geoMean2(perfRatios), memIdx: geoMean2(memEntries.map((e) => e.ratio)),
      memWorstRatio: worstMem ? Number(worstMem.ratio.toFixed(2)) : null, memWorstKey: worstMem?.key ?? null,
      memWorstDeltaPct: worstMem ? Number(((worstMem.ratio - 1) * 100).toFixed(1)) : null, memRegressions, go, web,
    };
  });
}

const gitText = (args, cwd = REPO_ROOT) => execGit(cwd, args);
const tryGitText = (args, cwd = REPO_ROOT) => tryExecGit(cwd, args) ?? "";
function tryGhText(args) {
  try { return execFileSync("gh", args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 128 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }); }
  catch { return ""; }
}

const KNOWN_AUTHORS = {
  zhengdong: { id: "zhengdong", name: "政东", handle: "@liu-zhengdong", avatar: "https://github.com/liu-zhengdong.png?size=80", color: "#2383e2", initials: "政" },
  zefeng: { id: "zefeng", name: "泽丰", handle: "@whutzefengxie-ops", avatar: "https://github.com/whutzefengxie-ops.png?size=80", color: "#0f7b6c", initials: "泽" },
  codex: { id: "codex", name: "Codex RD", handle: "AI Agent", avatar: "", color: "#84259c", initials: "AI" },
};

function normAuthor(name, email) {
  const e = (email || "").toLowerCase(), n = (name || "").toLowerCase();
  if (e.includes("liuzhengdong") || e.includes("liu-zhengdong") || n.includes("liuzhengdong")) return "zhengdong";
  if (n.includes("tokenfelix") || e.includes("whutzefeng") || n.includes("whutzefeng")) return "zefeng";
  if (n.includes("codex") || e.includes("codex")) return "codex";
  return name || "unknown";
}

const countGoDeps = (hash) => tryGitText(["show", `${hash}:go.mod`]).split("\n").filter((ln) => /^\t\S+\s+v/.test(ln)).length;
function countWebDeps(hash) {
  try { const pkg = JSON.parse(tryGitText(["show", `${hash}:web/package.json`])); return Object.keys(pkg.dependencies || {}).length + Object.keys(pkg.devDependencies || {}).length; }
  catch { return 0; }
}
const sumGrepCounts = (out, filterFn = null) => out.split("\n").reduce((sum, ln) => {
  const idx = ln.lastIndexOf(":"), n = idx > 0 && (!filterFn || filterFn(ln.slice(0, idx))) ? parseInt(ln.slice(idx + 1), 10) : NaN;
  return Number.isNaN(n) ? sum : sum + n;
}, 0);
const countTests = (hash) => ({
  goTests: sumGrepCounts(tryGitText(["grep", "-c", "-E", "^func Test", hash, "--", "*_test.go"])),
  webTests: sumGrepCounts(tryGitText(["grep", "-c", "-E", "(^|[^a-zA-Z0-9_])(it|test)\\(", hash, "--", "web/tests/", "web/src/"]), (f) => f.includes(".test.") || f.includes(".spec.") || f.includes("/tests/")),
});

function countSnapshotDebtViaAnalyzer(hash, fileAnalysis) {
  let codeDebt = 0, testSkips = 0;
  for (const [p, info] of fileAnalysis.entries()) {
    if (!isDebtTracked(p)) continue;
    codeDebt += info.codeDebtCount || 0;
    testSkips += info.testSkipCount || 0;
  }
  const candOut = tryGitText([
    "grep", "-l", "-E", "TODO|FIXME|HACK|@ts-ignore|@ts-expect-error|eslint-disable|oxlint-disable|t\\.Skip",
    hash, "--", "internal/", "cmd/", "web/src/",
  ]);
  const extraSpecs = [], extraPaths = [];
  for (const line of candOut.split("\n")) {
    const idx = line.indexOf(":");
    const rel = (idx >= 0 ? line.slice(idx + 1) : line).trim();
    if (!rel || fileAnalysis.has(rel) || !isDebtTracked(rel) || !/\.(go|ts|tsx|mts|cts|js|jsx)$/.test(rel)) continue;
    extraSpecs.push(`${hash}:${rel}`);
    extraPaths.push(rel);
  }
  if (extraSpecs.length > 0) {
    const extraBlobs = batchReadGitBlobs(REPO_ROOT, extraSpecs);
    for (let i = 0; i < extraPaths.length; i++) {
      const buf = extraBlobs.get(extraSpecs[i]);
      if (!buf) continue;
      const txt = buf.toString("utf8");
      codeDebt += countCodeDebtMarkers(txt);
      if (isTestFile(extraPaths[i])) testSkips += countTestSkips(txt);
    }
  }
  return { codeDebt, testSkips, debt: codeDebt + testSkips };
}

const countOrNull = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const EMPTY_COUNTS = { passed: null, skipped: null, failed: null };
export function parseTestBudgetCounts(logText, mode) {
  const m = String(logText || "").match(new RegExp(`\\[test-budget-counts:${mode}\\]\\s+passed=(\\d+|null)\\s+skipped=(\\d+|null)\\s+failed=(\\d+|null)`));
  const v = (s) => (s === "null" ? null : Number(s));
  if (m) return { passed: v(m[1]), skipped: v(m[2]), failed: v(m[3]) };
  const w = mode === "web" ? String(logText || "").match(/\[web-tests\]\s+(\d+)\s+passed/) : null;
  return w ? { passed: Number(w[1]), skipped: null, failed: null } : EMPTY_COUNTS;
}
export const selectPublicProbeTargets = (candidates, compareFn, limit = 5) =>
  [...(candidates || [])].map((c) => ({ ...c, worse: false, last: -Infinity })).sort(compareFn).slice(0, limit).map((c) => {
    const m = String(c.path || "").match(/^(.*?):(\d+)$/);
    return { kind: c.kind, path: m ? m[1] : String(c.path || ""), line: m ? Number(m[2]) : 1, reason: c.reason, evidence: Array.isArray(c.evidence) ? c.evidence : [] };
  });

const CI_COUNT_KEYS = ["goPassed", "goSkipped", "goFailed", "webPassed", "webSkipped", "webFailed"];
export function normalizeCacheEntry(entry) {
  if (!entry || typeof entry !== "object") return entry;
  const goSec = typeof entry.goSec === "number" && entry.goSec > 0 ? entry.goSec : null;
  const webSec = typeof entry.webSec === "number" && entry.webSec > 0 ? entry.webSec : null;
  const conclusion = typeof entry.conclusion === "string" && entry.conclusion ? entry.conclusion : "success";
  const failedJobs = Array.isArray(entry.failedJobs) ? entry.failedJobs.filter(Boolean) : [];
  const counts = Object.fromEntries(CI_COUNT_KEYS.filter((k) => k in entry).map((k) => [k, countOrNull(entry[k])]));
  return {
    ...entry, ...counts, conclusion, ...(failedJobs.length ? { failedJobs } : {}),
    ...(entry.goRunSkipped ? { goRunSkipped: true } : {}), ...(entry.webRunSkipped ? { webRunSkipped: true } : {}),
    goSec, webSec, totalSec: goSec !== null && webSec !== null ? goSec + webSec : null,
  };
}

const CI_SKIPPED_CONCLUSIONS = new Set(["cancelled", "skipped"]);
const CI_FAILED_JOB_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);
export const JOB_SPECS = [
  { key: "go", base: "go-test", linuxJobRe: /^go-linux-shard\b/, anyJobRe: /^go-(?:linux|windows)-shard\b/, linuxRe: /Run Go tests \(Linux/i, anyRe: /Run Go tests/i },
  { key: "web", base: "web-test", linuxRe: /unit test web|Lint,\s*typecheck,\s*test|test-web|bundle budget/i, anyRe: /unit test web|Lint,\s*typecheck,\s*test|test-web|bundle budget|Run web tests/i },
];

const isLinuxJob = (name, spec) => name === `${spec.base} (ubuntu-latest)` || name === spec.base || (spec.linuxJobRe?.test(name) ?? false);
const CI_DUR_V2_SINCE = Date.parse("2026-12-26T15:30:00Z");
function stepDurationSec(step) {
  if (!step || step.conclusion === "skipped" || !step.started_at || !step.completed_at) return null;
  const startMs = Date.parse(step.started_at), endMs = Date.parse(step.completed_at);
  return Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? Math.max(1, Math.round((endMs - startMs) / 1000)) : null;
}

export function extractCIJobDurations(jobs) {
  const best = { go: { linux: null, fb: null, skipped: false }, web: { linux: null, fb: null, skipped: false } };
  const failedJobs = [];
  for (const j of Array.isArray(jobs) ? jobs : []) {
    const name = String(j?.name || "");
    if (CI_FAILED_JOB_CONCLUSIONS.has(j?.conclusion)) failedJobs.push(name || "unknown");
    if (!Array.isArray(j?.steps)) continue;
    for (const spec of JOB_SPECS) {
      const slot = best[spec.key], linux = isLinuxJob(name, spec);
      const any = linux || name.startsWith(`${spec.base} (`) || name.startsWith(`${spec.base}(`) || (spec.anyJobRe?.test(name) ?? false);
      if (!any) continue;
      const matched = j.steps.filter((s) => (linux ? spec.linuxRe : spec.anyRe).test(s.name || ""));
      if (!matched.length) continue;
      if (matched.every((s) => s.conclusion === "skipped")) slot.skipped = true;
      else {
        const secs = matched.map(stepDurationSec).filter((v) => v !== null);
        if (secs.length) { const k = linux ? "linux" : "fb"; slot[k] = (slot[k] || 0) + secs.reduce((a, b) => a + b, 0); }
      }
    }
  }
  const goSec = best.go.linux ?? best.go.fb, webSec = best.web.linux ?? best.web.fb;
  return {
    goSec, webSec, failedJobs: failedJobs.sort(),
    ...(goSec === null && best.go.skipped ? { goRunSkipped: true } : {}),
    ...(webSec === null && best.web.skipped ? { webRunSkipped: true } : {}),
  };
}

export async function extractCiCountsFromJobs(jobs, fetchJobLogFn, modes = ["go", "web"]) {
  const list = Array.isArray(jobs) ? jobs : [], out = {}, errors = [];
  for (const spec of JOB_SPECS) {
    if (!modes.includes(spec.key)) continue;
    const shards = spec.linuxJobRe ? list.filter((j) => spec.linuxJobRe.test(String(j?.name || ""))) : [];
    const cands = shards.length ? shards : list.filter((j) => isLinuxJob(String(j?.name || ""), spec));
    if (!cands.length) { errors.push(`missing ${spec.key} linux job`); continue; }
    const withStep = cands.map((job) => ({ job, step: (job?.steps || []).find((s) => spec.linuxRe.test(s?.name || "")) }));
    const ran = withStep.filter((x) => x.step && x.step.conclusion !== "skipped");
    if (!ran.length) {
      if (withStep.some((x) => x.step?.conclusion === "skipped")) out[`${spec.key}RunSkipped`] = true;
      else errors.push(`no matching ${spec.key} test step in ${cands.map((j) => j.name).join(", ")}`);
      continue;
    }
    let passed = 0, skipped = 0, failed = 0, hasSk = false, hasFail = false, ok = true;
    for (const { job } of ran) {
      const res = job?.id ? await fetchJobLogFn(job.id, job) : null;
      const log = typeof res === "string" ? res : (res?.text || "");
      const c = log ? parseTestBudgetCounts(log, spec.key) : EMPTY_COUNTS;
      if (!log || c.passed == null) {
        errors.push(`${job.name || spec.key}: ${!log ? (res?.error || "empty job log") : `missing [test-budget-counts:${spec.key}]`}`);
        ok = false;
        continue;
      }
      passed += c.passed;
      if (c.skipped != null) { skipped += c.skipped; hasSk = true; }
      if (c.failed != null) { failed += c.failed; hasFail = true; }
    }
    if (ok) Object.assign(out, { [`${spec.key}Passed`]: passed, [`${spec.key}Skipped`]: hasSk ? skipped : null, [`${spec.key}Failed`]: hasFail ? failed : null });
  }
  return errors.length ? { ...out, countsError: true, countsErrorReason: errors.join("; ") } : out;
}

export async function collectCIDurations(runs, fetchJobsFn, initialCache = {}, fetchCountsFn = null, targetSha = "") {
  const list = Array.isArray(runs) ? runs : [], cache = { ...(initialCache || {}) }, seenShas = new Set();
  const pickTarget = (fn) => list.find((x) => x?.conclusion === "success" && x?.head_sha && fn(x));
  const primary = fetchCountsFn ? ((targetSha && pickTarget((x) => x.head_sha === targetSha)) || pickTarget(() => true)) : null;
  let fetched = 0, countsError = false, countsErrorReason = "", started = false, lookback = 10;
  const need = { go: Boolean(primary), web: Boolean(primary) };
  const noteErr = (msg) => { countsError = true; if (msg && !countsErrorReason) countsErrorReason = msg; };

  for (const r of list) {
    const conclusion = String(r?.conclusion || ""), sha = r?.head_sha, attempt = r?.run_attempt || 1;
    if (!conclusion || CI_SKIPPED_CONCLUSIONS.has(conclusion) || !sha || seenShas.has(sha)) continue;
    seenShas.add(sha);
    const existing = cache[sha];
    if (primary && r.id === primary.id && attempt === (primary.run_attempt || 1)) started = true;
    const modes = fetchCountsFn && started && conclusion === "success" && lookback > 0 ? ["go", "web"].filter((m) => need[m]) : [];
    const isTarget = modes.length > 0, sameRun = existing && existing.runId === r.id && (existing.runAttempt || 1) === attempt;
    const missingModes = modes.filter((m) => !sameRun || (!(`${m}Passed` in existing) && !existing[`${m}RunSkipped`]));
    const changed = existing && (
      (typeof r.id === "number" && r.id > (existing.runId || 0)) ||
      (r.id === existing.runId && (attempt > (existing.runAttempt || 1) || conclusion !== existing.conclusion || Date.parse(r.updated_at) > Date.parse(existing.at)))
    );
    const legacy = existing && (
      !existing.conclusion || missingModes.length > 0 ||
      (existing.conclusion === "success" && ((!existing.webSec && !existing.webRunSkipped) || existing.goSec === 1 || existing.webSec === 1 || (Date.parse(existing.at) >= CI_DUR_V2_SINCE && existing.durV !== 2)))
    );
    if (existing && !changed && !legacy) {
      if (isTarget) { for (const m of modes) if (existing[`${m}Passed`] != null) need[m] = false; lookback--; }
      continue;
    }

    const jobsData = await fetchJobsFn(r.id, attempt);
    const jobs = Array.isArray(jobsData?.jobs) ? jobsData.jobs : null;
    const mismatch = isTarget && (!jobs?.length || jobs.some((j) => (j?.run_id && j.run_id !== r.id) || (j?.run_attempt && j.run_attempt !== attempt) || (j?.head_sha && j.head_sha !== sha)));
    if (!jobs || mismatch) {
      if (isTarget) { noteErr(`run ${r.id}: ${!jobs?.length ? "empty jobs response" : "jobs metadata mismatch"}`); need.go = need.web = false; }
      if (conclusion === "success") continue;
    }
    const { goSec, webSec, goRunSkipped, webRunSkipped, failedJobs } = extractCIJobDurations(jobs || []);
    const rawCounts = isTarget && jobs && !mismatch && missingModes.length ? await fetchCountsFn(r, jobs, missingModes) : null;
    if (rawCounts?.countsError) noteErr(rawCounts.countsErrorReason || `run ${r.id}: counts fetch failed`);
    const { countsError: _e, countsErrorReason: _er, ...cleanCounts } = rawCounts || {};
    const kept = sameRun ? Object.fromEntries(CI_COUNT_KEYS.filter((k) => k in existing).map((k) => [k, existing[k]])) : {};
    const at = r.updated_at || r.created_at;
    const next = {
      runId: r.id, ...(r.run_attempt ? { runAttempt: r.run_attempt } : {}), conclusion,
      ...(failedJobs.length ? { failedJobs } : {}), ...kept, ...cleanCounts,
      ...(goRunSkipped || cleanCounts.goRunSkipped ? { goRunSkipped: true } : {}),
      ...(webRunSkipped || cleanCounts.webRunSkipped ? { webRunSkipped: true } : {}),
      ...(Date.parse(at) >= CI_DUR_V2_SINCE ? { durV: 2 } : {}),
      goSec, webSec, totalSec: goSec !== null && webSec !== null ? goSec + webSec : null, at,
    };
    if (goSec !== null || webSec !== null || next.goRunSkipped || next.webRunSkipped || conclusion !== "success") { cache[sha] = next; fetched++; }
    if (isTarget) {
      for (const m of modes) if (next[`${m}Passed`] != null || rawCounts?.countsError || !next[`${m}RunSkipped`]) need[m] = false;
      lookback--;
    }
  }
  return { cache, fetched, countsError, ...(countsErrorReason ? { countsErrorReason } : {}) };
}

export function buildCiCountsSummary(ciMap, headSha, fetchOk = true, countsError = false, countsErrorReason = "") {
  const rows = Object.entries(ciMap || {}).filter(([, r]) => r?.conclusion === "success").sort((a, b) => (Date.parse(b[1].at) || 0) - (Date.parse(a[1].at) || 0));
  const goHit = rows.find(([, r]) => r.goPassed != null) || null, webHit = rows.find(([, r]) => r.webPassed != null) || null;
  const [goSha = null, goRow = null] = goHit || [], [webSha = null, webRow = null] = webHit || [];
  const headEntry = headSha ? ciMap?.[headSha] : null;
  const stale = Boolean((goHit && headSha && goSha !== headSha && !headEntry?.goRunSkipped) || (webHit && headSha && webSha !== headSha && !headEntry?.webRunSkipped));
  const topHit = [goHit, webHit].filter(Boolean).sort((a, b) => (Date.parse(b[1].at) || 0) - (Date.parse(a[1].at) || 0))[0] || null;
  const measuredSha = !stale && headSha && (goHit || webHit) ? headSha : (topHit?.[0] ?? null);
  const topRow = !stale && headEntry && (goHit || webHit) ? headEntry : (topHit?.[1] ?? null);
  const status = !fetchOk || countsError ? "error" : (!goHit && !webHit) ? "missing" : stale ? "stale" : "ok";
  return {
    status, headSha, measuredSha, stale,
    ...(goSha ? { goMeasuredSha: goSha } : {}), ...(webSha ? { webMeasuredSha: webSha } : {}),
    ...(topRow ? { runId: topRow.runId, runAttempt: topRow.runAttempt || 1 } : {}),
    ...(status === "error" ? { errorReason: countsErrorReason || "GitHub Actions API unavailable" } : {}),
    goPassed: goRow?.goPassed ?? null, goSkipped: goRow?.goSkipped ?? null, goFailed: goRow?.goFailed ?? null,
    webPassed: webRow?.webPassed ?? null, webSkipped: webRow?.webSkipped ?? null, webFailed: webRow?.webFailed ?? null,
  };
}

let cachedGithubToken;
const resolveGithubToken = () => (cachedGithubToken ??= process.env.GITHUB_TOKEN || process.env.GH_TOKEN || tryGhText(["auth", "token"]).trim() || "");

export async function fetchGithubText(urlPath, fetchImpl = fetch) {
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "clowder-health-collector/1.0" };
  const tok = resolveGithubToken();
  if (tok) headers.Authorization = `Bearer ${tok}`;
  try {
    const res = await fetchImpl(`https://api.github.com/${urlPath}`, { headers, redirect: "manual", signal: AbortSignal.timeout(15000) });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.("location");
      if (!loc) return { ok: false, text: "", error: `HTTP ${res.status} missing redirect location` };
      const res2 = await fetchImpl(loc, { signal: AbortSignal.timeout(15000) });
      return res2.ok ? { ok: true, text: await res2.text(), error: "" } : { ok: false, text: "", error: `redirect HTTP ${res2.status}` };
    }
    return res.ok ? { ok: true, text: await res.text(), error: "" } : { ok: false, text: "", error: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, text: "", error: err?.message || String(err) };
  }
}

async function fetchGithubJSON(urlPath) {
  const res = await fetchGithubText(urlPath);
  if (!res.ok) return null;
  try { return JSON.parse(res.text); } catch { return null; }
}

const applyNormalizedCiMap = (cache) => Object.fromEntries(Object.keys(cache || {}).map((sha) => [sha, normalizeCacheEntry(cache[sha])]));

export function buildCIWorkflowRunsPath(repoSlug, limit) {
  const perPage = Math.min(100, Math.max(1, Number(limit) || 100));
  return `repos/${repoSlug}/actions/workflows/ci.yml/runs?branch=main&event=push&status=completed&per_page=${perPage}`;
}

export function filterMainlineCIRuns(runs, validHashes) {
  if (!Array.isArray(runs)) return [];
  const valid = validHashes instanceof Set ? validHashes : new Set(validHashes || []);
  return runs.filter((r) => r && typeof r.head_sha === "string" && valid.has(r.head_sha));
}

async function fetchRealCIDurations(repoSlug, cachePath, limit, validHashes, headSha) {
  let cache = readJsonFile(cachePath, {});
  const runsData = await fetchGithubJSON(buildCIWorkflowRunsPath(repoSlug, limit));
  if (!runsData || !Array.isArray(runsData.workflow_runs)) {
    console.error("[health] GitHub Actions API unavailable; using cached CI durations only.");
    return { cache: applyNormalizedCiMap(cache), fetchOk: false, countsError: false, countsErrorReason: "GitHub Actions API unavailable" };
  }
  const fetchCountsFn = (_r, jobs, modes) => extractCiCountsFromJobs(jobs, (jobId) => fetchGithubText(`repos/${repoSlug}/actions/jobs/${jobId}/logs`), modes);
  const { cache: updatedCache, fetched, countsError, countsErrorReason } = await collectCIDurations(
    filterMainlineCIRuns(runsData.workflow_runs, validHashes),
    (runId, attempt = 1) => fetchGithubJSON(`repos/${repoSlug}/actions/runs/${runId}/attempts/${attempt}/jobs`),
    cache, fetchCountsFn, headSha,
  );
  cache = updatedCache;
  if (countsError) console.error(`[health] CI counts collection failed: ${countsErrorReason || "unknown error"}`);
  if (fetched > 0) {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2), "utf8");
    console.error(`[health] Fetched ${fetched} new CI duration records (total cached: ${Object.keys(cache).length}).`);
  }
  return { cache: applyNormalizedCiMap(cache), fetchOk: true, countsError, countsErrorReason };
}

function writeBrandAssets(repoRoot, outDir) {
  const pubDir = path.join(repoRoot, "web/public");
  for (const name of ["favicon.ico", "favicon-32x32.png", "apple-touch-icon.png", "icon-192.png"]) {
    const src = path.join(pubDir, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(outDir, name));
  }
  const favPngPath = path.join(pubDir, "favicon-32x32.png");
  const faviconSvg = fs.existsSync(favPngPath)
    ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><clipPath id="emblemClip"><circle cx="32" cy="32" r="26"/></clipPath></defs><circle cx="32" cy="32" r="31" fill="#171918" stroke="#d88d5d" stroke-opacity="0.72" stroke-width="2"/><circle cx="32" cy="32" r="28" fill="none" stroke="#4dab9a" stroke-opacity="0.45" stroke-width="1" stroke-dasharray="3 3"/><image href="data:image/png;base64,${fs.readFileSync(favPngPath).toString("base64")}" x="5" y="5" width="54" height="54" clip-path="url(#emblemClip)"/></svg>`
    : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none"><circle cx="32" cy="32" r="31" fill="#171918" stroke="#d88d5d" stroke-opacity="0.72" stroke-width="2"/><circle cx="32" cy="32" r="27" stroke="#4dab9a" stroke-opacity="0.48" stroke-width="1.2" stroke-dasharray="3 3"/><path d="M18 36.5h4.5l3.2-12.5 5.3 8.5 5.3-8.5 3.2 12.5H46" stroke="#e8a26b" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/><circle cx="46" cy="36.5" r="3.2" fill="#4dab9a"/></svg>`;
  fs.writeFileSync(path.join(outDir, "favicon.svg"), faviconSvg, "utf8");
}

const resolveCommit = (ref) => tryGitText(["rev-parse", "--verify", `${ref}^{commit}`]).trim();

function resolveSinceCommit(ref) {
  const commit = resolveCommit(ref);
  if (!commit) throw new Error(`--since-commit ${ref} is not a valid commit`);
  const parent = resolveCommit(`${commit}^`);
  if (!parent) {
    if (tryGitText(["rev-list", "--first-parent", "--max-parents=0", "HEAD"]).trim() !== commit) {
      throw new Error(`--since-commit ${ref} is not on the first-parent history of HEAD`);
    }
    return { commit, parent: "" };
  }
  const isAncestor = tryExecGit(REPO_ROOT, ["merge-base", "--is-ancestor", commit, "HEAD"]) !== null;
  const after = Number(tryGitText(["rev-list", "--first-parent", "--count", `${commit}..HEAD`]).trim());
  const inclusive = Number(tryGitText(["rev-list", "--first-parent", "--count", `${commit}^..HEAD`]).trim());
  if (!isAncestor || inclusive !== after + 1) throw new Error(`--since-commit ${ref} is not on the first-parent history of HEAD`);
  return { commit, parent };
}

function createTrackerState() {
  const st = {
    fileLines: new Map(), fileAnalysis: new Map(), knownWebFiles: new Set(), webImportsByFile: new Map(),
    dupTracker: new DuplicationTracker(), subsystemLines: new Map(), serverRoutesByFile: new Map(), sqliteTablesByFile: new Map(),
  };
  st.clearTracked = (p) => {
    st.fileAnalysis.delete(p);
    st.serverRoutesByFile.delete(p);
    st.sqliteTablesByFile.delete(p);
    st.knownWebFiles.delete(p);
    st.webImportsByFile.delete(p);
    st.dupTracker.updateFile(p, null);
  };
  st.setTracked = (p, info) => {
    st.fileAnalysis.set(p, info);
    if (info.httpRoutes?.length) st.serverRoutesByFile.set(p, info.httpRoutes); else st.serverRoutesByFile.delete(p);
    if (info.sqliteTables?.length) {
      const pkg = topModule(p);
      st.sqliteTablesByFile.set(p, info.sqliteTables.map((t) => `${pkg}::${t}`));
    } else st.sqliteTablesByFile.delete(p);
    if (!BOOT_DOCS.has(p)) {
      st.dupTracker.updateFile(p, info.dup);
      if (classifyFile(p).cat === "web_biz") {
        st.knownWebFiles.add(p);
        if (info.webImports?.length) st.webImportsByFile.set(p, info.webImports); else st.webImportsByFile.delete(p);
      }
    }
  };
  return st;
}

function applyBaseTreeState(baseCommit, state) {
  const entries = [];
  for (const rec of gitText(["ls-tree", "-r", "-z", baseCommit]).split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).split(" "), filePath = rec.slice(tab + 1);
    if (meta[1] === "blob" && meta[2]) entries.push({ sha: meta[2], path: filePath });
  }
  const needed = entries.filter((e) => isComplexityTracked(e.path) || isNonTestSource(e.path) || classifyFile(e.path).cat !== "other");
  const blobs = batchReadGitBlobs(REPO_ROOT, needed.map((e) => e.sha));
  const goBuffers = new Map();
  for (const e of needed) if (isComplexityTracked(e.path) && blobs.get(e.sha)) goBuffers.set(`${baseCommit}:${e.path}`, blobs.get(e.sha));
  const go = analyzeGoSources(goBuffers, { historical: true });
  for (const e of needed) {
    const buf = blobs.get(e.sha);
    if (!buf) continue;
    const lines = countLines(buf.toString("utf8"));
    if (lines > 0) state.fileLines.set(e.path, lines);
    if (!isComplexityTracked(e.path)) continue;
    const info = analyzeSourceBuffer(e.path, buf, go.get(`${baseCommit}:${e.path}`));
    if (info) state.setTracked(e.path, info);
  }
  for (const [p, ln] of state.fileLines.entries()) {
    if (ln <= 0 || !isNonTestSource(p)) continue;
    const sub = subsystemOf(p);
    state.subsystemLines.set(sub, (state.subsystemLines.get(sub) || 0) + ln);
  }
}

const pushWin = (arr, val, max = 20) => { arr.push(val); if (arr.length > max) arr.shift(); };

async function main() {
  const t0 = Date.now(), args = parseArgs(process.argv);
  const since = args.sinceCommit ? resolveSinceCommit(args.sinceCommit) : null;
  const logArgs = ["log", "--first-parent", "--reverse", "--format=@@@%H%x00%h%x00%at%x00%an%x00%ae%x00%s%x00%b", "--numstat", "-z"];
  if (since) logArgs.push(since.parent ? `${since.parent}..HEAD` : "HEAD");

  const commitsRaw = [], fields = gitText(logArgs).split("\0");
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (!field) continue;
    if (field.startsWith("@@@")) {
      commitsRaw.push({ hash: field.slice(3), short: fields[++i], ts: Number(fields[++i]), authorRaw: fields[++i], emailRaw: fields[++i], subject: fields[++i], body: fields[++i] || "", files: [] });
      continue;
    }
    const match = field.match(/^\n?([\d-]+)\t([\d-]+)\t([\s\S]*)$/);
    if (!match) throw new Error("Unexpected git numstat record");
    const [, a, d, p] = match;
    commitsRaw.at(-1).files.push([Number(a) || 0, Number(d) || 0, p ? null : fields[++i], p || fields[++i]]);
  }

  const validHashes = new Set(commitsRaw.map((c) => c.hash));
  const blobSpecs = [];
  for (const c of commitsRaw) for (const [, , , newP] of c.files) if (isComplexityTracked(newP)) blobSpecs.push(`${c.hash}:${newP}`);
  const tBatch = Date.now();
  const blobs = batchReadGitBlobs(REPO_ROOT, blobSpecs);
  const go = analyzeGoSources(blobs, { historical: true });
  console.error(`[health] Batch-read ${blobs.size} tracked blobs in ${((Date.now() - tBatch) / 1000).toFixed(2)}s`);

  const headSha = commitsRaw.at(-1)?.hash || "";
  const { cache: ciMap, fetchOk, countsError, countsErrorReason } = args.skipCI ? { cache: {}, fetchOk: true, countsError: false, countsErrorReason: "" } : await fetchRealCIDurations(args.repoSlug, args.ciCache, args.ciLimit, validHashes, headSha);
  const ciCounts = buildCiCountsSummary(ciMap, headSha, fetchOk, countsError, countsErrorReason);
  const authors = { ...KNOWN_AUTHORS }, st = createTrackerState();
  const { fileLines, fileAnalysis, knownWebFiles, webImportsByFile, dupTracker, subsystemLines, serverRoutesByFile, sqliteTablesByFile } = st;
  let curGoDeps = 0, curWebDeps = 0, curGoTests = 0, curWebTests = 0, curDebt = 0, curCodeDebt = 0, curTestSkips = 0;

  const n = commitsRaw.length, sampleIndices = new Set([n - 1]);
  for (let i = 0; i < n; i += 8) sampleIndices.add(i);
  for (let i = Math.max(0, n - 25); i < n; i++) sampleIndices.add(i);

  const fixWindow = [], reworkWindow = [], recentBizFilesWindow = [], wsBytesWindow = [], bizNetWindow = [], churnWindow = [], adrWindow = [];
  const lastTouchIdx = new Map(), records = [];
  const rawChurn = gitText(churnLogArgs);
  const recentChurn = recentBusinessChurn(rawChurn, classifyFile);

  if (since?.parent) {
    applyBaseTreeState(since.parent, st);
    console.error(`[health] Initialized baseline state from ${since.parent.slice(0, 8)} (${commitsRaw.length} commits replayed).`);
  }

  for (let idx = 0; idx < n; idx++) {
    const c = commitsRaw[idx];
    let addedCode = 0, deletedCode = 0, bizAdd = 0, bizDel = 0, shortDel = 0, adrChanged = false, commitWorksetBytes = 0;
    let touchedGoMod = false, touchedPkg = false;
    const modules = new Set(), commitSubDelta = new Map(), touchedBizFiles = new Set(), touchedNonTestFiles = new Set();

    const addSub = (p, delta) => {
      if (!delta || !isNonTestSource(p)) return;
      const sub = subsystemOf(p);
      subsystemLines.set(sub, Math.max(0, (subsystemLines.get(sub) || 0) + delta));
      commitSubDelta.set(sub, (commitSubDelta.get(sub) || 0) + delta);
    };
    for (const [a, d, oldP, newP] of c.files) {
      if (isAdrOrRulesDoc(newP) || (oldP && isAdrOrRulesDoc(oldP))) adrChanged = true;
      const isRename = oldP !== null && fileLines.has(oldP);
      const prevLoc = isRename ? fileLines.get(oldP) : (fileLines.get(newP) || 0);
      const nextVal = Math.max(0, prevLoc + a - d);
      if (isRename) {
        addSub(oldP, -prevLoc);
        addSub(newP, nextVal);
        if (lastTouchIdx.has(oldP)) { lastTouchIdx.set(newP, lastTouchIdx.get(oldP)); lastTouchIdx.delete(oldP); }
        fileLines.delete(oldP);
        st.clearTracked(oldP);
      } else addSub(newP, nextVal - prevLoc);
      if (nextVal === 0) fileLines.delete(newP); else fileLines.set(newP, nextVal);

      if (isNonTestSource(newP)) {
        bizAdd += a; bizDel += d;
        const prevTouch = lastTouchIdx.get(newP);
        if (prevTouch !== undefined && idx - prevTouch <= 15 && d > 0) shortDel += d;
        touchedNonTestFiles.add(newP);
      }
      if (isComplexityTracked(newP)) {
        const key = `${c.hash}:${newP}`, buf = blobs.get(key);
        if (!buf) st.clearTracked(newP);
        else {
          const info = analyzeSourceBuffer(newP, buf, go.get(key));
          st.setTracked(newP, info);
          if (!BOOT_DOCS.has(newP)) commitWorksetBytes += info.bytes;
        }
      }
      const { cat, isCode } = classifyFile(newP);
      if (isCode) { addedCode += a; deletedCode += d; modules.add(topModule(newP)); }
      if (cat === "go_biz" || cat === "web_biz") touchedBizFiles.add(newP);
      if (newP === "go.mod") touchedGoMod = true;
      if (newP === "web/package.json") touchedPkg = true;
    }
    for (const f of touchedNonTestFiles) lastTouchIdx.set(f, idx);

    if (idx === 0 || touchedGoMod) curGoDeps = countGoDeps(c.hash);
    if (idx === 0 || touchedPkg) curWebDeps = countWebDeps(c.hash);
    const curTables = new Set([...sqliteTablesByFile.values()].flat()).size;
    if (sampleIndices.has(idx)) {
      const snap = countTests(c.hash), debtSnap = countSnapshotDebtViaAnalyzer(c.hash, fileAnalysis);
      curGoTests = snap.goTests; curWebTests = snap.webTests;
      curCodeDebt = debtSnap.codeDebt; curTestSkips = debtSnap.testSkips; curDebt = debtSnap.debt;
    }

    let goBiz = 0, goTest = 0, webBiz = 0, webTest = 0, bigFiles = 0, maxLoc = 0, maxFile = "", bizNonCssSum = 0, bizNonCssSqSum = 0;
    for (const [p, ln] of fileLines.entries()) {
      const { cat } = classifyFile(p);
      if (cat === "go_biz") goBiz += ln;
      else if (cat === "go_test") goTest += ln;
      else if (cat === "web_biz") webBiz += ln;
      else if (cat === "web_test") webTest += ln;
      if (cat === "go_biz" || (cat === "web_biz" && !p.endsWith(".css"))) {
        bizNonCssSum += ln; bizNonCssSqSum += ln * ln;
        if (ln >= 1000) bigFiles++;
        if (ln > maxLoc) { maxLoc = ln; maxFile = p; }
      }
    }

    let goLongFuncs = 0, webLongFuncs = 0, goBranches = 0, webBranches = 0, goDepEdges = 0, bootBytes = 0;
    const edgeSet = new Set();
    for (const [p, info] of fileAnalysis.entries()) {
      if (BOOT_DOCS.has(p)) bootBytes += info.bytes;
      else {
        goLongFuncs += info.goLongFuncs || 0; webLongFuncs += info.webLongFuncs || 0;
        if (p.endsWith(".go")) { goBranches += info.branches || 0; goDepEdges += info.edges.length; }
        else webBranches += info.branches || 0;
        for (const e of info.edges) edgeSet.add(e);
      }
    }
    const totalLongFuncs = goLongFuncs + webLongFuncs;
    const wFileLoc = bizNonCssSum > 0 ? Math.round(bizNonCssSqSum / bizNonCssSum) : 0;
    const couplingGraph = analyzeCouplingGraph(edgeSet);
    const { webEdgeSet, webCouplingGraph, webDepEdges } = analyzeWebImports(webImportsByFile, knownWebFiles);
    const moduleCount = countTrackedModules(fileAnalysis.keys(), edgeSet, webEdgeSet);
    const cycleRate = moduleCount > 0 ? Number(((webCouplingGraph.cycleNodes / moduleCount) * 100).toFixed(1)) : 0;
    const coupling = couplingGraph.coupling + webCouplingGraph.coupling;
    const branches = goBranches + webBranches, depEdges = goDepEdges + webDepEdges;
    const routes = new Set([...serverRoutesByFile.values()].flat()).size, surface = routes + curTables;
    const bootKB = Number((bootBytes / 1024).toFixed(1));
    const complexity = computeComplexityIndex({ surface, branches, depEdges, bootKB });
    const dupSummary = dupTracker.getSummary();

    if (commitWorksetBytes > 0 && !isBulkSyncCommitSubject(c.subject)) pushWin(wsBytesWindow, commitWorksetBytes);
    const cogTokK = Number(((bootBytes / 2.4 + median(wsBytesWindow) / 3.5) / 1000).toFixed(1));
    const wsKB = Number((commitWorksetBytes / 1024).toFixed(1));
    const bizLoc = goBiz + webBiz, testLoc = goTest + webTest, totalLoc = bizLoc + testLoc;
    const testRatio = bizLoc > 0 ? Number(((testLoc / bizLoc) * 100).toFixed(1)) : 0;

    const subj = c.subject || "", isFix = isFixCommitSubject(subj);
    const isRefactor = /^(refactor|chore|cleanup|simplify)(\(|:|\s)/i.test(subj) || addedCode - deletedCode < -80;
    const isRework = isFix && [...touchedBizFiles].some((f) => recentBizFilesWindow.some((prev) => prev.has(f)));
    pushWin(recentBizFilesWindow, touchedBizFiles);
    pushWin(fixWindow, isFix ? 1 : 0);
    pushWin(reworkWindow, isRework ? 1 : 0);
    const fixRate = Number(((fixWindow.reduce((s, v) => s + v, 0) / fixWindow.length) * 100).toFixed(1));
    const reworkRate = Number(((reworkWindow.reduce((s, v) => s + v, 0) / reworkWindow.length) * 100).toFixed(1));

    const bizNet = bizAdd - bizDel;
    pushWin(bizNetWindow, bizNet);
    const mass20 = bizNetWindow.reduce((s, v) => s + v, 0);
    pushWin(adrWindow, adrChanged ? 1 : 0);
    pushWin(churnWindow, { bizAdd, shortDel });
    const winBizAdd = churnWindow.reduce((s, x) => s + x.bizAdd, 0);
    const winShortDel = churnWindow.reduce((s, x) => s + x.shortDel, 0);
    const churnRate = winBizAdd > 0 ? Number(Math.min(100, (winShortDel / winBizAdd) * 100).toFixed(1)) : 0;

    const modDeltaEntries = [...commitSubDelta.entries()].filter(([, dv]) => Math.abs(dv) >= 20);
    const modDelta = modDeltaEntries.length ? Object.fromEntries(modDeltaEntries) : null;
    const aid = normAuthor(c.authorRaw, c.emailRaw);
    if (!authors[aid]) authors[aid] = { id: aid, name: c.authorRaw || aid, handle: "", avatar: "", color: "#c47f17", initials: (c.authorRaw || aid).slice(0, 1).toUpperCase() };

    const ci = ciMap[c.hash] || null;
    records.push({
      i: idx + 1, hash: c.hash, h: c.short, ts: c.ts, a: aid, s: subj,
      add: addedCode, del: deletedCode, net: addedCode - deletedCode, files: c.files.length, mods: modules.size,
      goBiz, goTest, webBiz, webTest, total: totalLoc, testRatio, bigFiles, maxLoc, maxFile,
      tables: curTables, deps: curGoDeps + curWebDeps, goDeps: curGoDeps, webDeps: curWebDeps,
      tests: curGoTests + curWebTests, goTests: curGoTests, webTests: curWebTests,
      debt: curDebt, codeDebt: curCodeDebt, testSkips: curTestSkips,
      fixRate, reworkRate, isFix, isRework, isRefactor,
      complexity, branches, goBranches, webBranches, depEdges, goDepEdges, webDepEdges,
      wFileLoc, longFuncs: totalLongFuncs, goLongFuncs, webLongFuncs,
      coupling, goCoupling: couplingGraph.coupling, webCoupling: webCouplingGraph.coupling,
      totalCoupling: couplingGraph.totalEdges, webTotalCoupling: webCouplingGraph.totalEdges,
      maxChainDepth: couplingGraph.maxDepth, webCycleNodes: webCouplingGraph.cycleNodes, moduleCount, cycleRate,
      bootKB, wsKB, cogTokK, dupRate: dupSummary.dupRate, dupLines: dupSummary.dupLines,
      bizNet, mass20, routes, surface, adrChanged, adrChanges20: adrWindow.reduce((s, v) => s + v, 0),
      churnRate, innerFixes: countInnerFixCommits(c.body), ...(modDelta ? { modDelta } : {}),
      testSec: ci ? ci.totalSec : null, goTestSec: ci ? ci.goSec : null, webTestSec: ci ? ci.webSec : null,
      ciRunId: ci ? ci.runId : null, ciConclusion: ci ? (ci.conclusion || "success") : null,
      ...(ci?.failedJobs?.length ? { ciFailedJobs: ci.failedJobs } : {}),
    });
  }

  const topBigFiles = [...fileLines.entries()]
    .filter(([p, ln]) => isBizNonCss(p) && ln >= 1000)
    .map(([p, loc]) => ({ path: p, loc, kind: classifyFile(p).cat === "go_biz" ? "Go" : "Web" }))
    .sort((a, b) => b.loc - a.loc);

  const goFuncHotspots = [], webFuncHotspots = [], webStateHotspots = [], branchHotspots = [];
  const pushFn = (dst, kind, p, fn) => dst.push({ kind, path: p, line: fn.line, label: `${fn.displayName}()`, metric: `${fn.loc.toLocaleString("zh-CN")} 行`, score: fn.loc, severity: fn.loc >= 300 ? "high" : "med" });
  for (const [p, info] of fileAnalysis.entries()) {
    for (const fn of info.goFuncDetails || []) pushFn(goFuncHotspots, "Go 函数", p, fn);
    for (const fn of info.webFuncDetails || []) pushFn(webFuncHotspots, "Web 函数", p, fn);
    if (!BOOT_DOCS.has(p) && (info.branches || 0) >= 100) {
      branchHotspots.push({ kind: p.endsWith(".go") ? "Go 分支" : "Web 分支", path: p, line: 1, label: p.split("/").pop(), metric: `${info.branches} 分支 · ${info.loc} 行`, score: info.branches * 2, severity: info.branches >= 180 ? "high" : "med" });
    }
    const totalStates = info.states + (info.refs || 0);
    if (totalStates + info.effects >= 15) webStateHotspots.push({ kind: "Web 状态", path: p, line: 1, label: p.split("/").pop(), metric: `${info.states} state · ${info.refs || 0} ref · ${info.effects} effect`, score: (totalStates + info.effects) * 12, severity: totalStates >= 25 ? "high" : "med" });
  }
  const byScore = (a, b) => b.score - a.score;
  const complexityHotspots = [...goFuncHotspots.sort(byScore).slice(0, 6), ...webFuncHotspots.sort(byScore).slice(0, 6), ...branchHotspots.sort(byScore).slice(0, 8), ...webStateHotspots.sort(byScore).slice(0, 4)].sort(byScore).slice(0, 12);

  const topDuplicates = dupTracker.getTopPairs({ top: 15 });
  const fixHotspots = [...recentChurn.entries()]
    .filter(([p, v]) => (v.fixCount > 0 || v.reworkCount > 0) && fileLines.has(p))
    .map(([p, v]) => ({ path: p, fixCount: v.fixCount, reworkCount: v.reworkCount, totalCount: v.totalCount, loc: fileLines.get(p) || 0 }))
    .sort((a, b) => b.reworkCount - a.reworkCount || b.fixCount - a.fixCount || b.totalCount - a.totalCount || a.path.localeCompare(b.path))
    .slice(0, 8);

  const benchHistory = loadNormalizedBenchHistory(args.benchHistory);
  const { collectProbeCandidates, compareProbeCandidates, collectCiMeta, collectBenchHistoryMeta, collectConservedWindow } = await import("./rsi_probe.mjs");
  const { buildHotspotReport, evaluateRatchet, scanWorkspace } = await import("./check.mjs");
  const { parseChurnLog } = await import("./churn.mjs");
  const ratchet = readJsonFile(path.join(REPO_ROOT, "scripts/health/ratchet.json"), { version: 1, limits: { fileBuffer: 50 }, files: {} });
  const scan = scanWorkspace(REPO_ROOT, { includeSymbols: true }), files = new Map(scan.bizFiles);
  for (const [f, e] of recentChurn) if (f.endsWith(".css") && (e.fixCount >= 3 || e.reworkCount >= 2) && fileLines.has(f)) files.set(f, { loc: fileLines.get(f) });
  const { candidates } = collectProbeCandidates({
    cache: ciMap, benchHistory, files, ratchet, result: evaluateRatchet(scan, ratchet), churn: recentChurn,
    hotspots: new Set(buildHotspotReport(scan).hotspots.map((h) => h.path)),
    ciMeta: args.skipCI ? null : collectCiMeta(ciMap), benchMeta: collectBenchHistoryMeta(args.benchHistory, REPO_ROOT),
    conserved: collectConservedWindow(REPO_ROOT, parseChurnLog(rawChurn).reverse()),
  });
  const rsi = buildRsiSummary({ repoRoot: REPO_ROOT, fileLines, topBigFiles, fixHotspots, benchHistory, probeTargets: selectPublicProbeTargets(candidates, compareProbeCandidates), ratchet });
  const subsystemLocs = Object.fromEntries([...subsystemLines.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]));
  const ciMeasuredCount = records.filter((r) => r.testSec !== null || r.goTestSec !== null || r.webTestSec !== null).length;
  const ciFailedCount = records.filter((r) => r.ciConclusion && r.ciConclusion !== "success").length;

  const payload = {
    repo: args.repoSlug, branch: "main", generatedAt: Math.floor(Date.now() / 1000),
    ciMeasuredCount, ciFailedCount, ciCounts, benchCount: benchHistory.length, benchHistory,
    complexityBaseline: COMPLEXITY_BASE, authors: Object.values(authors), subsystemLocs,
    topBigFiles: topBigFiles.slice(0, 15), complexityHotspots, topDuplicates, rsi, topology: scan.topology, commits: records,
  };

  fs.mkdirSync(args.outDir, { recursive: true });
  writeBrandAssets(REPO_ROOT, args.outDir);
  fs.writeFileSync(path.join(args.outDir, "metrics.json"), JSON.stringify(payload), "utf8");

  const css = fs.readFileSync(path.join(SITE_HEALTH_DIR, "health.css"), "utf8");
  const tpl = fs.readFileSync(path.join(SITE_HEALTH_DIR, "index.html"), "utf8");
  let html = tpl;
  if (args.inline) {
    const inlineData = JSON.stringify(payload).replace(/<\//g, "<\\/");
    const bundledJs = inlineHealthModules(SITE_HEALTH_DIR).replace(/<\//g, "<\\/");
    html = html
      .replace(/<!--__HEALTH_STYLE_START__-->[\s\S]*?<!--__HEALTH_STYLE_END__-->/, () => `<style>\n${css}\n</style>`)
      .replace(/<!--__HEALTH_SCRIPT_START__-->[\s\S]*?<!--__HEALTH_SCRIPT_END__-->/, () => `<script>\nwindow.__HEALTH_INLINE_DATA__ = ${inlineData};\n${bundledJs}\n</script>`);
  } else {
    fs.writeFileSync(path.join(args.outDir, "health.css"), css, "utf8");
    for (const name of SITE_HEALTH_JS_FILES) {
      fs.copyFileSync(path.join(SITE_HEALTH_DIR, name), path.join(args.outDir, name));
    }
    fs.rmSync(path.join(args.outDir, "health.js"), { force: true });
  }
  fs.writeFileSync(path.join(args.outDir, "index.html"), html, "utf8");

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2), last = records.at(-1);
  console.log(
    `[health] Built ${records.length} commits (${ciMeasuredCount} CI timings, ${args.inline ? "inline" : "split"}) in ${elapsed}s -> ${args.outDir}\n` +
    `         LOC=${last.total} | Complexity=${last.complexity}x (surface=${last.surface}[r${last.routes}+t${last.tables}], branches=${last.branches}[Go ${last.goBranches}+Web ${last.webBranches}], depEdges=${last.depEdges}[Go ${last.goDepEdges}+Web ${last.webDepEdges}], boot=${last.bootKB}KB, wFile=${last.wFileLoc}, dup=${last.dupRate}%, cog~${last.cogTokK}k tok)\n` +
    `         Tests=${last.tests} | BigFiles=${last.bigFiles} | Tables=${last.tables} | Rework20=${last.reworkRate}% | FixRate20=${last.fixRate}% | Debt=${last.codeDebt ?? 0}+${last.testSkips ?? 0}skips`
  );
}

function countGuardRules(repoRoot) {
  const checkPath = path.join(repoRoot, "scripts/health/check.mjs"), webDir = path.join(repoRoot, "web/tests");
  const rules = fs.existsSync(checkPath) ? new Set([...fs.readFileSync(checkPath, "utf8").matchAll(/rule:\s*["'`]([a-z0-9:_-]+)["'`]/gi)].map((m) => m[1])).size : 0;
  return rules + (fs.existsSync(webDir) ? fs.readdirSync(webDir).filter((f) => /guard/i.test(f) && /\.(ts|tsx|js|mjs|test\.ts)$/.test(f)).length : 0);
}
function computeRatchetHistoryStats(repoRoot, currentRatchet) {
  const cur = new Set(Object.keys(currentRatchet?.files || {})), seen = new Set(cur);
  const shas = tryGitText(["log", "-n", "100", "--format=%H", "--", "scripts/health/ratchet.json"], repoRoot).split("\n").map((s) => s.trim()).filter(Boolean);
  for (const sha of shas) try { for (const k of Object.keys(JSON.parse(tryGitText(["show", `${sha}:scripts/health/ratchet.json`], repoRoot))?.files || {})) seen.add(k); } catch { /* ignore */ }
  return { tightenCount100: shas.length, graduated: [...seen].filter((k) => !cur.has(k)).length };
}

function buildRsiSummary({ repoRoot, fileLines, topBigFiles, fixHotspots, benchHistory, probeTargets = [], ratchet }) {
  const lim = ratchet?.limits || {}, fileBuffer = typeof lim.fileBuffer === "number" ? lim.fileBuffer : 50;
  const files = Object.entries(ratchet?.files || {})
    .map(([p, base]) => { const loc = fileLines.get(p) || 0, limit = base + fileBuffer; return { path: p, loc, base, limit, headroom: limit - loc }; })
    .sort((a, b) => a.headroom - b.headroom || b.loc - a.loc);
  const { tightenCount100, graduated } = computeRatchetHistoryStats(repoRoot, ratchet);
  const webBenchCount = benchHistory.filter((r) => r?.web && Object.keys(r.web).length > 0).length;
  const benchTotal = benchHistory.length;
  const benchRegressions = Array.isArray(benchHistory.at(-1)?.memRegressions) ? benchHistory.at(-1).memRegressions : [];
  const pmDir = path.join(repoRoot, "docs/postmortem");
  const postmortems = fs.existsSync(pmDir) ? fs.readdirSync(pmDir).filter((f) => f.endsWith(".md") && f.toLowerCase() !== "readme.md").length : 0;

  return {
    ratchet: {
      graduated, exemptFiles: files.length, monoliths: topBigFiles.length, headroomZero: files.filter((f) => f.headroom <= 5).length,
      tightenCount100, files: files.slice(0, 8), fileBuffer,
      maxDebtMarkers: typeof lim.maxDebtMarkers === "number" ? lim.maxDebtMarkers : null,
      maxCodeDebtMarkers: typeof lim.maxCodeDebtMarkers === "number" ? lim.maxCodeDebtMarkers : null,
      maxDupLines: typeof lim.maxDupLines === "number" ? lim.maxDupLines : null,
    },
    benchRegressions, targets: probeTargets, fixHotspots,
    meta: {
      guardRules: countGuardRules(repoRoot), postmortems, webBenchCount, benchTotal,
      webBenchCoverage: benchTotal > 0 ? Number(((webBenchCount / benchTotal) * 100).toFixed(1)) : 0,
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error("[health] Fatal:", err); process.exit(1); });
}
