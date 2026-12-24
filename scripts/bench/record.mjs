#!/usr/bin/env node
/**
 * Appends or merges Go/Web benchmark snapshots into a lightweight commit-keyed
 * `bench-history.json` consumed by `scripts/health/collect.mjs`.
 *
 * Usage:
 *   node scripts/bench/record.mjs --history dist/health/bench-history.json --run-go [--count 3] [--benchtime 250ms]
 *   node scripts/bench/record.mjs --history bench-history.json --go-file before.txt --web-file web.json
 *   node scripts/bench/record.mjs --history bench-history.json --run-go --skip-if-present
 */
import { check, sidecar, goErrors } from "./contract.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseBenchText } from "./run.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

export function loadBenchHistory(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { version: 1, records: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (raw && Array.isArray(raw.records)) {
      return { version: raw.version || 1, records: raw.records };
    }
  } catch {
    // ignore corrupt cache file and start clean
  }
  return { version: 1, records: [] };
}

export function goSummaryToMap(text) {
  const parsed = parseBenchText(text);
  const out = {};
  for (const [fullName, s] of parsed) {
    const key = fullName.replace(/^Benchmark/, "");
    out[key] = {
      ns: Math.round(s.ns),
      ...(s.bytes !== null ? { bytes: Math.round(s.bytes) } : {}),
      ...(s.allocs !== null ? { allocs: Math.round(s.allocs) } : {}),
      ...(s.mbps !== null ? { mbps: Number(s.mbps.toFixed(2)) } : {}),
    };
  }
  return out;
}

export function mergeBenchRecord(history, entry) {
  const records = Array.isArray(history?.records) ? [...history.records] : [];
  const idx = records.findIndex(
    (r) => (entry.fullHash && r.fullHash === entry.fullHash) || r.hash === entry.hash,
  );
  if (idx >= 0) {
    const prev = records[idx];
    records[idx] = {
      ...prev,
      ...entry,
      go: { ...(prev.go || {}), ...(entry.go || {}) },
      web: { ...(prev.web || {}), ...(entry.web || {}) },
    };
  } else {
    records.push({
      hash: entry.hash,
      fullHash: entry.fullHash || entry.hash,
      tag: entry.tag || "",
      ts: entry.ts || Math.floor(Date.now() / 1000),
      msg: entry.msg || "",
      env: entry.env || "",
      go: entry.go || {},
      web: entry.web || {},
      ...(entry.webAttempted && { webAttempted: true }),
    });
  }
  records.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  return { version: 1, records };
}

function readGitCommitMeta(ref = "HEAD") {
  const raw = execFileSync("git", ["show", "-s", "--format=%H%n%h%n%ct%n%s", ref], {
    cwd: REPO_ROOT, windowsHide: true,
    encoding: "utf8",
  }).trim();
  const [fullHash = "", hash = "", ct = "0", msg = ""] = raw.split(/\r?\n/);
  let tag = "";
  try {
    tag = execFileSync("git", ["describe", "--tags", "--exact-match", ref], {
      cwd: REPO_ROOT, windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    tag = "";
  }
  return { fullHash, hash, ts: Number(ct) || Math.floor(Date.now() / 1000), msg, tag };
}

function detectEnvLabel() {
  const cpu = os.cpus()?.[0]?.model?.trim() || "";
  const host = process.env.GITHUB_ACTIONS === "true" ? "CI" : cpu.replace(/\s+/g, " ").slice(0, 24);
  return host ? `${process.platform}/${process.arch} · ${host}` : `${process.platform}/${process.arch}`;
}

const lastAttempt = history => history.records.findLast(r => r.webAttempted || Object.keys(r.web || {}).length);

export function shouldRunWebBench(history, { force, webChangedSinceLast, commitsSinceLast, minCommits = 5 }) {
  const last = lastAttempt(history);
  if (force === true || !last) return true;
  // Retry failed attempts after the cooldown even without further Web changes.
  return commitsSinceLast >= minCommits && (!Object.keys(last.web || {}).length || webChangedSinceLast === true);
}

function webGate(history, opts) {
  const last = lastAttempt(history);
  if (opts.force || !last) return true;
  const git = (...args) => execFileSync("git", args, {
    cwd: REPO_ROOT, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  const range = (last.fullHash || last.hash) + ".." + opts.ref;
  try {
    const commitsSinceLast = Number(git("rev-list", "--count", range));
    const files = git("diff", "--name-only", range, "--", "web/src/", "web/package.json", "web/vite.config.*", "web/index.html");
    return shouldRunWebBench(history, { ...opts, commitsSinceLast, webChangedSinceLast: files.length > 0 });
  } catch (err) {
    console.warn("[bench-record] Cannot compare Web history, skipping automatic sample:", err.message);
    return false;
  }
}

function parseArgs(argv) {
  const opts = {
    history: path.join(REPO_ROOT, "dist/health/bench-history.json"),
    goFile: "",
    webFile: "",
    runGo: false,
    runWeb: false,
    count: 3,
    benchtime: "250ms",
    skipIfPresent: false,
    ref: "HEAD",
    env: "",
    tag: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--history" && argv[i + 1]) opts.history = path.resolve(argv[++i]);
    else if (a === "--go-file" && argv[i + 1]) opts.goFile = path.resolve(argv[++i]);
    else if (a === "--web-file" && argv[i + 1]) opts.webFile = path.resolve(argv[++i]);
    else if (a === "--should-run-web") opts.webGate = true;
    else if (a === "--web-soft-fail") opts.webSoftFail = true;
    else if (a === "--web-build-failed") opts.webBuildFailed = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--min-commits") {
      opts.minCommits = Number(argv[++i]);
      if (!Number.isInteger(opts.minCommits) || opts.minCommits < 0) throw Error("Invalid --min-commits");
    }
    else if (a === "--run-go") opts.runGo = true;
    else if (a === "--run-web") opts.runWeb = true;
    else if (a === "--count" && argv[i + 1]) opts.count = Math.max(1, Number(argv[++i]) || 3);
    else if (a === "--benchtime" && argv[i + 1]) opts.benchtime = argv[++i];
    else if (a === "--skip-if-present") opts.skipIfPresent = true;
    else if (a === "--ref" && argv[i + 1]) opts.ref = argv[++i];
    else if (a === "--env" && argv[i + 1]) opts.env = argv[++i];
    else if (a === "--tag" && argv[i + 1]) opts.tag = argv[++i];
  }
  return opts;
}

function readGo(file) {
  const report = sidecar(file);
  check(report);
  const raw = fs.readFileSync(file, "utf8");
  const errors = goErrors(parseBenchText(raw), report.meta?.params.count);
  if (errors.length) throw Error(errors.join(", "));
  return goSummaryToMap(raw);
}

function readWeb(file) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  check(raw);
  return Object.fromEntries(Object.entries(raw.metrics || raw).filter(([,v]) => Number.isFinite(v)));
}

function collect(res, file, read) {
  try {
    if (res.status !== 0) throw res.error || Error("benchmark exit " + res.status);
    return read(file);
  } finally {
    fs.rmSync(file, { force: true });
    fs.rmSync(file + ".meta.json", { force: true });
  }
}

function runGoBenchToTemp(count, benchtime) {
  const tmpFile = path.join(os.tmpdir(), `clowder-go-bench-${Date.now()}.txt`);
  const res = spawnSync(
    process.execPath,
    [
      path.join(__dirname, "run.mjs"),
      "--count",
      String(count),
      "--benchtime",
      benchtime,
      "--save",
      tmpFile,
    ],
    { windowsHide: true, cwd: REPO_ROOT, stdio: "inherit" },
  );
  return collect(res, tmpFile, readGo);
}

function runWebBenchToTemp() {
  const tmpFile = path.join(os.tmpdir(), `clowder-web-bench-${Date.now()}.json`);
  const res = spawnSync(
    process.execPath,
    [path.join(__dirname, "web_perf.mjs"), "--save", tmpFile],
    { windowsHide: true, cwd: REPO_ROOT, stdio: "inherit" },
  );
  return collect(res, tmpFile, readWeb);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const history = loadBenchHistory(opts.history);

  if (opts.webGate) {
    console.log(webGate(history, opts));
    return;
  }
  const meta = readGitCommitMeta(opts.ref);
  if (opts.skipIfPresent) {
    const existing = history.records.find(
      (r) => r.fullHash === meta.fullHash || r.hash === meta.hash,
    );
    const hasGo = existing && existing.go && Object.keys(existing.go).length > 0;
    const hasWeb = existing && existing.web && Object.keys(existing.web).length > 0;
    if ((!opts.runGo || hasGo) && (!opts.runWeb || hasWeb)) {
      console.log(`[bench-record] Commit ${meta.hash} already recorded in ${opts.history}; skipping.`);
      return;
    }
  }

  let goMetrics = {};
  if (opts.goFile) {
    goMetrics = readGo(opts.goFile);
  } else if (opts.runGo) {
    goMetrics = runGoBenchToTemp(opts.count, opts.benchtime);
  }

  let webMetrics = {};
  if (opts.webFile) {
    webMetrics = readWeb(opts.webFile);
  } else if (opts.runWeb) {
    try {
      webMetrics = runWebBenchToTemp();
    } catch (err) {
      if (!opts.webSoftFail) throw err;
      console.warn("[bench-record] Warning: Web benchmark failed, skipping Web metrics:", err.message);
    }
  }

  if (Object.keys(goMetrics).length === 0 && Object.keys(webMetrics).length === 0) {
    console.error("[bench-record] Nothing to record. Pass --run-go/--run-web or --go-file/--web-file.");
    process.exit(1);
  }

  const next = mergeBenchRecord(history, {
    ...meta,
    tag: opts.tag || meta.tag,
    env: opts.env || detectEnvLabel(),
    go: goMetrics,
    web: webMetrics,
    ...((opts.webBuildFailed || opts.runWeb) && { webAttempted: true }),
  });

  fs.mkdirSync(path.dirname(opts.history), { recursive: true });
  fs.writeFileSync(opts.history, JSON.stringify(next, null, 2) + "\n", "utf8");
  console.log(
    `[bench-record] Recorded ${meta.hash} (${Object.keys(goMetrics).length} Go, ${Object.keys(webMetrics).length} Web metrics; total ${next.records.length} snapshots) -> ${opts.history}`,
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
