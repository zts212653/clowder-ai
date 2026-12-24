#!/usr/bin/env node
/**
 * Clowder-L Anti-Rot & System Complexity Collector (zero third-party dependencies).
 *
 * Scans first-parent commits on HEAD, tracks:
 * - Size & Test shield: LOC (Go/Web biz & test), test count, real CI test durations
 * - System Complexity (AI Cognitive Load):
 *     1) Weighted mean file LOC = sum(L^2)/sum(L) (baseline 600 LOC)
 *     2) Go + Web (TS/TSX) long functions >= 200 LOC (baseline 80)
 *     3) Go internal/* + Web web/src/* net cross-module coupling edges (excluding composition roots & shared foundations, baseline 16)
 *     4) Boot context docs AGENTS.md + DESIGN.md + CONTRIBUTING.md KB (baseline 24 KB)
 *   Combined via geometric mean -> dimensionless multiplier (1.00x baseline),
 *   plus rolling 20-commit working-set + boot-doc estimated cognitive load (k tokens).
 * - Architecture guards: monolith files (>= 1,000 LOC), SQLite tables, dependencies, rework rate, debt markers
 *
 * Usage:
 *   node scripts/health/collect.mjs [--out dist/health] [--ci-cache ~/.cache/clowder-health/ci-cache.json] [--skip-ci] [--ci-limit 100]
 *                                    [--since-commit <sha>]
 *
 * Passing `--since-commit <sha>` initializes incremental state from the full file tree of `<sha>^`
 * and replays first-parent commits from `<sha>` (inclusive) to HEAD, giving a clean post-migration
 * baseline without copying stale pre-migration history.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BOOT_DOCS,
  COMPLEXITY_BASE,
  DuplicationTracker,
  analyzeCouplingGraph,
  analyzeWebCouplingGraph,
  analyzeSourceBuffer,
  analyzeGoSources,
  buildWebModuleEdgeSet,
  classifyFile,
  computeComplexityIndex,
  countCodeDebtMarkers,
  countInnerFixCommits,
  countLines,
  countTestSkips,
  isAdrOrRulesDoc,
  isComplexityTracked,
  isDebtTracked,
  isNonTestSource,
  isTestFile,
  subsystemOf,
  topModule,
} from "./analyzer.mjs";
import { isFixCommitSubject, churnLogArgs, recentBusinessChurn } from "./churn.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function parseArgs(argv) {
  const args = {
    outDir: path.join(REPO_ROOT, "dist/health"),
    ciCache: path.join(REPO_ROOT, "dist/health/ci-cache.json"),
    benchHistory: "",
    skipCI: false,
    ciLimit: 100,
    inline: false,
    repoSlug: "zts212653/clowder-ai",
    sinceCommit: "",
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--out" && argv[i + 1]) args.outDir = path.resolve(argv[++i]);
    else if (k === "--ci-cache" && argv[i + 1]) args.ciCache = path.resolve(argv[++i]);
    else if (k === "--bench-history" && argv[i + 1]) args.benchHistory = path.resolve(argv[++i]);
    else if (k === "--skip-ci") args.skipCI = true;
    else if (k === "--inline") args.inline = true;
    else if (k === "--ci-limit" && argv[i + 1]) args.ciLimit = parseInt(argv[++i], 10) || 100;
    else if (k === "--repo" && argv[i + 1]) args.repoSlug = argv[++i];
    else if (k === "--since-commit" && argv[i + 1]) args.sinceCommit = argv[++i];
  }
  if (!args.benchHistory) {
    args.benchHistory = path.join(args.outDir, "bench-history.json");
  }
  return args;
}

export const CORE_BENCH_CPU_KEYS = [
  "BuildSummary3000Calls",
  "ACPParserLongReply",
  "HTTPListMessagesPageHeavyTools",
  "ListTopics300",
  "SearchFTS3000Messages",
];
export const CORE_BENCH_MEM_KEYS = [
  "BuildSummary3000Calls",
  "ACPParserLongReply",
  "HTTPListMessagesPageHeavyTools",
  "ListTopics300",
  "ListAttentionTopics300",
  "HTTPListTopics300",
  "HTTPInbox300",
  "SearchFTS3000Messages",
];
export const BENCH_MEM_REGRESSION_THRESHOLD = 1.1;

export function hasCoreGoMeasurement(go) {
  return CORE_BENCH_CPU_KEYS.some((k) => go?.[k]?.ns > 0) ||
    CORE_BENCH_MEM_KEYS.some((k) => go?.[k]?.bytes > 0);
}

export function loadNormalizedBenchHistory(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return [];
  }
  const list = Array.isArray(raw?.records) ? raw.records : [];
  if (list.length === 0) return [];

  // Anchor ratios at the earliest snapshot carrying core Go/Web benchmarks (= 1.00x).
  const baseGo = list.find((r) => hasCoreGoMeasurement(r?.go))?.go || null;
  const baseWeb = list.find((r) => r?.web && (
    r.web.streamScriptMs > 0 || r.web.bootDomNodes > 0 || r.web.streamHeapPeakMB > 0
  ))?.web || null;

  // Carry forward the latest measured Go/Web domain when computing composite indices so alternating
  // Go-only and Web-only commits reflect the true combined system state without artificial jumps.
  let carriedGo = null;
  let carriedWeb = null;

  return list.map((rec) => {
    const go = rec.go && typeof rec.go === "object" ? rec.go : {};
    const web = rec.web && typeof rec.web === "object" ? rec.web : {};
    if (hasCoreGoMeasurement(go)) {
      carriedGo = go;
    }
    if (web.streamScriptMs > 0 || web.bootDomNodes > 0 || web.streamHeapPeakMB > 0) {
      carriedWeb = web;
    }
    const effGo = carriedGo || go;
    const effWeb = carriedWeb || web;

    const perfRatios = [];
    if (baseGo) {
      for (const k of CORE_BENCH_CPU_KEYS) {
        if (effGo[k]?.ns > 0 && baseGo[k]?.ns > 0) perfRatios.push(effGo[k].ns / baseGo[k].ns);
      }
    }
    if (baseWeb) {
      if (effWeb.streamScriptMs > 0 && baseWeb.streamScriptMs > 0) perfRatios.push(effWeb.streamScriptMs / baseWeb.streamScriptMs);
      if (effWeb.bootDomNodes > 0 && baseWeb.bootDomNodes > 0) perfRatios.push(effWeb.bootDomNodes / baseWeb.bootDomNodes);
    }
    const perfIdx = perfRatios.length > 0
      ? Number(Math.pow(perfRatios.reduce((a, b) => a * b, 1), 1 / perfRatios.length).toFixed(2))
      : null;

    const memEntries = [];
    if (baseGo) {
      for (const k of CORE_BENCH_MEM_KEYS) {
        if (effGo[k]?.bytes > 0 && baseGo[k]?.bytes > 0) {
          const baseBytes = baseGo[k].bytes;
          const curBytes = effGo[k].bytes;
          memEntries.push({
            key: k,
            ratio: curBytes / baseBytes,
            baseBytes,
            curBytes,
            deltaBytes: curBytes - baseBytes,
          });
        }
      }
    }
    if (baseWeb && effWeb.streamHeapPeakMB > 0 && baseWeb.streamHeapPeakMB > 0) {
      const baseBytes = Math.round(baseWeb.streamHeapPeakMB * 1048576);
      const curBytes = Math.round(effWeb.streamHeapPeakMB * 1048576);
      memEntries.push({
        key: "web:streamHeapPeakMB",
        ratio: effWeb.streamHeapPeakMB / baseWeb.streamHeapPeakMB,
        baseBytes,
        curBytes,
        deltaBytes: curBytes - baseBytes,
      });
    }
    const memIdx = memEntries.length > 0
      ? Number(Math.pow(memEntries.reduce((a, e) => a * e.ratio, 1), 1 / memEntries.length).toFixed(2))
      : null;

    let worstMem = null;
    for (const e of memEntries) {
      if (!worstMem || e.ratio > worstMem.ratio) worstMem = e;
    }
    const memWorstRatio = worstMem ? Number(worstMem.ratio.toFixed(2)) : null;
    const memWorstKey = worstMem ? worstMem.key : null;
    const memWorstDeltaPct = worstMem ? Number(((worstMem.ratio - 1) * 100).toFixed(1)) : null;
    const memRegressions = memEntries
      .filter((e) => e.ratio > BENCH_MEM_REGRESSION_THRESHOLD)
      .sort((a, b) => b.ratio - a.ratio || a.key.localeCompare(b.key))
      .map((e) => ({
        key: e.key,
        ratio: Number(e.ratio.toFixed(2)),
        deltaPct: Number(((e.ratio - 1) * 100).toFixed(1)),
        baseBytes: e.baseBytes,
        curBytes: e.curBytes,
        deltaBytes: e.deltaBytes,
      }));

    return {
      hash: rec.hash || "",
      fullHash: rec.fullHash || rec.hash || "",
      tag: rec.tag || "",
      ts: Number(rec.ts) || 0,
      msg: rec.msg || "",
      env: rec.env || "",
      perfIdx,
      memIdx,
      memWorstRatio,
      memWorstKey,
      memWorstDeltaPct,
      memRegressions,
      go,
      web,
    };
  });
}

function execText(bin, args, cwd = REPO_ROOT) {
  return execFileSync(bin, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function tryExecText(bin, args, cwd = REPO_ROOT) {
  try {
    return execText(bin, args, cwd);
  } catch {
    return "";
  }
}

const KNOWN_AUTHORS = {
  zhengdong: {
    id: "zhengdong",
    name: "政东",
    handle: "@liu-zhengdong",
    avatar: "https://github.com/liu-zhengdong.png?size=80",
    color: "#2383e2",
    initials: "政",
  },
  zefeng: {
    id: "zefeng",
    name: "泽丰",
    handle: "@whutzefengxie-ops",
    avatar: "https://github.com/whutzefengxie-ops.png?size=80",
    color: "#0f7b6c",
    initials: "泽",
  },
  codex: {
    id: "codex",
    name: "Codex RD",
    handle: "AI Agent",
    avatar: "",
    color: "#84259c",
    initials: "AI",
  },
};

function normAuthor(name, email) {
  const e = (email || "").toLowerCase();
  const n = (name || "").toLowerCase();
  if (e.includes("liuzhengdong") || e.includes("liu-zhengdong") || n.includes("liuzhengdong")) {
    return "zhengdong";
  }
  if (n.includes("tokenfelix") || e.includes("whutzefeng") || n.includes("whutzefeng")) {
    return "zefeng";
  }
  if (n.includes("codex") || e.includes("codex")) {
    return "codex";
  }
  return name || "unknown";
}

/**
 * Batch-read git blobs via a single `git cat-file --batch` invocation.
 * Returns Map<spec, Buffer | null> where spec is `${commitHash}:${filePath}`.
 */
function batchReadGitBlobs(specs) {
  const result = new Map();
  if (specs.length === 0) return result;
  const uniqueSpecs = [...new Set(specs)];
  const input = uniqueSpecs.join("\0") + "\0";
  const proc = spawnSync("git", ["cat-file", "--batch", "-Z"], {
    cwd: REPO_ROOT,
    input,
    maxBuffer: 512 * 1024 * 1024,
  });
  if (proc.error) throw proc.error;
  if (proc.status !== 0) throw new Error(proc.stderr.toString());
  const buf = proc.stdout;
  let offset = 0;
  let idx = 0;
  while (offset < buf.length && idx < uniqueSpecs.length) {
    const nl = buf.indexOf(0, offset);
    if (nl === -1) break;
    const header = buf.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    const spec = uniqueSpecs[idx++];
    if (header.endsWith(" missing")) {
      result.set(spec, null);
      continue;
    }
    const parts = header.split(" ");
    const size = parseInt(parts[2], 10);
    if (Number.isNaN(size) || size < 0) {
      result.set(spec, null);
      continue;
    }
    const body = buf.subarray(offset, offset + size);
    result.set(spec, body);
    offset += size + 1; // skip trailing NUL
  }
  if (result.size !== uniqueSpecs.length) throw new Error("Incomplete git cat-file batch");
  return result;
}

function countGoDeps(hash) {
  const txt = tryExecText("git", ["show", `${hash}:go.mod`]);
  let n = 0;
  for (const ln of txt.split("\n")) {
    if (/^\t\S+\s+v/.test(ln)) n++;
  }
  return n;
}

function countWebDeps(hash) {
  const txt = tryExecText("git", ["show", `${hash}:web/package.json`]);
  if (!txt) return 0;
  try {
    const pkg = JSON.parse(txt);
    return Object.keys(pkg.dependencies || {}).length + Object.keys(pkg.devDependencies || {}).length;
  } catch {
    return 0;
  }
}

function sumGrepCounts(out, filterFn = null) {
  let sum = 0;
  for (const ln of out.split("\n")) {
    if (!ln) continue;
    const idx = ln.lastIndexOf(":");
    if (idx <= 0) continue;
    if (filterFn && !filterFn(ln.slice(0, idx))) continue;
    const n = parseInt(ln.slice(idx + 1), 10);
    if (!Number.isNaN(n)) sum += n;
  }
  return sum;
}

function countTests(hash) {
  const goOut = tryExecText("git", ["grep", "-c", "-E", "^func Test", hash, "--", "*_test.go"]);
  const webOut = tryExecText("git", [
    "grep", "-c", "-E", "(^|[^a-zA-Z0-9_])(it|test)\\(", hash, "--", "web/tests/", "web/src/",
  ]);
  const goTests = sumGrepCounts(goOut);
  const webTests = sumGrepCounts(webOut, (f) => f.includes(".test.") || f.includes(".spec.") || f.includes("/tests/"));
  return { goTests, webTests };
}

function countSnapshotDebtViaAnalyzer(hash, fileAnalysis) {
  let codeDebt = 0;
  let testSkips = 0;
  for (const [p, info] of fileAnalysis.entries()) {
    if (!isDebtTracked(p)) continue;
    codeDebt += info.codeDebtCount || 0;
    testSkips += info.testSkipCount || 0;
  }
  const candOut = tryExecText("git", [
    "grep", "-l", "-E", "TODO|FIXME|HACK|@ts-ignore|@ts-expect-error|eslint-disable|oxlint-disable|t\\.Skip",
    hash, "--", "internal/", "cmd/", "web/src/",
  ]);
  const extraSpecs = [];
  const extraPaths = [];
  for (const line of candOut.split("\n")) {
    const idx = line.indexOf(":");
    const rel = idx >= 0 ? line.slice(idx + 1).trim() : line.trim();
    if (!rel || fileAnalysis.has(rel) || !isDebtTracked(rel)) continue;
    if (!/\.(go|ts|tsx|mts|cts|js|jsx)$/.test(rel)) continue;
    extraSpecs.push(`${hash}:${rel}`);
    extraPaths.push(rel);
  }
  if (extraSpecs.length > 0) {
    const extraBlobs = batchReadGitBlobs(extraSpecs);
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

export function normalizeCacheEntry(entry) {
  if (!entry || typeof entry !== "object") return entry;
  const goSec = typeof entry.goSec === "number" && entry.goSec > 0 ? entry.goSec : null;
  const webSec = typeof entry.webSec === "number" && entry.webSec > 0 ? entry.webSec : null;
  const totalSec = goSec !== null && webSec !== null ? goSec + webSec : null;
  const conclusion = typeof entry.conclusion === "string" && entry.conclusion ? entry.conclusion : "success";
  const failedJobs = Array.isArray(entry.failedJobs) ? entry.failedJobs.filter(Boolean) : [];
  return {
    ...entry,
    conclusion,
    ...(failedJobs.length > 0 ? { failedJobs } : {}),
    goSec,
    webSec,
    totalSec,
  };
}

const CI_SKIPPED_CONCLUSIONS = new Set(["cancelled", "skipped"]);
const CI_FAILED_JOB_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);
const GO_STEP_LINUX_RE = /Run Go tests \(Linux/i;
const GO_STEP_ANY_RE = /Run Go tests/i;
const WEB_STEP_LINUX_RE = /unit test web|Lint,\s*typecheck,\s*test|test-web|bundle budget/i;
const WEB_STEP_ANY_RE = /unit test web|Lint,\s*typecheck,\s*test|test-web|bundle budget|Run web tests/i;

function stepDurationSec(step) {
  if (!step?.started_at || !step?.completed_at) return null;
  const startMs = Date.parse(step.started_at);
  const endMs = Date.parse(step.completed_at);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
  return Math.max(1, Math.round((endMs - startMs) / 1000));
}

/**
 * Extract Go/Web test step durations and failed job names from a GitHub Actions jobs list.
 * Supports both legacy flat job names (`web-test`) and matrix job names
 * (`web-test (ubuntu-latest)` / `web-test (windows-latest)`), preferring ubuntu-latest for
 * apples-to-apples timing trends while falling back to other matrix variants if needed.
 */
export function extractCIJobDurations(jobs) {
  let goSecLinux = null;
  let goSecFallback = null;
  let webSecLinux = null;
  let webSecFallback = null;
  const failedJobs = [];

  for (const j of Array.isArray(jobs) ? jobs : []) {
    const name = String(j?.name || "");
    if (CI_FAILED_JOB_CONCLUSIONS.has(j?.conclusion)) {
      failedJobs.push(name || "unknown");
    }
    if (!Array.isArray(j?.steps)) continue;

    const isLinuxGo = name === "go-test (ubuntu-latest)" || name === "go-test";
    const isAnyGo = isLinuxGo || /^go-test\s*\(/.test(name);
    if (isLinuxGo) {
      const st = j.steps.find((s) => GO_STEP_LINUX_RE.test(s.name || ""));
      const sec = stepDurationSec(st);
      if (sec !== null) goSecLinux = sec;
    } else if (isAnyGo && goSecFallback === null) {
      const st = j.steps.find((s) => GO_STEP_ANY_RE.test(s.name || ""));
      const sec = stepDurationSec(st);
      if (sec !== null) goSecFallback = sec;
    }

    const isLinuxWeb = name === "web-test (ubuntu-latest)" || name === "web-test";
    const isAnyWeb = isLinuxWeb || /^web-test\s*\(/.test(name);
    if (isLinuxWeb) {
      const st = j.steps.find((s) => WEB_STEP_LINUX_RE.test(s.name || ""));
      const sec = stepDurationSec(st);
      if (sec !== null) webSecLinux = sec;
    } else if (isAnyWeb && webSecFallback === null) {
      const st = j.steps.find((s) => WEB_STEP_ANY_RE.test(s.name || ""));
      const sec = stepDurationSec(st);
      if (sec !== null) webSecFallback = sec;
    }
  }

  failedJobs.sort();
  return {
    goSec: goSecLinux ?? goSecFallback,
    webSec: webSecLinux ?? webSecFallback,
    failedJobs,
  };
}

/**
 * Merge completed CI workflow runs (including failed runs, excluding cancelled/skipped)
 * into a SHA-keyed cache. Processes newest run per SHA first so a later re-run supersedes
 * an earlier attempt without losing failure visibility.
 */
export async function collectCIDurations(runs, fetchJobsFn, initialCache = {}) {
  const cache = { ...(initialCache || {}) };
  const seenShas = new Set();
  let fetched = 0;

  for (const r of Array.isArray(runs) ? runs : []) {
    const conclusion = String(r?.conclusion || "");
    if (!conclusion || CI_SKIPPED_CONCLUSIONS.has(conclusion)) continue;
    const sha = r?.head_sha;
    if (!sha || seenShas.has(sha)) continue;
    seenShas.add(sha);

    const existing = cache[sha];
    const hasNewerRun = existing && typeof r.id === "number" && r.id > (existing.runId || 0);
    const sameRunChanged = existing && r.id === existing.runId && (
      r.run_attempt > (existing.runAttempt || 1) ||
      conclusion !== existing.conclusion ||
      Date.parse(r.updated_at) > Date.parse(existing.at)
    );
    const needsLegacyRefresh = existing && (
      !existing.conclusion ||
      (existing.conclusion === "success" && (existing.webSec === 0 || existing.webSec === null))
    );
    if (existing && !hasNewerRun && !sameRunChanged && !needsLegacyRefresh) continue;

    const jobsData = await fetchJobsFn(r.id);
    const jobs = Array.isArray(jobsData?.jobs) ? jobsData.jobs : null;
    if (!jobs && conclusion === "success") continue;

    const { goSec, webSec, failedJobs } = extractCIJobDurations(jobs || []);
    if (goSec !== null || webSec !== null || conclusion !== "success") {
      cache[sha] = {
        runId: r.id,
        ...(r.run_attempt ? { runAttempt: r.run_attempt } : {}),
        conclusion,
        ...(failedJobs.length > 0 ? { failedJobs } : {}),
        goSec,
        webSec,
        totalSec: goSec !== null && webSec !== null ? goSec + webSec : null,
        at: r.updated_at || r.created_at,
      };
      fetched++;
    }
  }

  return { cache, fetched };
}

async function fetchGithubJSON(urlPath) {
  const ghOut = tryExecText("gh", ["api", urlPath]);
  if (ghOut) {
    try {
      return JSON.parse(ghOut);
    } catch {
      return null;
    }
  }
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "clowder-health-collector/1.0",
  };
  const tok = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (tok) headers.Authorization = `Bearer ${tok}`;
  try {
    const res = await fetch(`https://api.github.com/${urlPath}`, {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function applyNormalizedCiMap(cache) {
  const out = {};
  for (const sha of Object.keys(cache || {})) {
    out[sha] = normalizeCacheEntry(cache[sha]);
  }
  return out;
}

export function buildCIWorkflowRunsPath(repoSlug, limit) {
  const perPage = Math.min(100, Math.max(1, Number(limit) || 100));
  return `repos/${repoSlug}/actions/workflows/ci.yml/runs?branch=main&event=push&status=completed&per_page=${perPage}`;
}

/**
 * Keep only push-triggered runs whose head commit belongs to the analyzed first-parent history.
 * This drops stale pre-migration v1 runs (no Go/Web jobs) and fork PR runs that share the branch query.
 */
export function filterMainlineCIRuns(runs, validHashes) {
  if (!Array.isArray(runs)) return [];
  const valid = validHashes instanceof Set ? validHashes : new Set(validHashes || []);
  return runs.filter((r) => r && typeof r.head_sha === "string" && valid.has(r.head_sha));
}

async function fetchRealCIDurations(repoSlug, cachePath, limit, validHashes) {
  let cache = {};
  if (fs.existsSync(cachePath)) {
    try {
      cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    } catch {
      cache = {};
    }
  }

  const runsData = await fetchGithubJSON(buildCIWorkflowRunsPath(repoSlug, limit));
  if (!runsData || !Array.isArray(runsData.workflow_runs)) {
    console.error("[health] GitHub Actions API unavailable; using cached CI durations only.");
    return applyNormalizedCiMap(cache);
  }

  const { cache: updatedCache, fetched } = await collectCIDurations(
    filterMainlineCIRuns(runsData.workflow_runs, validHashes),
    (runId) => fetchGithubJSON(`repos/${repoSlug}/actions/runs/${runId}/jobs`),
    cache,
  );
  cache = updatedCache;

  // Persist raw cache WITHOUT overwriting unrefreshed legacy webSec: 0/null entries,
  // so partial API failures keep their retry eligibility on the next run.
  if (fetched > 0) {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2), "utf8");
    console.error(`[health] Fetched ${fetched} new CI duration records (total cached: ${Object.keys(cache).length}).`);
  }
  return applyNormalizedCiMap(cache);
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function buildFallbackEmblemSvg() {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">` +
    `<circle cx="32" cy="32" r="31" fill="#171918" stroke="#d88d5d" stroke-opacity="0.72" stroke-width="2"/>` +
    `<circle cx="32" cy="32" r="27" stroke="#4dab9a" stroke-opacity="0.48" stroke-width="1.2" stroke-dasharray="3 3"/>` +
    `<path d="M18 36.5h4.5l3.2-12.5 5.3 8.5 5.3-8.5 3.2 12.5H46" stroke="#e8a26b" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<circle cx="46" cy="36.5" r="3.2" fill="#4dab9a"/>` +
    `</svg>`
  );
}

function writeBrandAssets(repoRoot, outDir) {
  const pubDir = path.join(repoRoot, "web/public");
  const copyList = ["favicon.ico", "favicon-32x32.png", "apple-touch-icon.png", "icon-192.png"];
  for (const name of copyList) {
    const src = path.join(pubDir, name);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(outDir, name));
    }
  }

  // Generate self-contained observatory emblem favicon.svg (embeds 32x32 PNG data URI when available).
  const favPngPath = path.join(pubDir, "favicon-32x32.png");
  let faviconSvg;
  if (fs.existsSync(favPngPath)) {
    const b64 = fs.readFileSync(favPngPath).toString("base64");
    faviconSvg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
      `<defs><clipPath id="emblemClip"><circle cx="32" cy="32" r="26"/></clipPath></defs>` +
      `<circle cx="32" cy="32" r="31" fill="#171918" stroke="#d88d5d" stroke-opacity="0.72" stroke-width="2"/>` +
      `<circle cx="32" cy="32" r="28" fill="none" stroke="#4dab9a" stroke-opacity="0.45" stroke-width="1" stroke-dasharray="3 3"/>` +
      `<image href="data:image/png;base64,${b64}" x="5" y="5" width="54" height="54" clip-path="url(#emblemClip)"/>` +
      `</svg>`;
  } else {
    faviconSvg = buildFallbackEmblemSvg();
  }
  fs.writeFileSync(path.join(outDir, "favicon.svg"), faviconSvg, "utf8");
}

function resolveCommit(ref) {
  return tryExecText("git", ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
}

function resolveSinceCommit(ref) {
  const commit = resolveCommit(ref);
  if (!commit) throw new Error(`--since-commit ${ref} is not a valid commit`);
  const parent = resolveCommit(`${commit}^`);
  if (!parent) {
    // Root commit: it must be the root of HEAD's first-parent chain; there is no parent tree to seed.
    const firstParentRoot = tryExecText("git", ["rev-list", "--first-parent", "--max-parents=0", "HEAD"]).trim();
    if (firstParentRoot !== commit) {
      throw new Error(`--since-commit ${ref} is not on the first-parent history of HEAD`);
    }
    return { commit, parent: "" };
  }
  const isAncestor = spawnSync("git", ["merge-base", "--is-ancestor", commit, "HEAD"], {
    cwd: REPO_ROOT,
    stdio: "ignore",
  }).status === 0;
  const after = Number(tryExecText("git", ["rev-list", "--first-parent", "--count", `${commit}..HEAD`]).trim());
  const inclusive = Number(tryExecText("git", ["rev-list", "--first-parent", "--count", `${commit}^..HEAD`]).trim());
  if (!isAncestor || inclusive !== after + 1) {
    throw new Error(`--since-commit ${ref} is not on the first-parent history of HEAD`);
  }
  return { commit, parent };
}

function listTreeBlobs(commit) {
  const out = execText("git", ["ls-tree", "-r", "-z", commit]);
  const entries = [];
  for (const record of out.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(" ");
    const filePath = record.slice(tab + 1);
    if (meta[1] !== "blob" || !meta[2]) continue;
    entries.push({ sha: meta[2], path: filePath });
  }
  return entries;
}

function isCodeCategory(filePath) {
  const { cat } = classifyFile(filePath);
  return cat === "go_biz" || cat === "go_test" || cat === "web_biz" || cat === "web_test";
}

function needsBaseBlob(filePath) {
  return BOOT_DOCS.has(filePath) || isComplexityTracked(filePath) || isNonTestSource(filePath) || isCodeCategory(filePath);
}

/**
 * Seed the incremental state with the full tree of `<since>^` so replaying `<since>..HEAD`
 * yields the same HEAD metrics as a full-history replay. Only source/text files that can
 * affect tracked metrics are batch-read; historical binary/media assets are skipped.
 */
function applyBaseTreeState(baseCommit, state) {
  const entries = listTreeBlobs(baseCommit);
  const needed = entries.filter((e) => needsBaseBlob(e.path));
  const blobs = batchReadGitBlobs(needed.map((e) => e.sha));
  const goBuffers = new Map();
  for (const e of needed) {
    if (!isComplexityTracked(e.path)) continue;
    const buf = blobs.get(e.sha);
    if (buf) goBuffers.set(`${baseCommit}:${e.path}`, buf);
  }
  const go = analyzeGoSources(goBuffers, { historical: true });
  for (const e of needed) {
    const buf = blobs.get(e.sha);
    if (!buf) continue;
    const lines = countLines(buf.toString("utf8"));
    if (lines > 0) state.fileLines.set(e.path, lines);
    if (!isComplexityTracked(e.path)) continue;
    const key = `${baseCommit}:${e.path}`;
    const info = analyzeSourceBuffer(e.path, buf, go.get(key));
    if (!info) continue;
    state.fileAnalysis.set(e.path, info);
    if (info.httpRoutes && info.httpRoutes.length > 0) state.serverRoutesByFile.set(e.path, info.httpRoutes);
    if (info.sqliteTables && info.sqliteTables.length > 0) {
      const pkg = topModule(e.path);
      state.sqliteTablesByFile.set(e.path, info.sqliteTables.map((t) => `${pkg}::${t}`));
    }
    if (!BOOT_DOCS.has(e.path)) {
      state.dupTracker.updateFile(e.path, info.dup);
      const { cat } = classifyFile(e.path);
      if (cat === "web_biz") {
        state.knownWebFiles.add(e.path);
        if (info.webImports && info.webImports.length > 0) state.webImportsByFile.set(e.path, info.webImports);
      }
    }
  }
  for (const [p, ln] of state.fileLines.entries()) {
    if (ln <= 0 || !isNonTestSource(p)) continue;
    const sub = subsystemOf(p);
    state.subsystemLines.set(sub, (state.subsystemLines.get(sub) || 0) + ln);
  }
}

async function main() {
  const t0 = Date.now();
  const args = parseArgs(process.argv);

  const since = args.sinceCommit ? resolveSinceCommit(args.sinceCommit) : null;
  const logArgs = [
    "log", "--first-parent", "--reverse",
    "--format=@@@%H%x00%h%x00%at%x00%an%x00%ae%x00%s%x00%b",
    "--numstat", "-z",
  ];
  if (since) {
    logArgs.push(since.parent ? `${since.parent}..HEAD` : "HEAD");
  }
  const rawLog = execText("git", logArgs);

  // With -z renames carry separate old and new paths. Never parse displayed path text.
  const commitsRaw = [];
  const fields = rawLog.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (!field) continue;
    if (field.startsWith("@@@")) {
      commitsRaw.push({
        hash: field.slice(3), short: fields[++i], ts: Number(fields[++i]),
        authorRaw: fields[++i], emailRaw: fields[++i], subject: fields[++i],
        body: fields[++i] || "", files: [],
      });
      continue;
    }
    const match = field.match(/^\n?([\d-]+)\t([\d-]+)\t([\s\S]*)$/);
    if (!match) throw new Error("Unexpected git numstat record");
    const [, a, d, path] = match;
    const oldP = path ? null : fields[++i];
    const newP = path || fields[++i];
    commitsRaw.at(-1).files.push([Number(a) || 0, Number(d) || 0, oldP, newP]);
  }
  const validHashes = new Set(commitsRaw.map((c) => c.hash));

  // Collect all (commit:path) specs needed for incremental complexity analysis in ONE batch git call
  const blobSpecs = [];
  for (const c of commitsRaw) {
    for (const [, , , newP] of c.files) {
      if (isComplexityTracked(newP)) {
        blobSpecs.push(`${c.hash}:${newP}`);
      }
    }
  }
  const tBatch = Date.now();
  const blobs = batchReadGitBlobs(blobSpecs);
  const go = analyzeGoSources(blobs, { historical: true });
  console.error(`[health] Batch-read ${blobs.size} tracked blobs in ${((Date.now() - tBatch) / 1000).toFixed(2)}s`);

  const ciMap = args.skipCI ? {} : await fetchRealCIDurations(args.repoSlug, args.ciCache, args.ciLimit, validHashes);

  const authors = { ...KNOWN_AUTHORS };
  const fileLines = new Map();
  const fileAnalysis = new Map(); // filePath -> analyzeBlob result
  const knownWebFiles = new Set();
  const webImportsByFile = new Map();
  const dupTracker = new DuplicationTracker();

  let curGoDeps = 0;
  let curWebDeps = 0;
  let curTables = 0;
  let curGoTests = 0;
  let curWebTests = 0;
  let curDebt = 0;
  let curCodeDebt = 0;
  let curTestSkips = 0;

  const n = commitsRaw.length;
  const sampleIndices = new Set();
  for (let i = 0; i < n; i += 8) sampleIndices.add(i);
  for (let i = Math.max(0, n - 25); i < n; i++) sampleIndices.add(i);
  sampleIndices.add(n - 1);

  const fixWindow = [];
  const reworkWindow = [];
  const recentBizFilesWindow = [];
  const wsBytesWindow = [];
  const bizNetWindow = [];
  const churnWindow = []; // [{ bizAdd, shortDel }] over trailing 20 commits
  const adrWindow = []; // [0|1] over trailing 20 commits
  const lastTouchIdx = new Map(); // non-test source filePath -> last commit idx
  const subsystemLines = new Map(); // subsystem -> live non-test source LOC
  const serverRoutesByFile = new Map(); // internal/server/*.go -> string[]
  const sqliteTablesByFile = new Map(); // internal/**/*.go -> string[] ("pkg::table")
  const records = [];
  // numstat alone cannot distinguish deletion from editing a file down to zero lines.
  const recentChurn = recentBusinessChurn(execText("git", churnLogArgs), classifyFile);

  if (since && since.parent) {
    applyBaseTreeState(since.parent, {
      fileLines,
      fileAnalysis,
      knownWebFiles,
      webImportsByFile,
      dupTracker,
      subsystemLines,
      serverRoutesByFile,
      sqliteTablesByFile,
    });
    console.error(`[health] Initialized baseline state from ${since.parent.slice(0, 8)} (${commitsRaw.length} commits replayed).`);
  }

  for (let idx = 0; idx < n; idx++) {
    const c = commitsRaw[idx];
    let addedCode = 0;
    let deletedCode = 0;
    let bizAdd = 0;
    let bizDel = 0;
    let shortDel = 0;
    let adrChanged = false;
    let commitWorksetBytes = 0;
    const modules = new Set();
    const commitSubDelta = new Map();
    let touchedGoMod = false;
    let touchedPkg = false;
    const touchedBizFiles = new Set();
    const touchedNonTestFiles = new Set();

    for (const [a, d, oldP, newP] of c.files) {
      if (isAdrOrRulesDoc(newP) || (oldP && isAdrOrRulesDoc(oldP))) {
        adrChanged = true;
      }
      const prevLoc = oldP !== null && fileLines.has(oldP) ? fileLines.get(oldP) : (fileLines.get(newP) || 0);
      let nextVal;
      if (oldP !== null && fileLines.has(oldP)) {
        nextVal = Math.max(0, prevLoc + a - d);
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
        if (lastTouchIdx.has(oldP)) {
          lastTouchIdx.set(newP, lastTouchIdx.get(oldP));
          lastTouchIdx.delete(oldP);
        }
        fileLines.delete(oldP);
        fileAnalysis.delete(oldP);
        serverRoutesByFile.delete(oldP);
        sqliteTablesByFile.delete(oldP);
        knownWebFiles.delete(oldP);
        webImportsByFile.delete(oldP);
        dupTracker.updateFile(oldP, null);
      } else {
        nextVal = Math.max(0, prevLoc + a - d);
        if (isNonTestSource(newP)) {
          const deltaLoc = nextVal - prevLoc;
          const sub = subsystemOf(newP);
          subsystemLines.set(sub, Math.max(0, (subsystemLines.get(sub) || 0) + deltaLoc));
          if (deltaLoc !== 0) {
            commitSubDelta.set(sub, (commitSubDelta.get(sub) || 0) + deltaLoc);
          }
        }
      }
      if (nextVal === 0) {
        fileLines.delete(newP);
      } else {
        fileLines.set(newP, nextVal);
      }

      if (isNonTestSource(newP)) {
        bizAdd += a;
        bizDel += d;
        const prevTouch = lastTouchIdx.get(newP);
        if (prevTouch !== undefined && idx - prevTouch <= 15 && d > 0) {
          shortDel += d;
        }
        touchedNonTestFiles.add(newP);
      }

      if (isComplexityTracked(newP)) {
        const key = `${c.hash}:${newP}`;
        const buf = blobs.get(key);
        if (!buf) {
          fileAnalysis.delete(newP);
          serverRoutesByFile.delete(newP);
          sqliteTablesByFile.delete(newP);
          knownWebFiles.delete(newP);
          webImportsByFile.delete(newP);
          dupTracker.updateFile(newP, null);
        } else {
          const info = analyzeSourceBuffer(newP, buf, go.get(key));
          fileAnalysis.set(newP, info);
          if (info.httpRoutes && info.httpRoutes.length > 0) {
            serverRoutesByFile.set(newP, info.httpRoutes);
          } else {
            serverRoutesByFile.delete(newP);
          }
          if (info.sqliteTables && info.sqliteTables.length > 0) {
            const pkg = topModule(newP);
            sqliteTablesByFile.set(newP, info.sqliteTables.map((t) => `${pkg}::${t}`));
          } else {
            sqliteTablesByFile.delete(newP);
          }
          if (!BOOT_DOCS.has(newP)) {
            commitWorksetBytes += info.bytes;
            dupTracker.updateFile(newP, info.dup);
            const { cat } = classifyFile(newP);
            if (cat === "web_biz") {
              knownWebFiles.add(newP);
              if (info.webImports && info.webImports.length > 0) webImportsByFile.set(newP, info.webImports);
              else webImportsByFile.delete(newP);
            }
          }
        }
      }

      const { cat, isCode } = classifyFile(newP);
      if (isCode) {
        addedCode += a;
        deletedCode += d;
        modules.add(topModule(newP));
      }
      if (cat === "go_biz" || cat === "web_biz") {
        touchedBizFiles.add(newP);
      }
      if (newP === "go.mod") touchedGoMod = true;
      if (newP === "web/package.json") touchedPkg = true;
    }
    for (const f of touchedNonTestFiles) lastTouchIdx.set(f, idx);

    if (idx === 0 || touchedGoMod) curGoDeps = countGoDeps(c.hash);
    if (idx === 0 || touchedPkg) curWebDeps = countWebDeps(c.hash);
    const tableSet = new Set();
    for (const list of sqliteTablesByFile.values()) {
      for (const t of list) tableSet.add(t);
    }
    curTables = tableSet.size;
    if (sampleIndices.has(idx)) {
      const snap = countTests(c.hash);
      const debtSnap = countSnapshotDebtViaAnalyzer(c.hash, fileAnalysis);
      curGoTests = snap.goTests;
      curWebTests = snap.webTests;
      curCodeDebt = debtSnap.codeDebt;
      curTestSkips = debtSnap.testSkips;
      curDebt = debtSnap.debt;
    }

    // Aggregate file line metrics + weighted file LOC
    let goBiz = 0, goTest = 0, webBiz = 0, webTest = 0;
    let bigFiles = 0, maxLoc = 0, maxFile = "";
    let bizNonCssSum = 0, bizNonCssSqSum = 0;

    for (const [p, ln] of fileLines.entries()) {
      const { cat } = classifyFile(p);
      if (cat === "go_biz") {
        goBiz += ln;
        bizNonCssSum += ln;
        bizNonCssSqSum += ln * ln;
        if (ln >= 1000) bigFiles++;
        if (ln > maxLoc) { maxLoc = ln; maxFile = p; }
      } else if (cat === "go_test") {
        goTest += ln;
      } else if (cat === "web_biz") {
        webBiz += ln;
        if (!p.endsWith(".css")) {
          bizNonCssSum += ln;
          bizNonCssSqSum += ln * ln;
          if (ln >= 1000) bigFiles++;
          if (ln > maxLoc) { maxLoc = ln; maxFile = p; }
        }
      } else if (cat === "web_test") {
        webTest += ln;
      }
    }

    // Aggregate structural complexity factors from live fileAnalysis map
    let goLongFuncs = 0;
    let webLongFuncs = 0;
    let bootBytes = 0;
    const edgeSet = new Set();
    for (const [p, info] of fileAnalysis.entries()) {
      if (BOOT_DOCS.has(p)) {
        bootBytes += info.bytes;
      } else {
        goLongFuncs += info.goLongFuncs || 0;
        webLongFuncs += info.webLongFuncs || 0;
        for (const e of info.edges) edgeSet.add(e);
      }
    }
    const totalLongFuncs = goLongFuncs + webLongFuncs;

    const wFileLoc = bizNonCssSum > 0 ? Math.round(bizNonCssSqSum / bizNonCssSum) : 0;
    const couplingGraph = analyzeCouplingGraph(edgeSet);
    const goCoupling = couplingGraph.coupling;
    const totalCoupling = couplingGraph.totalEdges;
    const maxChainDepth = couplingGraph.maxDepth;
    const webEdgeSet = buildWebModuleEdgeSet(webImportsByFile, knownWebFiles);
    const webCouplingGraph = analyzeWebCouplingGraph(webEdgeSet);
    const webCoupling = webCouplingGraph.coupling;
    const webTotalCoupling = webCouplingGraph.totalEdges;
    const webCycleNodes = webCouplingGraph.cycleNodes;
    const coupling = goCoupling + webCoupling;
    const bootKB = Number((bootBytes / 1024).toFixed(1));

    const complexity = computeComplexityIndex({ wFileLoc, longFuncs: totalLongFuncs, coupling, bootKB });
    const dupSummary = dupTracker.getSummary();

    // Rolling 20-commit working set cognitive load estimate (k tokens)
    if (commitWorksetBytes > 0) {
      wsBytesWindow.push(commitWorksetBytes);
      if (wsBytesWindow.length > 20) wsBytesWindow.shift();
    }
    const medWsBytes = median(wsBytesWindow);
    const bootTok = bootBytes / 2.4;
    const wsTok = medWsBytes / 3.5;
    const cogTokK = Number(((bootTok + wsTok) / 1000).toFixed(1));
    const wsKB = Number((commitWorksetBytes / 1024).toFixed(1));

    const bizLoc = goBiz + webBiz;
    const testLoc = goTest + webTest;
    const totalLoc = bizLoc + testLoc;
    const testRatio = bizLoc > 0 ? Number(((testLoc / bizLoc) * 100).toFixed(1)) : 0;

    const subj = c.subject || "";
    const isFix = isFixCommitSubject(subj);
    const isRefactor = /^(refactor|chore|cleanup|simplify)(\(|:|\s)/i.test(subj) || (addedCode - deletedCode < -80);
    // Rolling 20-commit rework rate: fraction of commits in the trailing 20-commit window
    // that are fix commits touching any non-test source file also modified within the
    // preceding 20 commits (denominator = trailing window length, max 20 -> 5% step).
    let isRework = false;
    if (isFix && touchedBizFiles.size > 0) {
      outer: for (const f of touchedBizFiles) {
        for (const prevSet of recentBizFilesWindow) {
          if (prevSet.has(f)) {
            isRework = true;
            break outer;
          }
        }
      }
    }
    recentBizFilesWindow.push(touchedBizFiles);
    if (recentBizFilesWindow.length > 20) recentBizFilesWindow.shift();
    fixWindow.push(isFix ? 1 : 0);
    if (fixWindow.length > 20) fixWindow.shift();
    reworkWindow.push(isRework ? 1 : 0);
    if (reworkWindow.length > 20) reworkWindow.shift();
    const fixRate = Number(((fixWindow.reduce((s, v) => s + v, 0) / fixWindow.length) * 100).toFixed(1));
    const reworkRate = Number(((reworkWindow.reduce((s, v) => s + v, 0) / reworkWindow.length) * 100).toFixed(1));

    // Conserved quantities (format- & title-invariant):
    // 1. Trailing 20-commit non-test source mass delta (all languages)
    const bizNet = bizAdd - bizDel;
    bizNetWindow.push(bizNet);
    if (bizNetWindow.length > 20) bizNetWindow.shift();
    const mass20 = bizNetWindow.reduce((s, v) => s + v, 0);

    // 2. Public backend surface (unique HTTP routes + SQLite tables) & ADR/rules doc touches
    const routeSet = new Set();
    for (const list of serverRoutesByFile.values()) {
      for (const r of list) routeSet.add(r);
    }
    const routes = routeSet.size;
    const surface = routes + curTables;
    adrWindow.push(adrChanged ? 1 : 0);
    if (adrWindow.length > 20) adrWindow.shift();
    const adrChanges20 = adrWindow.reduce((s, v) => s + v, 0);

    // 3. Physical short-term overwrite rate (deletions on recently touched non-test files / added biz lines)
    churnWindow.push({ bizAdd, shortDel });
    if (churnWindow.length > 20) churnWindow.shift();
    const winBizAdd = churnWindow.reduce((s, x) => s + x.bizAdd, 0);
    const winShortDel = churnWindow.reduce((s, x) => s + x.shortDel, 0);
    const churnRate = winBizAdd > 0
      ? Number(Math.min(100, (winShortDel / winBizAdd) * 100).toFixed(1))
      : 0;
    const innerFixes = countInnerFixCommits(c.body);

    // Sparse per-subsystem non-test LOC delta (only non-trivial deltas >= 20 lines)
    let modDelta = null;
    for (const [sub, dv] of commitSubDelta.entries()) {
      if (Math.abs(dv) >= 20) {
        if (!modDelta) modDelta = {};
        modDelta[sub] = dv;
      }
    }

    const aid = normAuthor(c.authorRaw, c.emailRaw);
    if (!authors[aid]) {
      authors[aid] = {
        id: aid,
        name: c.authorRaw || aid,
        handle: "",
        avatar: "",
        color: "#c47f17",
        initials: (c.authorRaw || aid).slice(0, 1).toUpperCase(),
      };
    }

    const ci = ciMap[c.hash] || null;
    records.push({
      i: idx + 1,
      hash: c.hash,
      h: c.short,
      ts: c.ts,
      a: aid,
      s: subj,
      add: addedCode,
      del: deletedCode,
      net: addedCode - deletedCode,
      files: c.files.length,
      mods: modules.size,
      goBiz,
      goTest,
      webBiz,
      webTest,
      total: totalLoc,
      testRatio,
      bigFiles,
      maxLoc,
      maxFile,
      tables: curTables,
      deps: curGoDeps + curWebDeps,
      goDeps: curGoDeps,
      webDeps: curWebDeps,
      tests: curGoTests + curWebTests,
      goTests: curGoTests,
      webTests: curWebTests,
      debt: curDebt,
      codeDebt: curCodeDebt,
      testSkips: curTestSkips,
      fixRate,
      reworkRate,
      isFix,
      isRework,
      isRefactor,
      // System complexity & cognitive load fields
      complexity,
      wFileLoc,
      longFuncs: totalLongFuncs,
      goLongFuncs,
      webLongFuncs,
      coupling,
      goCoupling,
      webCoupling,
      totalCoupling,
      webTotalCoupling,
      maxChainDepth,
      webCycleNodes,
      bootKB,
      wsKB,
      cogTokK,
      dupRate: dupSummary.dupRate,
      dupLines: dupSummary.dupLines,
      // Conserved physical quantities (language-agnostic mass, public surface, title-free churn)
      bizNet,
      mass20,
      routes,
      surface,
      adrChanged,
      adrChanges20,
      churnRate,
      innerFixes,
      ...(modDelta ? { modDelta } : {}),
      // Real CI timings & status
      testSec: ci ? ci.totalSec : null,
      goTestSec: ci ? ci.goSec : null,
      webTestSec: ci ? ci.webSec : null,
      ciRunId: ci ? ci.runId : null,
      ciConclusion: ci ? (ci.conclusion || "success") : null,
      ...(ci?.failedJobs?.length ? { ciFailedJobs: ci.failedJobs } : {}),
    });
  }

  // Final HEAD top monolith files
  const topBigFiles = [];
  for (const [p, ln] of fileLines.entries()) {
    const { cat } = classifyFile(p);
    if ((cat === "go_biz" || (cat === "web_biz" && !p.endsWith(".css"))) && ln >= 1000) {
      topBigFiles.push({ path: p, loc: ln, kind: cat === "go_biz" ? "Go" : "Web" });
    }
  }
  topBigFiles.sort((a, b) => b.loc - a.loc);

  // Final HEAD complexity hotspots (longest Go & Web functions + heaviest React state components)
  const goFuncHotspots = [];
  const webFuncHotspots = [];
  const webStateHotspots = [];
  for (const [p, info] of fileAnalysis.entries()) {
    if (info.goFuncDetails && info.goFuncDetails.length > 0) {
      for (const fn of info.goFuncDetails) {
        goFuncHotspots.push({
          kind: "Go 函数",
          path: p,
          line: fn.line,
          label: `${fn.displayName}()`,
          metric: `${fn.loc.toLocaleString("zh-CN")} 行`,
          score: fn.loc,
          severity: fn.loc >= 300 ? "high" : "med",
        });
      }
    }
    if (info.webFuncDetails && info.webFuncDetails.length > 0) {
      for (const fn of info.webFuncDetails) {
        webFuncHotspots.push({
          kind: "Web 函数",
          path: p,
          line: fn.line,
          label: `${fn.displayName}()`,
          metric: `${fn.loc.toLocaleString("zh-CN")} 行`,
          score: fn.loc,
          severity: fn.loc >= 300 ? "high" : "med",
        });
      }
    }
    const totalStates = info.states + (info.refs || 0);
    if ((totalStates + info.effects) >= 15) {
      webStateHotspots.push({
        kind: "Web 状态",
        path: p,
        line: 1,
        label: p.split("/").pop(),
        metric: `${info.states} state · ${info.refs || 0} ref · ${info.effects} effect`,
        score: (totalStates + info.effects) * 12,
        severity: totalStates >= 25 ? "high" : "med",
      });
    }
  }
  goFuncHotspots.sort((a, b) => b.score - a.score);
  webFuncHotspots.sort((a, b) => b.score - a.score);
  webStateHotspots.sort((a, b) => b.score - a.score);
  const complexityHotspots = [...goFuncHotspots.slice(0, 6), ...webFuncHotspots.slice(0, 8), ...webStateHotspots.slice(0, 4)]
    .sort((a, b) => b.score - a.score)
    .slice(0, 12);

  const topDuplicates = dupTracker.getTopPairs({ top: 15 });

  const fixHotspots = [...recentChurn.entries()]
    .filter(([p, v]) => v.fixCount > 0 && fileLines.has(p))
    .map(([p, v]) => ({
      path: p,
      fixCount: v.fixCount,
      reworkCount: v.reworkCount,
      totalCount: v.totalCount,
      loc: fileLines.get(p) || 0,
    }))
    .sort((a, b) => b.fixCount - a.fixCount || b.totalCount - a.totalCount || a.path.localeCompare(b.path))
    .slice(0, 8);

  const benchHistory = loadNormalizedBenchHistory(args.benchHistory);
  const rsi = buildRsiSummary({
    repoRoot: REPO_ROOT,
    fileLines,
    topBigFiles,
    topDuplicates,
    fixHotspots,
    benchHistory,
  });

  const subsystemLocs = Object.fromEntries(
    [...subsystemLines.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1])
  );

  const ciMeasuredCount = records.filter((r) => r.testSec !== null || r.goTestSec !== null || r.webTestSec !== null).length;
  const ciFailedCount = records.filter((r) => r.ciConclusion && r.ciConclusion !== "success").length;
  const payload = {
    repo: args.repoSlug,
    branch: "main",
    generatedAt: Math.floor(Date.now() / 1000),
    ciMeasuredCount,
    ciFailedCount,
    benchCount: benchHistory.length,
    benchHistory,
    complexityBaseline: COMPLEXITY_BASE,
    authors: Object.values(authors),
    subsystemLocs,
    topBigFiles: topBigFiles.slice(0, 15),
    complexityHotspots,
    topDuplicates,
    rsi,
    commits: records,
  };

  fs.mkdirSync(args.outDir, { recursive: true });
  writeBrandAssets(REPO_ROOT, args.outDir);
  const metricsPath = path.join(args.outDir, "metrics.json");
  fs.writeFileSync(metricsPath, JSON.stringify(payload), "utf8");

  const cssPath = path.join(__dirname, "health.css");
  const jsPath = path.join(__dirname, "health.js");
  const tplPath = path.join(__dirname, "template.html");
  const css = fs.readFileSync(cssPath, "utf8");
  const js = fs.readFileSync(jsPath, "utf8");
  const tpl = fs.readFileSync(tplPath, "utf8");

  let rendered;
  if (args.inline) {
    const safeJson = JSON.stringify(payload).replace(/<\//g, "<\\/");
    rendered = tpl
      .replace("<!--__HEALTH_STYLE__-->", () => `<style>\n${css}\n</style>`)
      .replace(
        "<!--__HEALTH_SCRIPT__-->",
        () => `<script>\nconst INLINE_DATA = ${safeJson};\n${js}\n</script>`
      );
  } else {
    fs.writeFileSync(path.join(args.outDir, "health.css"), css, "utf8");
    fs.writeFileSync(path.join(args.outDir, "health.js"), js, "utf8");
    rendered = tpl
      .replace("<!--__HEALTH_STYLE__-->", () => `<link rel="stylesheet" href="./health.css" />`)
      .replace(
        "<!--__HEALTH_SCRIPT__-->",
        () => `<script>const INLINE_DATA = null;</script>\n<script src="./health.js" defer></script>`
      );
  }
  fs.writeFileSync(path.join(args.outDir, "index.html"), rendered, "utf8");

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  const last = records[records.length - 1];
  console.log(
    `[health] Built ${records.length} commits (${ciMeasuredCount} CI timings, ${args.inline ? "inline" : "split"}) in ${elapsed}s -> ${args.outDir}\n` +
    `         LOC=${last.total} | Complexity=${last.complexity}x (wFile=${last.wFileLoc}, funcs=${last.longFuncs}[Go ${last.goLongFuncs}+Web ${last.webLongFuncs}], netEdges=${last.coupling}[Go ${last.goCoupling}/${last.totalCoupling ?? last.goCoupling}·d${last.maxChainDepth ?? 0} + Web ${last.webCoupling}/${last.webTotalCoupling ?? last.webCoupling}·c${last.webCycleNodes ?? 0}], boot=${last.bootKB}KB, dup=${last.dupRate}%, cog~${last.cogTokK}k tok)\n` +
    `         Tests=${last.tests} | BigFiles=${last.bigFiles} | Tables=${last.tables} | Rework20=${last.reworkRate}% | FixRate20=${last.fixRate}% | Debt=${last.codeDebt ?? 0}+${last.testSkips ?? 0}skips`
  );
}

function readRatchetFile(repoRoot) {
  const p = path.join(repoRoot, "scripts/health/ratchet.json");
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function countGuardRules(repoRoot) {
  let count = 0;
  const checkPath = path.join(repoRoot, "scripts/health/check.mjs");
  if (fs.existsSync(checkPath)) {
    const txt = fs.readFileSync(checkPath, "utf8");
    const rules = new Set();
    for (const m of txt.matchAll(/rule:\s*["'`]([a-z0-9:_-]+)["'`]/gi)) {
      rules.add(m[1]);
    }
    count += rules.size;
  }
  const webTestsDir = path.join(repoRoot, "web/tests");
  if (fs.existsSync(webTestsDir)) {
    for (const f of fs.readdirSync(webTestsDir)) {
      if (/guard/i.test(f) && /\.(ts|tsx|js|mjs|test\.ts)$/.test(f)) count++;
    }
  }
  return count;
}

function countPostmortems(repoRoot) {
  const dir = path.join(repoRoot, "docs/postmortem");
  if (!fs.existsSync(dir)) return 0;
  return fs.readdirSync(dir).filter((f) => f.endsWith(".md") && f.toLowerCase() !== "readme.md").length;
}

function computeRatchetHistoryStats(repoRoot, currentRatchet) {
  const currentFiles = new Set(Object.keys(currentRatchet?.files || {}));
  const logOut = tryExecText("git", ["log", "-n", "100", "--format=%H", "--", "scripts/health/ratchet.json"], repoRoot);
  const shas = logOut.split("\n").map((s) => s.trim()).filter(Boolean);
  const seenFiles = new Set(currentFiles);
  for (const sha of shas) {
    const raw = tryExecText("git", ["show", `${sha}:scripts/health/ratchet.json`], repoRoot);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      for (const k of Object.keys(parsed?.files || {})) seenFiles.add(k);
    } catch {
      // ignore unparseable historical snapshot
    }
  }
  const graduated = [...seenFiles].filter((k) => !currentFiles.has(k)).length;
  return { tightenCount100: shas.length, graduated };
}

function buildRsiSummary({ repoRoot, fileLines, topBigFiles, topDuplicates, fixHotspots, benchHistory }) {
  const ratchet = readRatchetFile(repoRoot);
  const lim = ratchet?.limits || {};
  const fileBuffer = typeof lim.fileBuffer === "number" ? lim.fileBuffer : 50;
  const rFiles = ratchet?.files || {};
  const files = Object.entries(rFiles)
    .map(([p, base]) => {
      const loc = fileLines.get(p) || 0;
      const limit = base + fileBuffer;
      const headroom = limit - loc;
      return { path: p, loc, base, limit, headroom };
    })
    .sort((a, b) => a.headroom - b.headroom || b.loc - a.loc);

  const headroomZero = files.filter((f) => f.headroom <= 5).length;
  const { tightenCount100, graduated } = computeRatchetHistoryStats(repoRoot, ratchet);

  const webBenchCount = benchHistory.filter(
    (r) => r?.web && Object.keys(r.web).length > 0
  ).length;
  const benchTotal = benchHistory.length;
  const webBenchCoverage = benchTotal > 0 ? Number(((webBenchCount / benchTotal) * 100).toFixed(1)) : 0;

  const fixCountMap = new Map(fixHotspots.map((h) => [h.path, h.fixCount]));
  const latestBench = benchHistory.length > 0 ? benchHistory[benchHistory.length - 1] : null;
  const benchRegressions = Array.isArray(latestBench?.memRegressions) ? latestBench.memRegressions : [];
  const targets = [];
  const usedPaths = new Set();

  // 0. Worst single-item core benchmark memory regression (not masked by geometric mean)
  if (benchRegressions.length > 0) {
    const worst = benchRegressions[0];
    targets.push({
      rank: targets.length + 1,
      kind: "bench_regression",
      path: worst.key,
      line: 1,
      metric: `${worst.ratio.toFixed(2)}x (+${worst.deltaPct.toFixed(1)}%)`,
      fixCount100: 0,
      reason: `核心基准 ${worst.key} 单项堆分配相对基线回归 +${worst.deltaPct.toFixed(1)}%（共 ${benchRegressions.length} 项超 +10%）`,
    });
  }

  // 1. Tightest monolith exemptions
  for (const f of files.slice(0, 2)) {
    if (targets.length >= 5) break;
    usedPaths.add(f.path);
    targets.push({
      rank: targets.length + 1,
      kind: "monolith",
      path: f.path,
      line: 1,
      metric: `${f.loc.toLocaleString("zh-CN")} / ${f.limit.toLocaleString("zh-CN")} 行`,
      fixCount100: fixCountMap.get(f.path) || 0,
      reason: f.headroom <= 0 ? "已触及豁免上限" : `豁免余量仅剩 ${f.headroom} 行`,
    });
  }

  // 2. Highest fix-churn hotspots (non-test)
  for (const h of fixHotspots) {
    if (targets.length >= 4) break;
    if (usedPaths.has(h.path)) continue;
    usedPaths.add(h.path);
    targets.push({
      rank: targets.length + 1,
      kind: "rework_hotspot",
      path: h.path,
      line: 1,
      metric: `近 100 提交修复 ${h.fixCount} 次 · 返修 ${h.reworkCount ?? 0} 次 · 共改 ${h.totalCount} 次`,
      fixCount100: h.fixCount,
      reason: "高频修复聚集非测试文件，建议排查重复根因",
    });
  }

  // 3. Top cross-file duplicate pair
  if (targets.length < 5 && topDuplicates.length > 0) {
    const dup = topDuplicates[0];
    targets.push({
      rank: targets.length + 1,
      kind: "duplicate",
      path: dup.fileA,
      line: dup.sampleLineA || 1,
      metric: `${dup.dupLines} 行重复 · ${dup.similarity}% 相似`,
      fixCount100: fixCountMap.get(dup.fileA) || 0,
      reason: `与 ${dup.fileB.split("/").pop()} 存在跨文件相似块`,
    });
  }

  // Fill remaining slots from top monoliths/hotspots if needed
  for (const h of fixHotspots) {
    if (targets.length >= 5) break;
    if (usedPaths.has(h.path)) continue;
    usedPaths.add(h.path);
    targets.push({
      rank: targets.length + 1,
      kind: "rework_hotspot",
      path: h.path,
      line: 1,
      metric: `近 100 提交修复 ${h.fixCount} 次 · 返修 ${h.reworkCount ?? 0} 次 · 共改 ${h.totalCount} 次`,
      fixCount100: h.fixCount,
      reason: "高频修复聚集非测试文件",
    });
  }

  return {
    ratchet: {
      graduated,
      exemptFiles: files.length,
      monoliths: topBigFiles.length,
      headroomZero,
      tightenCount100,
      files: files.slice(0, 8),
      fileBuffer,
      maxDebtMarkers: typeof lim.maxDebtMarkers === "number" ? lim.maxDebtMarkers : null,
      maxCodeDebtMarkers: typeof lim.maxCodeDebtMarkers === "number" ? lim.maxCodeDebtMarkers : null,
      maxDupLines: typeof lim.maxDupLines === "number" ? lim.maxDupLines : null,
    },
    benchRegressions,
    targets,
    fixHotspots,
    meta: {
      guardRules: countGuardRules(repoRoot),
      postmortems: countPostmortems(repoRoot),
      webBenchCount,
      benchTotal,
      webBenchCoverage,
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error("[health] Fatal:", err);
    process.exit(1);
  });
}
