#!/usr/bin/env node
/**
 * Entry bundle gzip size budget guard for `web/dist`.
 * Parses `index.html` entry <script> and <link rel="stylesheet"> assets so lazy chunks
 * (e.g. Mermaid diagram sub-bundles) do not trigger false alarms while synchronous
 * main-bundle bloat is caught immediately at build time.
 *
 * Zero third-party dependencies.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, "../..");
const DEFAULT_DIST_DIR = path.join(DEFAULT_ROOT, "web", "dist");
const DEFAULT_RATCHET_PATH = path.join(DEFAULT_ROOT, ".catscoop.ratchet.json");

export function measureEntryBundle(distDir = DEFAULT_DIST_DIR) {
  const htmlPath = path.join(distDir, "index.html");
  if (!fs.existsSync(htmlPath)) {
    throw new Error(`Missing built index.html at ${htmlPath} (run web build first)`);
  }
  const html = fs.readFileSync(htmlPath, "utf8");
  const entryFiles = [];
  let entryJsGzipBytes = 0;
  let entryCssGzipBytes = 0;

  for (const m of html.matchAll(/(?:src|href)=["'](\.?\/assets\/[^"']+)["']/g)) {
    const assetRel = m[1].replace(/^\.?\/+/, "");
    const abs = path.join(distDir, ...assetRel.split("/"));
    if (!fs.existsSync(abs)) {
      throw new Error(`index.html references missing asset: ${assetRel}`);
    }
    const raw = fs.readFileSync(abs);
    const gzip = zlib.gzipSync(raw).length;
    const kind = assetRel.endsWith(".js") ? "js" : assetRel.endsWith(".css") ? "css" : "other";
    if (kind === "js") entryJsGzipBytes += gzip;
    if (kind === "css") entryCssGzipBytes += gzip;
    entryFiles.push({ path: assetRel, kind, rawBytes: raw.length, gzipBytes: gzip });
  }

  return {
    entryJsGzipBytes,
    entryCssGzipBytes,
    entryJsGzipKB: entryJsGzipBytes / 1024,
    entryCssGzipKB: entryCssGzipBytes / 1024,
    entryFiles,
  };
}

export function evaluateBundleBudget(metrics, limits = {}) {
  const violations = [];
  const jsCount = (metrics.entryFiles || []).filter((f) => f.kind === "js").length;
  if (jsCount === 0) {
    violations.push("未在 index.html 中识别到任何首屏 JS 入口资产（可能构建路径或标签格式已变更）");
  }
  if (typeof limits.maxEntryJsGzipKB === "number" && metrics.entryJsGzipKB > limits.maxEntryJsGzipKB) {
    violations.push(
      `首屏入口 JS gzip 达 ${metrics.entryJsGzipKB.toFixed(1)} KB，超过预算上限 ${limits.maxEntryJsGzipKB} KB（请检查是否把重库同步引入了主包，改用动态 import()）`
    );
  }
  if (typeof limits.maxEntryCssGzipKB === "number" && metrics.entryCssGzipKB > limits.maxEntryCssGzipKB) {
    violations.push(
      `首屏入口 CSS gzip 达 ${metrics.entryCssGzipKB.toFixed(1)} KB，超过预算上限 ${limits.maxEntryCssGzipKB} KB`
    );
  }
  return { passed: violations.length === 0, violations };
}

function resolveBundleLimits(ratchet) {
  const custom = ratchet?.custom || {};
  const legacy = ratchet?.limits || {};
  const fromCap = (cap) => (typeof cap?.limit === "number" ? cap.limit + (typeof cap.buffer === "number" ? cap.buffer : 0) : undefined);
  return {
    maxEntryJsGzipKB: fromCap(custom.entryJsGzipKB) ?? legacy.maxEntryJsGzipKB ?? 960,
    maxEntryCssGzipKB: fromCap(custom.entryCssGzipKB) ?? legacy.maxEntryCssGzipKB ?? 145,
  };
}

function runCli() {
  const distDir = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_DIST_DIR;
  const ratchetPath = process.argv[3] ? path.resolve(process.argv[3]) : DEFAULT_RATCHET_PATH;
  const ratchet = JSON.parse(fs.readFileSync(ratchetPath, "utf8"));
  const limits = resolveBundleLimits(ratchet);
  const metrics = measureEntryBundle(distDir);
  const res = evaluateBundleBudget(metrics, limits);
  if (res.passed) {
    console.log(
      `[bundle-budget] PASS · 首屏 JS ${metrics.entryJsGzipKB.toFixed(1)}/${limits.maxEntryJsGzipKB ?? "-"} KB gz | 首屏 CSS ${metrics.entryCssGzipKB.toFixed(1)}/${limits.maxEntryCssGzipKB ?? "-"} KB gz`
    );
    return;
  }
  console.error("[bundle-budget] FAIL · 首屏产物体积超预算：");
  for (const v of res.violations) console.error(`  ✗ ${v}`);
  process.exit(1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli();
}
