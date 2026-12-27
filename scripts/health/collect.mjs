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
  countCodeDebtMarkers, countInnerFixCommits, countLines, countTestSkips, execGit, isAdrOrRulesDoc,
  isComplexityTracked, isDebtTracked, isNonTestSource, isTestFile, median, readJsonFile, subsystemOf, topModule, tryExecGit,
} from "./analyzer.mjs";
import { isFixCommitSubject, churnLogArgs, recentBusinessChurn } from "./churn.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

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

export function hasCoreGoMeasurement(go) {
  return CORE_BENCH_CPU_KEYS.some((k) => go?.[k]?.ns > 0) || CORE_BENCH_MEM_KEYS.some((k) => go?.[k]?.bytes > 0);
}

export const hasCoreWebMeasurement = (w) => Boolean(w && (w.streamScriptMs > 0 || w.bootDomNodes > 0 || w.streamHeapPeakMB > 0));
const geoMean2 = (vals) => (vals.length ? Number(Math.pow(vals.reduce((a, b) => a * b, 1), 1 / vals.length).toFixed(2)) : null);

export function loadNormalizedBenchHistory(filePath) {
  const raw = readJsonFile(filePath);
  const list = Array.isArray(raw?.records) ? raw.records : [];
  if (!list.length) return [];

  const baseGo = list.find((r) => hasCoreGoMeasurement(r?.go))?.go || null;
  const baseWeb = list.find((r) => hasCoreWebMeasurement(r?.web))?.web || null;
  let carriedGo = null, carriedWeb = null;

  return list.map((rec) => {
    const go = rec.go && typeof rec.go === "object" ? rec.go : {};
    const web = rec.web && typeof rec.web === "object" ? rec.web : {};
    if (hasCoreGoMeasurement(go)) carriedGo = go;
    if (hasCoreWebMeasurement(web)) carriedWeb = web;
    const effGo = carriedGo || go, effWeb = carriedWeb || web;

    const perfRatios = [];
    if (baseGo) for (const k of CORE_BENCH_CPU_KEYS) if (effGo[k]?.ns > 0 && baseGo[k]?.ns > 0) perfRatios.push(effGo[k].ns / baseGo[k].ns);
    if (baseWeb) {
      if (effWeb.streamScriptMs > 0 && baseWeb.streamScriptMs > 0) perfRatios.push(effWeb.streamScriptMs / baseWeb.streamScriptMs);
      if (effWeb.bootDomNodes > 0 && baseWeb.bootDomNodes > 0) perfRatios.push(effWeb.bootDomNodes / baseWeb.bootDomNodes);
    }

    const memEntries = [];
    if (baseGo) {
      for (const k of CORE_BENCH_MEM_KEYS) {
        if (effGo[k]?.bytes > 0 && baseGo[k]?.bytes > 0) {
          const baseBytes = baseGo[k].bytes, curBytes = effGo[k].bytes;
          memEntries.push({ key: k, ratio: curBytes / baseBytes, baseBytes, curBytes, deltaBytes: curBytes - baseBytes });
        }
      }
    }
    if (baseWeb && effWeb.streamHeapPeakMB > 0 && baseWeb.streamHeapPeakMB > 0) {
      const baseBytes = Math.round(baseWeb.streamHeapPeakMB * 1048576), curBytes = Math.round(effWeb.streamHeapPeakMB * 1048576);
      memEntries.push({ key: "web:streamHeapPeakMB", ratio: effWeb.streamHeapPeakMB / baseWeb.streamHeapPeakMB, baseBytes, curBytes, deltaBytes: curBytes - baseBytes });
    }

    let worstMem = null;
    for (const e of memEntries) if (!worstMem || e.ratio > worstMem.ratio) worstMem = e;
    const memRegressions = memEntries
      .filter((e) => e.ratio > BENCH_MEM_REGRESSION_THRESHOLD)
      .sort((a, b) => b.ratio - a.ratio || a.key.localeCompare(b.key))
      .map((e) => ({
        key: e.key, ratio: Number(e.ratio.toFixed(2)), deltaPct: Number(((e.ratio - 1) * 100).toFixed(1)),
        baseBytes: e.baseBytes, curBytes: e.curBytes, deltaBytes: e.deltaBytes,
      }));

    return {
      hash: rec.hash || "", fullHash: rec.fullHash || rec.hash || "", tag: rec.tag || "",
      ts: Number(rec.ts) || 0, msg: rec.msg || "", env: rec.env || "",
      perfIdx: geoMean2(perfRatios),
      memIdx: geoMean2(memEntries.map((e) => e.ratio)),
      memWorstRatio: worstMem ? Number(worstMem.ratio.toFixed(2)) : null,
      memWorstKey: worstMem ? worstMem.key : null,
      memWorstDeltaPct: worstMem ? Number(((worstMem.ratio - 1) * 100).toFixed(1)) : null,
      memRegressions, go, web,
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

function countGoDeps(hash) {
  return tryGitText(["show", `${hash}:go.mod`]).split("\n").filter((ln) => /^\t\S+\s+v/.test(ln)).length;
}

function countWebDeps(hash) {
  const txt = tryGitText(["show", `${hash}:web/package.json`]);
  if (!txt) return 0;
  try { const pkg = JSON.parse(txt); return Object.keys(pkg.dependencies || {}).length + Object.keys(pkg.devDependencies || {}).length; }
  catch { return 0; }
}

function sumGrepCounts(out, filterFn = null) {
  let sum = 0;
  for (const ln of out.split("\n")) {
    const idx = ln.lastIndexOf(":");
    if (idx <= 0 || (filterFn && !filterFn(ln.slice(0, idx)))) continue;
    const n = parseInt(ln.slice(idx + 1), 10);
    if (!Number.isNaN(n)) sum += n;
  }
  return sum;
}

function countTests(hash) {
  return {
    goTests: sumGrepCounts(tryGitText(["grep", "-c", "-E", "^func Test", hash, "--", "*_test.go"])),
    webTests: sumGrepCounts(
      tryGitText(["grep", "-c", "-E", "(^|[^a-zA-Z0-9_])(it|test)\\(", hash, "--", "web/tests/", "web/src/"]),
      (f) => f.includes(".test.") || f.includes(".spec.") || f.includes("/tests/"),
    ),
  };
}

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
  return { ...entry, ...counts, conclusion, ...(failedJobs.length ? { failedJobs } : {}), goSec, webSec, totalSec: goSec !== null && webSec !== null ? goSec + webSec : null };
}

const CI_SKIPPED_CONCLUSIONS = new Set(["cancelled", "skipped"]);
const CI_FAILED_JOB_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);
const JOB_SPECS = [
  { key: "go", base: "go-test", linuxJobRe: /^go-linux-shard\b/, anyJobRe: /^go-(?:linux|windows)-shard\b/, linuxRe: /Run Go tests \(Linux/i, anyRe: /Run Go tests/i },
  { key: "web", base: "web-test", linuxRe: /unit test web|Lint,\s*typecheck,\s*test|test-web|bundle budget/i, anyRe: /unit test web|Lint,\s*typecheck,\s*test|test-web|bundle budget|Run web tests/i },
];

function stepDurationSec(step) {
  if (!step?.started_at || !step?.completed_at) return null;
  const startMs = Date.parse(step.started_at), endMs = Date.parse(step.completed_at);
  return Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? Math.max(1, Math.round((endMs - startMs) / 1000)) : null;
}

export function extractCIJobDurations(jobs) {
  const best = { go: { linux: null, fb: null }, web: { linux: null, fb: null } };
  const failedJobs = [];
  for (const j of Array.isArray(jobs) ? jobs : []) {
    const name = String(j?.name || "");
    if (CI_FAILED_JOB_CONCLUSIONS.has(j?.conclusion)) failedJobs.push(name || "unknown");
    if (!Array.isArray(j?.steps)) continue;
    for (const spec of JOB_SPECS) {
      const slot = best[spec.key];
      const isLinux = name === `${spec.base} (ubuntu-latest)` || name === spec.base || (spec.linuxJobRe?.test(name) ?? false);
      const isAny = isLinux || name.startsWith(`${spec.base} (`) || name.startsWith(`${spec.base}(`) || (spec.anyJobRe?.test(name) ?? false);
      if (isLinux) {
        const sec = stepDurationSec(j.steps.find((s) => spec.linuxRe.test(s.name || "")));
        if (sec !== null) slot.linux = slot.linux === null ? sec : Math.max(slot.linux, sec);
      } else if (isAny) {
        const sec = stepDurationSec(j.steps.find((s) => spec.anyRe.test(s.name || "")));
        if (sec !== null) slot.fb = slot.fb === null ? sec : Math.max(slot.fb, sec);
      }
    }
  }
  return { goSec: best.go.linux ?? best.go.fb, webSec: best.web.linux ?? best.web.fb, failedJobs: failedJobs.sort() };
}

export async function collectCIDurations(runs, fetchJobsFn, initialCache = {}, fetchCountsFn = null, targetSha = "") {
  const list = Array.isArray(runs) ? runs : [], cache = { ...(initialCache || {}) }, seenShas = new Set();
  const pickTarget = (fn) => list.find((x) => x?.conclusion === "success" && x?.head_sha && fn(x));
  const countsTarget = fetchCountsFn ? ((targetSha && pickTarget((x) => x.head_sha === targetSha)) || pickTarget(() => true)) : null;
  let fetched = 0, countsError = false;
  for (const r of list) {
    const conclusion = String(r?.conclusion || ""), sha = r?.head_sha, attempt = r?.run_attempt || 1;
    if (!conclusion || CI_SKIPPED_CONCLUSIONS.has(conclusion) || !sha || seenShas.has(sha)) continue;
    seenShas.add(sha);
    const existing = cache[sha], isTarget = countsTarget && r.id === countsTarget.id && attempt === (countsTarget.run_attempt || 1);
    const hasNewerRun = existing && typeof r.id === "number" && r.id > (existing.runId || 0);
    const sameRunChanged = existing && r.id === existing.runId && (
      attempt > (existing.runAttempt || 1) || conclusion !== existing.conclusion || Date.parse(r.updated_at) > Date.parse(existing.at)
    );
    const needsCounts = Boolean(isTarget) && (!existing || !("goPassed" in existing) || !("webPassed" in existing) || existing.runId !== r.id || (existing.runAttempt || 1) !== attempt);
    const needsLegacyRefresh = existing && (!existing.conclusion || (existing.conclusion === "success" && (existing.webSec === 0 || existing.webSec === null)) || needsCounts);
    if (existing && !hasNewerRun && !sameRunChanged && !needsLegacyRefresh) continue;

    const jobsData = await fetchJobsFn(r.id, attempt);
    const jobs = Array.isArray(jobsData?.jobs) ? jobsData.jobs : null;
    const badJob = (j) => (j?.run_id && j.run_id !== r.id) || (j?.run_attempt && j.run_attempt !== attempt) || (j?.head_sha && j.head_sha !== sha);
    const mismatch = isTarget && (!jobs?.length || jobs.some(badJob));
    if (!jobs || mismatch) { if (isTarget) countsError = true; if (conclusion === "success") continue; }
    const { goSec, webSec, failedJobs } = extractCIJobDurations(jobs || []);
    const rawCounts = isTarget && jobs && !mismatch ? await fetchCountsFn(r, jobs) : null;
    if (rawCounts?.countsError) countsError = true;
    const { countsError: _drop, ...cleanCounts } = rawCounts || {};
    const kept = existing?.runId === r.id && (existing.runAttempt || 1) === attempt
      ? Object.fromEntries(CI_COUNT_KEYS.filter((k) => k in existing).map((k) => [k, existing[k]])) : {};
    if (goSec !== null || webSec !== null || conclusion !== "success") {
      cache[sha] = {
        runId: r.id, ...(r.run_attempt ? { runAttempt: r.run_attempt } : {}), conclusion,
        ...(failedJobs.length ? { failedJobs } : {}), ...kept, ...cleanCounts, goSec, webSec,
        totalSec: goSec !== null && webSec !== null ? goSec + webSec : null, at: r.updated_at || r.created_at,
      };
      fetched++;
    }
  }
  return { cache, fetched, countsError };
}

export function buildCiCountsSummary(ciMap, headSha, fetchOk = true, countsError = false) {
  const rows = Object.entries(ciMap || {})
    .filter(([, r]) => r?.conclusion === "success" && (r.goPassed != null || r.webPassed != null))
    .sort((a, b) => (Date.parse(b[1].at) || 0) - (Date.parse(a[1].at) || 0));
  const [measuredSha = null, r] = rows[0] || [];
  const stale = Boolean(rows.length && headSha && measuredSha !== headSha);
  const status = !fetchOk || countsError ? "error" : !rows.length ? "missing" : stale ? "stale" : "ok";
  return {
    status, headSha, measuredSha, stale,
    ...(r ? { runId: r.runId, runAttempt: r.runAttempt || 1 } : {}),
    goPassed: r?.goPassed ?? null, goSkipped: r?.goSkipped ?? null, goFailed: r?.goFailed ?? null,
    webPassed: r?.webPassed ?? null, webSkipped: r?.webSkipped ?? null, webFailed: r?.webFailed ?? null,
  };
}

async function fetchGithubJSON(urlPath) {
  const ghOut = tryGhText(["api", urlPath]);
  if (ghOut) { try { return JSON.parse(ghOut); } catch { return null; } }
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "clowder-health-collector/1.0" };
  const tok = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (tok) headers.Authorization = `Bearer ${tok}`;
  try {
    const res = await fetch(`https://api.github.com/${urlPath}`, { headers, signal: AbortSignal.timeout(10000) });
    return res.ok ? await res.json() : null;
  } catch { return null; }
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
    return { cache: applyNormalizedCiMap(cache), fetchOk: false, countsError: false };
  }
  const fetchCountsFn = (_r, jobs) => {
    const out = {};
    for (const [base, mode] of [["go-test", "go"], ["web-test", "web"]]) {
      const job = jobs.find((j) => j.name === `${base} (ubuntu-latest)` || j.name === base);
      const log = job?.id ? tryGhText(["api", `repos/${repoSlug}/actions/jobs/${job.id}/logs`]) : "";
      if (!log) { out.countsError = true; continue; }
      const c = parseTestBudgetCounts(log, mode);
      Object.assign(out, { [`${mode}Passed`]: c.passed, [`${mode}Skipped`]: c.skipped, [`${mode}Failed`]: c.failed });
    }
    return out;
  };
  const { cache: updatedCache, fetched, countsError } = await collectCIDurations(
    filterMainlineCIRuns(runsData.workflow_runs, validHashes),
    (runId, attempt = 1) => fetchGithubJSON(`repos/${repoSlug}/actions/runs/${runId}/attempts/${attempt}/jobs`),
    cache, fetchCountsFn, headSha,
  );
  cache = updatedCache;
  if (fetched > 0) {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2), "utf8");
    console.error(`[health] Fetched ${fetched} new CI duration records (total cached: ${Object.keys(cache).length}).`);
  }
  return { cache: applyNormalizedCiMap(cache), fetchOk: true, countsError };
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
  const needed = entries.filter((e) => {
    const { cat } = classifyFile(e.path);
    return BOOT_DOCS.has(e.path) || isComplexityTracked(e.path) || isNonTestSource(e.path) || cat !== "other";
  });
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
  const { cache: ciMap, fetchOk, countsError } = args.skipCI ? { cache: {}, fetchOk: true, countsError: false } : await fetchRealCIDurations(args.repoSlug, args.ciCache, args.ciLimit, validHashes, headSha);
  const ciCounts = buildCiCountsSummary(ciMap, headSha, fetchOk, countsError);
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

    for (const [a, d, oldP, newP] of c.files) {
      if (isAdrOrRulesDoc(newP) || (oldP && isAdrOrRulesDoc(oldP))) adrChanged = true;
      const isRename = oldP !== null && fileLines.has(oldP);
      const prevLoc = isRename ? fileLines.get(oldP) : (fileLines.get(newP) || 0);
      const nextVal = Math.max(0, prevLoc + a - d);
      if (isRename) {
        if (isNonTestSource(oldP)) {
          const oldSub = subsystemOf(oldP);
          subsystemLines.set(oldSub, Math.max(0, (subsystemLines.get(oldSub) || 0) - prevLoc));
          commitSubDelta.set(oldSub, (commitSubDelta.get(oldSub) || 0) - prevLoc);
        }
        if (isNonTestSource(newP)) {
          const newSub = subsystemOf(newP);
          subsystemLines.set(newSub, (subsystemLines.get(newSub) || 0) + nextVal);
          commitSubDelta.set(newSub, (commitSubDelta.get(newSub) || 0) + nextVal);
        }
        if (lastTouchIdx.has(oldP)) { lastTouchIdx.set(newP, lastTouchIdx.get(oldP)); lastTouchIdx.delete(oldP); }
        fileLines.delete(oldP);
        st.clearTracked(oldP);
      } else if (isNonTestSource(newP)) {
        const deltaLoc = nextVal - prevLoc, sub = subsystemOf(newP);
        subsystemLines.set(sub, Math.max(0, (subsystemLines.get(sub) || 0) + deltaLoc));
        if (deltaLoc !== 0) commitSubDelta.set(sub, (commitSubDelta.get(sub) || 0) + deltaLoc);
      }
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
    const { webCouplingGraph, webDepEdges } = analyzeWebImports(webImportsByFile, knownWebFiles);
    const coupling = couplingGraph.coupling + webCouplingGraph.coupling;
    const branches = goBranches + webBranches, depEdges = goDepEdges + webDepEdges;
    const routes = new Set([...serverRoutesByFile.values()].flat()).size, surface = routes + curTables;
    const bootKB = Number((bootBytes / 1024).toFixed(1));
    const complexity = computeComplexityIndex({ surface, branches, depEdges, bootKB });
    const dupSummary = dupTracker.getSummary();

    if (commitWorksetBytes > 0) pushWin(wsBytesWindow, commitWorksetBytes);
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
      maxChainDepth: couplingGraph.maxDepth, webCycleNodes: webCouplingGraph.cycleNodes,
      bootKB, wsKB, cogTokK, dupRate: dupSummary.dupRate, dupLines: dupSummary.dupLines,
      bizNet, mass20, routes, surface, adrChanged, adrChanges20: adrWindow.reduce((s, v) => s + v, 0),
      churnRate, innerFixes: countInnerFixCommits(c.body), ...(modDelta ? { modDelta } : {}),
      testSec: ci ? ci.totalSec : null, goTestSec: ci ? ci.goSec : null, webTestSec: ci ? ci.webSec : null,
      ciRunId: ci ? ci.runId : null, ciConclusion: ci ? (ci.conclusion || "success") : null,
      ...(ci?.failedJobs?.length ? { ciFailedJobs: ci.failedJobs } : {}),
    });
  }

  const topBigFiles = [...fileLines.entries()]
    .filter(([p, ln]) => { const { cat } = classifyFile(p); return (cat === "go_biz" || (cat === "web_biz" && !p.endsWith(".css"))) && ln >= 1000; })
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
  const scan = scanWorkspace(REPO_ROOT), files = new Map(scan.bizFiles);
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
    topBigFiles: topBigFiles.slice(0, 15), complexityHotspots, topDuplicates, rsi, commits: records,
  };

  fs.mkdirSync(args.outDir, { recursive: true });
  writeBrandAssets(REPO_ROOT, args.outDir);
  fs.writeFileSync(path.join(args.outDir, "metrics.json"), JSON.stringify(payload), "utf8");

  const css = fs.readFileSync(path.join(__dirname, "health.css"), "utf8");
  const js = fs.readFileSync(path.join(__dirname, "health.js"), "utf8");
  const tpl = fs.readFileSync(path.join(__dirname, "template.html"), "utf8");
  const styleTag = args.inline ? `<style>\n${css}\n</style>` : `<link rel="stylesheet" href="./health.css" />`;
  const scriptTag = args.inline ? `<script>\nconst INLINE_DATA = ${JSON.stringify(payload).replace(/<\//g, "<\\/")};\n${js}\n</script>` : `<script>const INLINE_DATA = null;</script>\n<script src="./health.js" defer></script>`;
  if (!args.inline) { fs.writeFileSync(path.join(args.outDir, "health.css"), css, "utf8"); fs.writeFileSync(path.join(args.outDir, "health.js"), js, "utf8"); }
  fs.writeFileSync(path.join(args.outDir, "index.html"), tpl.replace("<!--__HEALTH_STYLE__-->", () => styleTag).replace("<!--__HEALTH_SCRIPT__-->", () => scriptTag), "utf8");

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
