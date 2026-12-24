import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

export function snapshot(metrics, params, errors = [], missing = [], browser = null, pageErrors = []) {
  let commit = null;
  try { commit = execFileSync("git", ["rev-parse", "HEAD"], { windowsHide: true, encoding: "utf8" }).trim(); }
  catch (e) { missing = [...missing, e.message]; }
  const env = { os: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model, node: process.version, browser, commit };
  const reasons = [...new Set([...errors, ...pageErrors, ...missing])];
  return { status: errors.length || pageErrors.length ? "invalid" : missing.length ? "incomplete" : "valid",
    meta: { timestamp: new Date().toISOString(), env, params, reasons, pageErrors }, metrics };
}

export function finish(report, file) {
  if (file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
  }
  if (report.status !== "valid") console.warn(report.status, report.meta.reasons);
  if (report.status === "invalid") process.exitCode = 1;
}

export function check(report) {
  if (report.status === "invalid" || (report.meta?.pageErrors?.length || report.meta?.pageErrors > 0))
    throw Error("invalid benchmark: " + JSON.stringify(report.meta?.reasons));
  if (!report.meta?.env) console.warn("Legacy environment unverified");
  if (report.status === "incomplete") console.warn("incomplete", report.meta.reasons);
}

export function comparable(a, b) {
  check(a);
  check(b);
  if (!a.meta?.env || !b.meta?.env) return;
  for (const key of ["os", "arch", "cpu", "node", "browser"]) {
    if (a.meta.env[key] !== b.meta.env[key]) throw Error("Not comparable: " + key);
  }
  if (JSON.stringify(a.meta.params) !== JSON.stringify(b.meta.params)) throw Error("Not comparable: parameters");
}

export function delta(a, b, direction = "lower") {
  if (![a,b].every(Number.isFinite)) return "N/A (missing)";
  const diff = b - a;
  const worse = direction === "higher" ? diff < 0 : diff > 0;
  return (diff > 0 ? "+" : "") + (a ? (100 * diff / Math.abs(a)).toFixed(1) + "%" : diff) +
    (worse ? " REGRESSION" : "");
}

export function goErrors(groups, count) {
  if (!groups.size) return ["empty benchmark"];
  return [...groups].filter(([,v]) => v.runs < count).map(([name]) => "missing runs: " + name);
}

export function sidecar(file) {
  return fs.existsSync(file + ".meta.json") ? JSON.parse(fs.readFileSync(file + ".meta.json", "utf8")) : {};
}

export function checkCoverage(samples) {
  if (samples.some(Boolean) && !samples.every(Boolean)) throw Error("interrupted process sampling");
}

export function webErrors({ switches, moved, frames, token, markers, heap, streamHeap, works }) {
  return Object.entries({ switches: switches === 5, moved, frames: frames.every(n => n > 0) && frames.length === 7,
    token: token > 0, markers, heap: heap.every(n => n > 0),
    streamHeap: streamHeap.length >= 4 && streamHeap.every(n => n > 0), works })
    .filter(([,ok]) => !ok).map(([name]) => "missing " + name);
}
