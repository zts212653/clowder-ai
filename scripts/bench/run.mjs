#!/usr/bin/env node
/**
 * Go hot-path benchmark runner and before/after comparator (zero third-party deps).
 * Output format is standard `go test -bench -benchmem` so files also work with `benchstat`.
 *
 * Usage:
 *   node scripts/bench/run.mjs [--count 5] [--bench .] [--benchtime 500ms] [--save before.txt]
 *   node scripts/bench/run.mjs --compare before.txt after.txt
 */
import { comparable, sidecar, delta as fmtDelta, goErrors, snapshot, finish } from "./contract.mjs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

const BENCH_PACKAGES = [
  "./internal/runtime",
  "./internal/engine",
  "./internal/store",
  "./internal/usage",
  "./internal/server",
];

function parseArgs(argv) {
  const opts = {
    count: 5,
    bench: ".",
    benchtime: "500ms",
    save: "",
    compare: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--count" && argv[i + 1]) {
      opts.count = Math.max(1, Number(argv[++i]) || 5);
    } else if (a === "--bench" && argv[i + 1]) {
      opts.bench = argv[++i];
    } else if (a === "--benchtime" && argv[i + 1]) {
      opts.benchtime = argv[++i];
    } else if (a === "--save" && argv[i + 1]) {
      opts.save = argv[++i];
    } else if (a === "--compare" && argv[i + 1] && argv[i + 2]) {
      opts.compare = [argv[++i], argv[++i]];
    }
  }
  return opts;
}

const BENCH_LINE_RE =
  /^(Benchmark\S+?)(?:-\d+)?\s+(\d+)\s+([0-9.]+)\s+ns\/op(?:\s+([0-9.]+)\s+MB\/s)?(?:\s+([0-9.]+)\s+B\/op)?(?:\s+([0-9.]+)\s+allocs\/op)?/;

export function parseBenchText(text) {
  const groups = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const m = rawLine.trim().match(BENCH_LINE_RE);
    if (!m) continue;
    const name = m[1];
    const entry = {
      ns: Number(m[3]),
      mbps: m[4] ? Number(m[4]) : null,
      bytes: m[5] ? Number(m[5]) : null,
      allocs: m[6] ? Number(m[6]) : null,
    };
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(entry);
  }
  const summary = new Map();
  for (const [name, samples] of groups) {
    summary.set(name, {
      runs: samples.length,
      ns: median(samples.map((s) => s.ns)),
      mbps: samples[0].mbps !== null ? median(samples.map((s) => s.mbps)) : null,
      bytes: samples[0].bytes !== null ? median(samples.map((s) => s.bytes)) : null,
      allocs: samples[0].allocs !== null ? median(samples.map((s) => s.allocs)) : null,
    });
  }
  return summary;
}

function median(vals) {
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function fmtDuration(ns) {
  if (ns >= 1e6) return `${(ns / 1e6).toFixed(2)} ms`;
  if (ns >= 1e3) return `${(ns / 1e3).toFixed(1)} µs`;
  return `${ns.toFixed(0)} ns`;
}

function fmtBytes(b) {
  if (b === null) return "-";
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b.toFixed(0)} B`;
}

function fmtAllocs(a) {
  if (a === null) return "-";
  return Math.round(a).toLocaleString("en-US");
}


function printSummaryTable(summary) {
  console.log("\n=== Clowder Go Hot-Path Benchmark Summary (Median) ===");
  const header = [
    "Benchmark".padEnd(50),
    "CPU/op".padStart(11),
    "Mem/op".padStart(11),
    "Allocs/op".padStart(11),
    "Throughput".padStart(12),
  ].join("  ");
  console.log(header);
  console.log("-".repeat(header.length));
  for (const [name, s] of summary) {
    const short = name.replace(/^Benchmark/, "");
    const tp = s.mbps !== null ? `${s.mbps.toFixed(1)} MB/s` : "-";
    console.log(
      [
        short.padEnd(50),
        fmtDuration(s.ns).padStart(11),
        fmtBytes(s.bytes).padStart(11),
        fmtAllocs(s.allocs).padStart(11),
        tp.padStart(12),
      ].join("  "),
    );
  }
}

function runCompare(beforePath, afterPath) {
  const before = parseBenchText(fs.readFileSync(beforePath, "utf8"));
  const after = parseBenchText(fs.readFileSync(afterPath, "utf8"));
  const left = sidecar(beforePath), right = sidecar(afterPath);
  comparable(left, right);
  const errors = [...goErrors(before, left.meta?.params.count), ...goErrors(after, right.meta?.params.count)];
  if (errors.length) throw Error(errors.join(", "));
  const names = [...new Set([...before.keys(), ...after.keys()])];

  console.log(`\n=== Benchmark Delta: ${beforePath} -> ${afterPath} ===`);
  const header = [
    "Benchmark".padEnd(46),
    "CPU(old->new)".padStart(23),
    "ΔCPU".padStart(8),
    "Mem(old->new)".padStart(23),
    "ΔMem".padStart(8),
    "ΔAllocs".padStart(8),
  ].join("  ");
  console.log(header);
  console.log("-".repeat(header.length));

  for (const name of names) {
    const b = before.get(name);
    const a = after.get(name);
    if (!b || !a) { console.log(name, "N/A (missing)"); continue; }
    const short = name.replace(/^Benchmark/, "");
    console.log(
      [
        short.padEnd(46),
        `${fmtDuration(b.ns)} -> ${fmtDuration(a.ns)}`.padStart(23),
        fmtDelta(b.ns, a.ns).padStart(8),
        `${fmtBytes(b.bytes)} -> ${fmtBytes(a.bytes)}`.padStart(23),
        fmtDelta(b.bytes, a.bytes).padStart(8),
        fmtDelta(b.allocs, a.allocs).padStart(8),
      ].join("  "),
    );
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.compare) {
    runCompare(opts.compare[0], opts.compare[1]);
    return;
  }

  const args = [
    "test",
    "-run=^$",
    `-bench=${opts.bench}`,
    `-benchtime=${opts.benchtime}`,
    `-count=${opts.count}`,
    "-benchmem",
    ...BENCH_PACKAGES,
  ];
  console.log(`> go ${args.join(" ")}`);
  let stdout = "";
  const code = await new Promise(resolve => {
    const child = spawn("go", args, { windowsHide: true, cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stdout += text;
      process.stdout.write(text);
    });
    child.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
    });
    child.on("error", err => resolve(err.message));
    child.on("close", (status) => resolve(status ?? 1));
  });
  const { count, bench, benchtime } = opts;
  const errors = goErrors(parseBenchText(stdout), count);
  if (code) errors.push("go test exit " + code);
  const report = snapshot({}, { count, bench, benchtime }, errors);

  if (opts.save) {
    const outPath = path.resolve(opts.save);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, stdout, "utf8");
    console.log(`\nSaved raw benchmark output to ${outPath}`);
  }
  finish(report, opts.save && opts.save + ".meta.json");
  printSummaryTable(parseBenchText(stdout));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
