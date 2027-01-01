#!/usr/bin/env node
/**
 * Zero-overhead physical test-duration budget guard for Go (`go test -json`)
 * and Web (`node --test --test-reporter=tap`).
 *
 * Parses the real timing stream produced while tests already run, prints the
 * slowest tests/packages on every run, and fails PRs when any test or package
 * exceeds its physical duration budget (or its explicitly ratcheted allowlist).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_MODULE_PREFIX = "github.com/meow-club/clowder-ai-air/";
const round2 = (n) => Math.round(n * 100) / 100;
const round1 = (n) => Math.round(n * 10) / 10;

export function shortPkgName(pkg, prefix = DEFAULT_MODULE_PREFIX) {
  const s = String(pkg || "");
  return prefix && s.startsWith(prefix) ? s.slice(prefix.length) : s;
}

const withNewline = (s) => (s.endsWith("\n") ? s : `${s}\n`);
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function isOnlyFrameLines(text) {
  return text.split("\n").every((l) => !l.trim() || /^\s*=== (RUN|PAUSE|CONT|NAME)\b/.test(l));
}

function outputAfterReport(text, test) {
  const re = new RegExp(`^\\s*--- (PASS|SKIP): ${escapeRegExp(test)} .*$`, "gm");
  let end = -1;
  for (let m = re.exec(text); m; m = re.exec(text)) end = m.index + m[0].length;
  if (end < 0) return "";
  return text.slice(end).replace(/^\r?\n/, "");
}

export function createGoStreamParser(prefix = DEFAULT_MODULE_PREFIX) {
  const tests = [];
  const subtests = [];
  const packages = [];
  const pausedTests = new Set();
  const serialByPkg = new Map();
  const testOutputs = new Map();
  const runningTests = new Set();
  const trailingOutputs = new Map();
  const pkgOutputs = new Map();
  const nonJsonLines = [];
  let failedTests = 0;
  let failedPackages = 0;
  let skippedTests = 0;

  function feedLine(raw, { onFailOutput, onPackageDone } = {}) {
    const line = String(raw || "");
    if (!line.trim()) return;
    if (!line.startsWith("{")) {
      nonJsonLines.push(line);
      onFailOutput?.(line + "\n");
      return;
    }
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      nonJsonLines.push(line);
      onFailOutput?.(line + "\n");
      return;
    }
    const pkg = shortPkgName(ev.Package, prefix);
    const test = typeof ev.Test === "string" ? ev.Test : "";
    const action = ev.Action;

    if (action === "output" && typeof ev.Output === "string") {
      if (test) {
        const k = `${pkg}::${test}`;
        const buf = testOutputs.get(k) || [];
        buf.push(ev.Output);
        testOutputs.set(k, buf);
      } else {
        const buf = pkgOutputs.get(pkg) || [];
        buf.push(ev.Output);
        pkgOutputs.set(pkg, buf);
      }
      return;
    }

    if (test) {
      if (action === "run" || action === "cont") {
        // A new frame means earlier trailing output was not the package's last
        // words (a crash or timeout ends the stream), so drop it to keep logs short.
        trailingOutputs.delete(pkg);
        if (action === "run") runningTests.add(`${pkg}::${test}`);
        return;
      }
      if (action === "pause" && !test.includes("/")) {
        pausedTests.add(`${pkg}::${test}`);
        return;
      }
      if (action === "pass" || action === "fail" || action === "skip") {
        const k = `${pkg}::${test}`;
        const out = testOutputs.get(k);
        if (action === "fail") {
          failedTests++;
          if (out?.length) onFailOutput?.(out.join(""));
        } else {
          if (action === "skip" && !test.includes("/")) skippedTests++;
          // With -parallel, test2json can attribute output printed after this
          // test's "--- PASS/SKIP" line (e.g. a crash elsewhere) to this test
          // before emitting its result. Keep it in case the package fails.
          const trailing = out?.length ? outputAfterReport(out.join(""), test) : "";
          if (trailing.trim()) {
            const list = trailingOutputs.get(pkg) || [];
            list.push({ key: k, text: trailing });
            trailingOutputs.set(pkg, list);
          }
        }
        testOutputs.delete(k);
        runningTests.delete(k);
        if (action === "pass" || action === "fail") {
          const sec = round2(Number(ev.Elapsed) || 0);
          const parallel = pausedTests.has(k);
          const rec = {
            key: k,
            pkg,
            test,
            sec,
            parallel,
            failed: action === "fail",
          };
          if (test.includes("/")) {
            subtests.push(rec);
          } else {
            tests.push(rec);
            if (!parallel) {
              serialByPkg.set(pkg, round2((serialByPkg.get(pkg) || 0) + sec));
            }
          }
        }
      }
      return;
    }

    if (action === "pass" || action === "fail" || action === "skip") {
      const out = pkgOutputs.get(pkg) || [];
      const joined = out.join("");
      const cached = Boolean(ev.Cached) || joined.includes("(cached)");
      const sec = round2(Number(ev.Elapsed) || 0);
      const leftovers = takePackageLeftovers(pkg);
      if (action === "fail") {
        failedPackages++;
        // A crashed test binary (e.g. a panic in a background goroutine) never
        // reports results for the tests that were running, and go test -json
        // attributes the crash output to whichever test it saw last. Surface
        // all of it here so the root cause is not dropped.
        for (const { key, text } of leftovers.trailing) {
          onFailOutput?.(withNewline(`[test-budget:go] ${key} 结果行之后仍有输出\n${text}`));
        }
        for (const { key, text } of leftovers.unfinished) {
          onFailOutput?.(withNewline(`[test-budget:go] ${key} 未上报结果即随包退出，以下为其输出\n${text}`));
        }
        if (leftovers.queued.length) {
          const shown = leftovers.queued.slice(0, 20).map((k) => k.slice(pkg.length + 2));
          const more = leftovers.queued.length > shown.length ? ` 等` : "";
          onFailOutput?.(`[test-budget:go] ${pkg} 另有 ${leftovers.queued.length} 个单测未上报结果且无其他输出：${shown.join(", ")}${more}\n`);
        }
        if (joined) onFailOutput?.(withNewline(joined));
      }
      pkgOutputs.delete(pkg);
      if (action === "pass" || action === "fail") {
        const rec = { pkg, sec, serialSec: round2(serialByPkg.get(pkg) || 0), cached, failed: action === "fail" };
        packages.push(rec);
        onPackageDone?.(rec);
      }
    }
  }

  function takePackageLeftovers(pkg) {
    const keyPrefix = `${pkg}::`;
    const trailing = trailingOutputs.get(pkg) || [];
    trailingOutputs.delete(pkg);
    const unfinished = [];
    const queued = [];
    for (const key of runningTests) {
      if (!key.startsWith(keyPrefix)) continue;
      const text = (testOutputs.get(key) || []).join("");
      if (isOnlyFrameLines(text)) queued.push(key);
      else unfinished.push({ key, text });
      runningTests.delete(key);
      testOutputs.delete(key);
    }
    // Output attributed to a test after its result event was already emitted.
    for (const [key, out] of testOutputs) {
      if (!key.startsWith(keyPrefix)) continue;
      const text = out.join("");
      if (text.trim()) trailing.push({ key, text });
      testOutputs.delete(key);
    }
    return { trailing, unfinished, queued };
  }

  return {
    feedLine,
    result: () => ({ tests, subtests, packages, failedTests, failedPackages, skippedTests, nonJsonLines }),
  };
}

export function parseNodeTapLines(lines) {
  const tests = [];
  let totalSec = 0;
  let current = null;
  let inYaml = false;
  let failedTests = 0;
  let passCount = 0;
  let skipCount = 0;
  const summary = { passed: null, skipped: null, failed: null };

  for (const raw of lines) {
    const line = String(raw || "");
    // Top-level TAP result line starts at column 0: `ok 1 - name` or `not ok 2 - name`
    const topMatch = /^(ok|not ok)\s+\d+\s+-\s+(.*)$/.exec(line);
    if (topMatch) {
      const failed = topMatch[1] === "not ok";
      const name = topMatch[2].trim();
      if (failed) failedTests++;
      else if (/#\s*SKIP\b/i.test(name)) skipCount++;
      else passCount++;
      current = { key: name, name, sec: 0, failed };
      if (!/#\s*SKIP\b/i.test(name) || failed) tests.push(current);
      inYaml = false;
      continue;
    }
    if (current && /^\s{2}---\s*$/.test(line)) {
      inYaml = true;
      continue;
    }
    if (current && inYaml && /^\s{2}\.\.\.\s*$/.test(line)) {
      inYaml = false;
      current = null;
      continue;
    }
    if (current && inYaml) {
      const dm = /^\s+duration_ms:\s*([\d.]+)/.exec(line);
      if (dm) current.sec = round2(Number(dm[1]) / 1000);
      continue;
    }
    const totMatch = /^#\s+duration_ms\s+([\d.]+)/.exec(line);
    if (totMatch) totalSec = round2(Number(totMatch[1]) / 1000);
    const sumMatch = /^#\s+(pass|fail|skipped)\s+(\d+)/.exec(line);
    if (sumMatch) summary[sumMatch[1] === "pass" ? "passed" : sumMatch[1] === "fail" ? "failed" : "skipped"] = Number(sumMatch[2]);
  }
  return { tests, totalSec, passCount, skipCount, failedTests, summary };
}

function validatePositiveNumber(v, label) {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
    throw new Error(`Invalid test-budget config: ${label} must be a positive number`);
  }
}

export function evaluateBudget({ mode, tests = [], subtests = [], packages = [], suiteSec = null, budget, profile = "local" }) {
  if (!budget || typeof budget !== "object") throw new Error("Missing test-budget configuration");
  const spec = budget[mode];
  if (!spec || typeof spec !== "object") throw new Error(`Missing test-budget.${mode} section`);
  validatePositiveNumber(spec.maxTestSec, `${mode}.maxTestSec`);
  if (spec.maxPackageSec !== undefined && spec.maxPackageSec !== null) {
    validatePositiveNumber(spec.maxPackageSec, `${mode}.maxPackageSec`);
  }
  if (spec.maxPackageSerialSec !== undefined && spec.maxPackageSerialSec !== null) {
    validatePositiveNumber(spec.maxPackageSerialSec, `${mode}.maxPackageSerialSec`);
  }
  if (spec.maxSuiteSec !== undefined && spec.maxSuiteSec !== null) {
    validatePositiveNumber(spec.maxSuiteSec, `${mode}.maxSuiteSec`);
  }

  const profileCfg = budget.profiles?.[profile] || {};
  const scale = typeof profileCfg.scale === "number" && profileCfg.scale > 0 ? profileCfg.scale : 1;
  const maxTestSec = round1(spec.maxTestSec * scale);
  const maxPackageSec = spec.maxPackageSec ? round1(spec.maxPackageSec * scale) : null;
  const maxPackageSerialSec = spec.maxPackageSerialSec ? round1(spec.maxPackageSerialSec * scale) : null;
  // suiteScale loosens only the whole-suite cap, for runner pools whose CPU speed varies a lot between jobs.
  const suiteScale = profileCfg.suiteScale === undefined ? scale : profileCfg.suiteScale;
  validatePositiveNumber(suiteScale, `profiles.${profile}.suiteScale`);
  const maxSuiteSec = spec.maxSuiteSec ? round1(spec.maxSuiteSec * suiteScale) : null;
  const allowTests = spec.allowSlowTests || {};
  const allowPkgs = spec.allowSlowPackages || {};
  const allowSerialPkgs = spec.allowSerialPackages || {};

  for (const [k, v] of Object.entries(allowTests)) validatePositiveNumber(v, `${mode}.allowSlowTests[${k}]`);
  for (const [k, v] of Object.entries(allowPkgs)) validatePositiveNumber(v, `${mode}.allowSlowPackages[${k}]`);
  for (const [k, v] of Object.entries(allowSerialPkgs)) validatePositiveNumber(v, `${mode}.allowSerialPackages[${k}]`);

  const violations = [];
  const tightenable = [];
  const cachedPkgs = new Set(packages.filter((p) => p.cached).map((p) => p.pkg));
  const liveTests = tests.filter((t) => !(t.pkg && cachedPkgs.has(t.pkg)));
  const topByKey = new Map();
  const violatedTop = new Set();

  for (const t of liveTests) {
    topByKey.set(t.key, t);
    const baseCap = allowTests[t.key];
    const limit = baseCap !== undefined ? round1(baseCap * scale) : maxTestSec;
    if (t.sec > limit) {
      violatedTop.add(t.key);
      violations.push({
        kind: "slow-test",
        key: t.key,
        sec: t.sec,
        limit,
        allowlisted: baseCap !== undefined,
        message: `单条测试超时：${t.key} 耗时 ${t.sec.toFixed(2)}s > 上限 ${limit.toFixed(1)}s${baseCap !== undefined ? "（已达白名单封顶）" : ""}`,
      });
    } else if (baseCap !== undefined && t.sec > 0 && t.sec <= round1(maxTestSec * 0.8)) {
      tightenable.push(`${t.key}（实测 ${t.sec.toFixed(2)}s，已低于默认红线 ${maxTestSec.toFixed(1)}s，可移出白名单）`);
    }
  }

  // Parallel subtests can report elapsed time while their parent test reports 0.00s.
  // Enforce the same per-test budget on subtests so slow parallel subtests cannot slip through.
  const displayTests = [...liveTests];
  for (const st of subtests) {
    if (st.pkg && cachedPkgs.has(st.pkg)) continue;
    const topName = st.test ? st.test.split("/")[0] : "";
    const parentKey = topName ? `${st.pkg}::${topName}` : "";
    const parent = parentKey ? topByKey.get(parentKey) : null;
    if (!parent || st.sec > parent.sec) {
      displayTests.push(st);
    }
    if (parentKey && violatedTop.has(parentKey)) continue;
    const baseCap = allowTests[st.key] ?? (parentKey ? allowTests[parentKey] : undefined);
    const limit = baseCap !== undefined ? round1(baseCap * scale) : maxTestSec;
    if (st.sec > limit) {
      violations.push({
        kind: "slow-test",
        key: st.key,
        sec: st.sec,
        limit,
        allowlisted: baseCap !== undefined,
        message: `单条子测试超时：${st.key} 耗时 ${st.sec.toFixed(2)}s > 上限 ${limit.toFixed(1)}s${baseCap !== undefined ? "（已达白名单封顶）" : ""}`,
      });
    }
  }

  if (maxPackageSec !== null) {
    for (const p of packages) {
      if (p.cached) continue;
      const baseCap = allowPkgs[p.pkg];
      const limit = baseCap !== undefined ? round1(baseCap * scale) : maxPackageSec;
      if (p.sec > limit) {
        violations.push({
          kind: "slow-package",
          key: p.pkg,
          sec: p.sec,
          limit,
          allowlisted: baseCap !== undefined,
          message: `单包测试超时：${p.pkg} 耗时 ${p.sec.toFixed(2)}s > 上限 ${limit.toFixed(1)}s${baseCap !== undefined ? "（已达白名单封顶）" : ""}`,
        });
      } else if (baseCap !== undefined && p.sec > 0 && p.sec <= round1(maxPackageSec * 0.8)) {
        tightenable.push(`${p.pkg}（实测 ${p.sec.toFixed(2)}s，已低于默认单包红线 ${maxPackageSec.toFixed(1)}s，可移出白名单）`);
      }
    }
  }

  if (maxPackageSerialSec !== null) {
    for (const p of packages) {
      if (p.cached || typeof p.serialSec !== "number") continue;
      const baseCap = allowSerialPkgs[p.pkg];
      const limit = baseCap !== undefined ? round1(baseCap * scale) : maxPackageSerialSec;
      if (p.serialSec > limit) {
        violations.push({
          kind: "serial-package",
          key: p.pkg,
          sec: p.serialSec,
          limit,
          allowlisted: baseCap !== undefined,
          message: `单包串行累计超时：${p.pkg} 串行测试合计 ${p.serialSec.toFixed(2)}s > 上限 ${limit.toFixed(1)}s（请补 t.Parallel() 或解除不必要的全局状态耦合）`,
        });
      }
    }
  }

  if (maxSuiteSec !== null && typeof suiteSec === "number" && Number.isFinite(suiteSec) && suiteSec > maxSuiteSec) {
    violations.push({
      kind: "slow-suite",
      key: mode,
      sec: round2(suiteSec),
      limit: maxSuiteSec,
      allowlisted: false,
      message: `套件总耗时超时：${mode} 墙钟 ${suiteSec.toFixed(2)}s > 上限 ${maxSuiteSec.toFixed(1)}s`,
    });
  }

  const topTests = [...displayTests].sort((a, b) => b.sec - a.sec).slice(0, 8);
  const topPackages = [...packages].filter((p) => !p.cached).sort((a, b) => b.sec - a.sec).slice(0, 6);

  return {
    passed: violations.length === 0,
    violations,
    tightenable,
    topTests,
    topPackages,
    limits: { profile, scale, maxTestSec, maxPackageSec, maxPackageSerialSec, maxSuiteSec },
  };
}

export function expandSimpleGlobs(args, cwd = process.cwd()) {
  const out = [];
  for (const arg of args) {
    if (!arg.includes("*") || arg.startsWith("-")) {
      out.push(arg);
      continue;
    }
    const dir = path.dirname(arg);
    const base = path.basename(arg);
    const absDir = path.resolve(cwd, dir);
    if (!fs.existsSync(absDir)) {
      out.push(arg);
      continue;
    }
    const re = new RegExp("^" + base.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
    const matched = fs.readdirSync(absDir)
      .filter((name) => re.test(name))
      .sort()
      .map((name) => path.join(dir, name));
    if (matched.length > 0) out.push(...matched);
    else out.push(arg);
  }
  return out;
}

function formatSummary(mode, evalRes, totalSec) {
  const { limits, topTests, topPackages, violations, tightenable } = evalRes;
  const lines = [];
  const capParts = [`单条≤${limits.maxTestSec}s`];
  if (limits.maxPackageSec) capParts.push(`单包≤${limits.maxPackageSec}s`);
  if (limits.maxPackageSerialSec) capParts.push(`单包串行≤${limits.maxPackageSerialSec}s`);
  if (limits.maxSuiteSec) capParts.push(`总墙钟≤${limits.maxSuiteSec}s`);
  lines.push(`[test-budget:${mode}] profile=${limits.profile} (${capParts.join(" · ")}) · wall=${totalSec.toFixed(1)}s · ${evalRes.passed ? "PASS" : `FAIL (${violations.length})`}`);
  if (topPackages.length > 0) {
    lines.push("  最慢包: " + topPackages.slice(0, 5).map((p) => `${p.pkg} ${p.sec.toFixed(1)}s`).join(" | "));
  }
  if (topTests.length > 0) {
    lines.push("  最慢单测 Top 5:");
    for (const t of topTests.slice(0, 5)) {
      lines.push(`    ${t.sec.toFixed(2).padStart(6)}s  ${t.key}`);
    }
  }
  for (const v of violations) lines.push(`  ✗ ${v.message}`);
  for (const tip of tightenable.slice(0, 3)) lines.push(`  ↓ ${tip}`);
  return lines.join("\n");
}

function appendGithubSummary(mode, evalRes, totalSec) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  const rows = evalRes.topTests.slice(0, 8)
    .map((t) => `| \`${t.key.replace(/\|/g, "\\|")}\` | ${t.sec.toFixed(2)}s |`)
    .join("\n");
  const md = [
    `### Test Duration Budget (\`${mode}\` · ${evalRes.limits.profile} · ${evalRes.passed ? "PASS" : "FAIL"} · ${totalSec.toFixed(1)}s)`,
    "",
    "| Slowest Test | Duration |",
    "|---|---:|",
    rows || "| (none) | 0.00s |",
    "",
  ].join("\n");
  fs.appendFileSync(summaryPath, md, "utf8");
}

function parseCliArgs(argv) {
  const sep = argv.indexOf("--");
  const head = sep >= 0 ? argv.slice(0, sep) : argv;
  const cmdArgs = sep >= 0 ? argv.slice(sep + 1) : [];
  const mode = head[0];
  let budgetPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "test-budget.json");
  let profile = "local";
  let enforce = false;
  let githubSummary = false;
  for (let i = 1; i < head.length; i++) {
    const a = head[i];
    if (a === "--budget" && head[i + 1]) budgetPath = path.resolve(head[++i]);
    else if (a === "--profile" && head[i + 1]) profile = head[++i];
    else if (a === "--enforce") enforce = true;
    else if (a === "--github-summary") githubSummary = true;
  }
  return { mode, budgetPath, profile, enforce, githubSummary, cmdArgs };
}

async function runGo(opts, budget) {
  const args = opts.cmdArgs.includes("-json") ? [...opts.cmdArgs] : ["-json", ...opts.cmdArgs];
  const parser = createGoStreamParser(budget.go?.modulePrefix || DEFAULT_MODULE_PREFIX);
  const t0 = Date.now();

  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn("go", ["test", ...args], { stdio: ["inherit", "pipe", "pipe"] });
    let buf = "";
    const flush = (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        parser.feedLine(line, {
          onFailOutput: (txt) => process.stderr.write(txt),
          onPackageDone: (rec) => {
            const status = rec.failed ? "FAIL" : "ok  ";
            const dur = rec.cached ? "(cached)" : `${rec.sec.toFixed(2)}s`;
            process.stdout.write(`${status}\t${rec.pkg}\t${dur}\n`);
          },
        });
      }
    };
    child.stdout.on("data", flush);
    child.stderr.on("data", (d) => process.stderr.write(d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (buf.trim()) parser.feedLine(buf.trim(), { onFailOutput: (txt) => process.stderr.write(txt) });
      resolve(code ?? 1);
    });
  });

  const totalSec = (Date.now() - t0) / 1000;
  const parsed = parser.result();
  const evalRes = evaluateBudget({ mode: "go", tests: parsed.tests, subtests: parsed.subtests, packages: parsed.packages, suiteSec: totalSec, budget, profile: opts.profile });
  console.log(formatSummary("go", evalRes, totalSec));
  const goPassed = parsed.tests.filter((t) => !t.failed).length;
  const goFailed = parsed.tests.filter((t) => t.failed).length;
  console.log(`[test-budget-counts:go] passed=${goPassed} skipped=${parsed.skippedTests} failed=${goFailed}`);
  if (opts.githubSummary) appendGithubSummary("go", evalRes, totalSec);
  // Let pending stderr writes (failure logs) drain before exiting; process.exit()
  // drops them when stderr is a slow pipe.
  if (exitCode !== 0) {
    process.exitCode = exitCode;
    return;
  }
  if (opts.enforce && !evalRes.passed) process.exitCode = 1;
}

export function defaultWebConcurrency(cpus = os.availableParallelism()) {
  const n = Number.isFinite(cpus) && cpus > 0 ? Math.floor(cpus) : 4;
  return Math.min(6, Math.max(2, n - 1));
}

async function runWeb(opts, budget) {
  const expanded = expandSimpleGlobs(opts.cmdArgs);
  const hasReporter = expanded.some((a) => a.startsWith("--test-reporter"));
  const hasConcurrency = expanded.some((a) => a === "--test-concurrency" || a.startsWith("--test-concurrency="));
  const nodeArgs = [
    "--test",
    ...(hasReporter ? [] : ["--test-reporter=tap"]),
    ...(hasConcurrency ? [] : [`--test-concurrency=${defaultWebConcurrency()}`]),
    ...expanded,
  ];
  const t0 = Date.now();
  const lines = [];

  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, nodeArgs, { stdio: ["inherit", "pipe", "pipe"] });
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        lines.push(line);
      }
    });
    child.stderr.on("data", (d) => process.stderr.write(d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (buf.trim()) lines.push(buf.trim());
      resolve(code ?? 1);
    });
  });

  const totalSec = (Date.now() - t0) / 1000;
  const parsed = parseNodeTapLines(lines);
  if (exitCode !== 0) {
    process.stderr.write(lines.join("\n") + "\n");
  } else {
    console.log(`[web-tests] ${parsed.passCount} passed (${parsed.totalSec.toFixed(2)}s)`);
  }
  const evalRes = evaluateBudget({ mode: "web", tests: parsed.tests, suiteSec: totalSec, budget, profile: opts.profile });
  console.log(formatSummary("web", evalRes, totalSec));
  const s = parsed.summary;
  console.log(`[test-budget-counts:web] passed=${s.passed ?? "null"} skipped=${s.skipped ?? "null"} failed=${s.failed ?? "null"}`);
  if (opts.githubSummary) appendGithubSummary("web", evalRes, totalSec);
  // Same as runGo: let the failure log drain instead of cutting it off with process.exit().
  if (exitCode !== 0) {
    process.exitCode = exitCode;
    return;
  }
  if (opts.enforce && !evalRes.passed) process.exitCode = 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.mode !== "go" && opts.mode !== "web") {
    console.error("Usage: node scripts/test-budget.mjs <go|web> [--budget path] [--profile name] [--enforce] [--github-summary] -- <args...>");
    process.exit(2);
  }
  const budget = JSON.parse(fs.readFileSync(opts.budgetPath, "utf8"));
  if (opts.mode === "go") await runGo(opts, budget);
  else await runWeb(opts, budget);
}
