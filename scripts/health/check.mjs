#!/usr/bin/env node
/**
 * Clowder-L Anti-Rot Ratchet Guard & Agent Complexity Hotspot Scanner.
 * Zero third-party dependencies. Shares analysis primitives with `collect.mjs` via `analyzer.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BOOT_DOCS, DuplicationTracker, LONG_FUNC_MIN_LOC,
  analyzeCouplingGraph, analyzeGoSources, analyzeSourceBuffer, analyzeWebImports,
  applyAlterTableStatements, buildModuleTopology, classifyFile, computeComplexityIndex, computeHubs,
  countCodeDebtMarkers, countLines, countTestSkips, execGit, extractGoStringLiterals, extractSqliteTableNames,
  isBizNonCss, isDebtTracked, isInternalBizGo, isNonTestSource, isTestFile, isTestSource,
  normalizedByteLength, parseCreateTableStatements, readFileIfFile, topModule,
} from "./analyzer.mjs";
import { SEMANTIC_REVIEW_THRESHOLDS, evaluateSemanticReviewWarning, resolveReviewBase, scanSemanticReviewDelta } from "./review_warn.mjs";
export { SEMANTIC_REVIEW_THRESHOLDS, evaluateSemanticReviewWarning, resolveReviewBase, scanSemanticReviewDelta };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, "../..");
const DEFAULT_RATCHET_PATH = path.join(__dirname, "ratchet.json");

export const DOC_LINK_CHECK_FILES = new Set(["AGENTS.md", "DESIGN.md", "docs/ui-review-cases.md"]);
export const HARD_GO_PERF_RULES = new Set(["loop-regexp-compile", "ticker-no-stop", "loop-sql-query", "loop-subprocess"]);
export const WIDE_TABLE_WARN_COLS = 40;
export const COMPAT_SUNSET_WARN_DAYS = 14;
export const DEFAULT_HEALTH_SELF_MAX_FILE_LOC = 1250;
export const DEFAULT_LIMITS = {
  newFileMaxLoc: 800,
  fileBuffer: 50,
  newFileMaxKB: 32,
  fileKBBuffer: 2,
  newFuncMaxLoc: LONG_FUNC_MIN_LOC,
  funcBuffer: 20,
  newComponentMaxStates: 25,
  stateBuffer: 3,
  agentsMdMaxKB: 14,
  bootDocsMaxKB: 24,
};
const fileSizeKB = (bytes) => Math.ceil(((bytes || 0) * 10) / 1024) / 10;

const DOC_EXTERNAL_SCHEME_RE = /^(?:https?:|mailto:|tel:|data:|file:|clowder:)/i;
const DOC_FENCE_RE = /^\s*(```|~~~)/;
const DOC_INLINE_CODE_RE = /`[^`]*`/g;
const DOC_MD_LINK_RE = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;
const DOC_LINK_TITLE_RE = /\s+(?:"[^"]*"|'[^']*')\s*$/;
const COMPAT_SUNSET_FILE_RE = /^(?:internal|cmd|web\/src|scripts)\/.+\.(?:go|ts|tsx|mts|cts|js|jsx|mjs|cjs|sh)$/;
const COMPAT_SUNSET_TEST_RE = /(?:_test\.go|\.(?:test|spec)\.[^/]+|^web\/tests\/|^scripts\/health\/check\.mjs$)/;
const COMPAT_SUNSET_MARKER_RE = /\bcompat\s*\(\s*sunset\s*:\s*([^)\s]+)\s*\)/i;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const isHealthSelfFile = (normRel) =>
  normRel.startsWith("scripts/health/") && (isNonTestSource(normRel) || isTestSource(normRel));
const STORE_SCHEMA_FILE = "internal/store/store_schema.go";

const isDocLinkCheckFile = (rel) => DOC_LINK_CHECK_FILES.has(rel) || /^docs\/postmortem\/.+\.md$/.test(rel);

function normalizeDocLinkTarget(raw) {
  let target = raw.trim();
  target = target.startsWith("<") && target.endsWith(">")
    ? target.slice(1, -1).trim()
    : target.replace(DOC_LINK_TITLE_RE, "").trim();
  if (!target || target.startsWith("#") || DOC_EXTERNAL_SCHEME_RE.test(target)) return null;
  if (/<[^>]+>|\$\{|\{[^}]+\}|\.\.\./.test(target)) return null;
  let clean = target.split("#", 1)[0].split("?", 1)[0];
  try { clean = decodeURIComponent(clean); } catch { /* keep raw */ }
  return clean ? { raw: target, clean } : null;
}

export function scanDocLinks(rootDir, files) {
  const issues = [];
  for (const rel of files) {
    const normRel = rel.replace(/\\/g, "/");
    if (!isDocLinkCheckFile(normRel)) continue;
    const text = readFileIfFile(path.join(rootDir, normRel));
    if (text === null) continue;
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    let fence = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fm = line.match(DOC_FENCE_RE);
      if (fm) {
        if (!fence) fence = fm[1];
        else if (line.trimStart().startsWith(fence)) fence = null;
        continue;
      }
      if (fence) continue;
      const stripped = line.replace(DOC_INLINE_CODE_RE, "");
      DOC_MD_LINK_RE.lastIndex = 0;
      let match;
      while ((match = DOC_MD_LINK_RE.exec(stripped)) !== null) {
        const parsed = normalizeDocLinkTarget(match[1]);
        if (!parsed) continue;
        const resolved = path.resolve(rootDir, path.dirname(normRel), parsed.clean);
        const relFromRoot = path.relative(rootDir, resolved);
        const escapesRoot = relFromRoot === ".." || relFromRoot.startsWith(".." + path.sep) || path.isAbsolute(relFromRoot);
        if (escapesRoot || !fs.existsSync(resolved)) issues.push({ file: normRel, line: i + 1, target: parsed.raw });
      }
    }
  }
  return issues;
}

function formatLocalISODate(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getFullYear(), 4)}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function parseStrictISODateUTC(raw) {
  const m = ISO_DATE_RE.exec(String(raw || "").trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const utc = Date.UTC(y, mo - 1, d);
  const dt = new Date(utc);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d ? utc : null;
}

function extractLineCommentText(line, isShell) {
  const trimmed = line.trimStart();
  if (isShell) {
    if (trimmed.startsWith("#")) return trimmed;
    const idx = line.indexOf(" #");
    return idx >= 0 ? line.slice(idx + 1) : "";
  }
  if (/^(?:\/\/|\/\*|\*)/.test(trimmed)) return trimmed;
  const slashIdx = line.indexOf("//"), blockIdx = line.indexOf("/*");
  if (slashIdx >= 0 && (blockIdx < 0 || slashIdx < blockIdx)) return line.slice(slashIdx);
  return blockIdx >= 0 ? line.slice(blockIdx) : "";
}

export function scanCompatSunsets(rootDir, files, nowDate = formatLocalISODate()) {
  const todayStr = String(nowDate || formatLocalISODate()).trim();
  const todayUTC = parseStrictISODateUTC(todayStr) ?? parseStrictISODateUTC(formatLocalISODate());
  const markers = [];
  for (const rel of files) {
    const normRel = rel.replace(/\\/g, "/");
    if (!COMPAT_SUNSET_FILE_RE.test(normRel) || COMPAT_SUNSET_TEST_RE.test(normRel)) continue;
    const text = readFileIfFile(path.join(rootDir, normRel));
    if (text === null) continue;
    const isShell = normRel.endsWith(".sh");
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const comment = extractLineCommentText(lines[i], isShell);
      const m = comment && COMPAT_SUNSET_MARKER_RE.exec(comment);
      if (!m) continue;
      const sunset = m[1];
      const sunsetUTC = parseStrictISODateUTC(sunset);
      if (sunsetUTC === null) {
        markers.push({ file: normRel, line: i + 1, sunset, today: todayStr, status: "invalid", daysLeft: null });
        continue;
      }
      const daysLeft = Math.round((sunsetUTC - todayUTC) / 86_400_000);
      const status = daysLeft < 0 ? "expired" : daysLeft <= COMPAT_SUNSET_WARN_DAYS ? "soon" : "active";
      markers.push({ file: normRel, line: i + 1, sunset, today: todayStr, status, daysLeft });
    }
  }
  return markers;
}

export function scanStoreTableColumns(rootDir, files) {
  const relFiles = (files || []).map((f) => f.replace(/\\/g, "/")).filter(isInternalBizGo).sort();
  if (!relFiles.length) return [];
  const pkgTables = new Map(), fileContents = [];
  for (const rel of relFiles) {
    const src = readFileIfFile(path.join(rootDir, rel));
    if (src === null) continue;
    const pkg = topModule(rel);
    fileContents.push({ rel, pkg, src });
    const created = new Map();
    for (const lit of extractGoStringLiterals(src)) parseCreateTableStatements(lit, created, { includeVirtual: false });
    if (created.size > 0) {
      let tblMap = pkgTables.get(pkg);
      if (!tblMap) { tblMap = new Map(); pkgTables.set(pkg, tblMap); }
      for (const [tableName, cols] of created.entries()) {
        const prev = tblMap.get(tableName);
        if (prev) for (const c of cols) prev.cols.add(c);
        else tblMap.set(tableName, { file: rel, cols: new Set(cols) });
      }
    }
  }
  for (const { pkg, src } of fileContents) {
    const tblMap = pkgTables.get(pkg);
    if (!tblMap) continue;
    const rawCols = new Map([...tblMap.entries()].map(([t, e]) => [t, e.cols]));
    for (const lit of extractGoStringLiterals(src)) applyAlterTableStatements(lit, rawCols);
    for (const [t, cols] of rawCols.entries()) if (!tblMap.has(t)) tblMap.set(t, { file: `${pkg}/`, cols });
  }
  const out = [];
  for (const [pkg, tblMap] of pkgTables.entries()) {
    for (const [table, entry] of tblMap.entries()) {
      const columns = [...entry.cols].sort();
      out.push({ table, pkg, file: entry.file, cols: columns.length, columns });
    }
  }
  return out.sort((a, b) => b.cols - a.cols || a.table.localeCompare(b.table) || a.pkg.localeCompare(b.pkg));
}

function listWorkspaceFiles(rootDir) {
  return execGit(rootDir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { maxBuffer: 32 * 1024 * 1024 })
    .split("\0")
    .filter(Boolean);
}

export function scanWorkspace(rootDir = DEFAULT_ROOT, opts = {}) {
  const files = opts.files || listWorkspaceFiles(rootDir);
  const bizFiles = new Map(), goFuncs = new Map(), webFuncs = new Map(), webComponents = new Map();
  const webImportsByFile = new Map(), webRuntimeImportsByFile = new Map(), debtByFile = new Map(), healthSelfFiles = new Map();
  const goPerfIssues = [], sqliteTableKeys = new Set(), knownWebFiles = new Set(), edgeSet = new Set();
  const dupTracker = new DuplicationTracker();
  const sources = new Map(), goTestSources = new Map();
  let bootBytes = 0, agentsBytes = 0, debtMarkers = 0, codeDebtMarkers = 0, testSkips = 0, healthSelfLoc = 0;

  const recordDebt = (rel, cd, ts) => {
    if (cd + ts <= 0) return;
    codeDebtMarkers += cd; testSkips += ts; debtMarkers += cd + ts; debtByFile.set(rel, cd + ts);
  };
  for (const rel of files) {
    const normRel = rel.replace(/\\/g, "/");
    const abs = path.join(rootDir, rel);
    const isBoot = BOOT_DOCS.has(rel);
    const isHealthSelf = isHealthSelfFile(normRel);
    const biz = isBizNonCss(rel);
    const debtTracked = isDebtTracked(rel) && /\.(go|ts|tsx|mts|cts|js|jsx)$/.test(rel);
    const isGoTest = /^(?:internal|cmd)\/.+_test\.go$/.test(rel);
    if (!isBoot && !isHealthSelf && !biz && !debtTracked && !isGoTest) continue;

    const entry = readFileIfFile(abs, null);
    if (!entry) continue;
    const { content: buf } = entry;
    if (isBoot) {
      const bytes = normalizedByteLength(buf);
      bootBytes += bytes;
      if (rel === "AGENTS.md") agentsBytes = bytes;
      continue;
    }
    if (isHealthSelf) {
      const loc = countLines(buf.toString("utf8"));
      healthSelfFiles.set(normRel, loc);
      healthSelfLoc += loc;
    }
    if (isGoTest) goTestSources.set(rel, buf);
    if (!biz) {
      if (debtTracked) {
        const txt = buf.toString("utf8");
        recordDebt(rel, countCodeDebtMarkers(txt), isTestFile(rel) ? countTestSkips(txt) : 0);
      }
      continue;
    }
    sources.set(rel, buf);
  }

  const goBatch = new Map(sources);
  for (const [rel, buf] of goTestSources) goBatch.set(rel, buf);
  const go = analyzeGoSources(goBatch, { symbols: Boolean(opts.includeSymbols) });
  const goSerialTests = [];
  for (const rel of [...goTestSources.keys()].sort()) {
    for (const st of go.get(rel)?.SerialTests || []) goSerialTests.push({ path: rel, name: st.name, line: st.line });
  }

  const httpRouteSet = new Set();
  let goBranches = 0, webBranches = 0, goDepEdges = 0;
  for (const [rel, buf] of sources) {
    const info = analyzeSourceBuffer(rel, buf, go.get(rel));
    if (!info) continue;
    recordDebt(rel, info.codeDebtCount || 0, info.testSkipCount || 0);
    const { cat } = classifyFile(rel);
    bizFiles.set(rel, { path: rel, loc: info.loc, bytes: info.bytes, kind: cat === "go_biz" ? "Go" : "Web" });
    if (info.dup) dupTracker.updateFile(rel, info.dup);
    for (const fn of info.goFuncDetails) goFuncs.set(fn.key, { ...fn, path: rel });
    for (const issue of info.goPerfIssues || []) goPerfIssues.push(issue);
    for (const fn of info.webFuncDetails) webFuncs.set(fn.key, { ...fn, path: rel });
    if (cat === "go_biz") {
      goBranches += info.branches || 0;
      goDepEdges += info.edges.length;
    } else if (cat === "web_biz") {
      webBranches += info.branches || 0;
      knownWebFiles.add(rel);
      if (info.webImports.length > 0) webImportsByFile.set(rel, info.webImports);
      if (info.webRuntimeImports.length > 0) webRuntimeImportsByFile.set(rel, info.webRuntimeImports);
    }
    for (const r of info.httpRoutes || []) httpRouteSet.add(r);
    if (info.sqliteTables?.length) {
      const pkg = topModule(rel);
      for (const tbl of info.sqliteTables) sqliteTableKeys.add(`${pkg}::${tbl}`);
    }
    if (info.states > 0 || (info.refs || 0) > 0 || info.effects > 0) {
      webComponents.set(rel, { path: rel, states: info.states, refs: info.refs || 0, effects: info.effects, loc: info.loc });
    }
    for (const e of info.edges) edgeSet.add(e);
  }

  const { webEdgeSet, webDepEdges, webFoundationViolations, webCouplingGraph } = analyzeWebImports(webImportsByFile, knownWebFiles);

  let locSum = 0, locSqSum = 0, bigFiles = 0;
  for (const f of bizFiles.values()) {
    locSum += f.loc;
    locSqSum += f.loc * f.loc;
    if (f.loc >= 1000) bigFiles++;
  }
  const wFileLoc = locSum > 0 ? Math.round(locSqSum / locSum) : 0;
  const goLongFuncs = goFuncs.size, webLongFuncs = webFuncs.size, longFuncs = goLongFuncs + webLongFuncs;
  const couplingGraph = analyzeCouplingGraph(edgeSet);
  const totalNetCouplingEdges = couplingGraph.coupling + webCouplingGraph.coupling;
  const branches = goBranches + webBranches, depEdges = goDepEdges + webDepEdges;
  const routes = httpRouteSet.size, surface = routes + sqliteTableKeys.size;
  const bootKB = bootBytes / 1024, agentsKB = agentsBytes / 1024;
  const complexity = computeComplexityIndex({ surface, branches, depEdges, bootKB: Number(bootKB.toFixed(1)) });
  const dupSummary = dupTracker.getSummary();
  const goHardPerfIssues = goPerfIssues.filter((i) => HARD_GO_PERF_RULES.has(i.rule)).length;
  const goLoopStringConcat = goPerfIssues.filter((i) => i.rule === "loop-string-concat").length;
  const docLinkIssues = scanDocLinks(rootDir, files);
  const compatSunsets = scanCompatSunsets(rootDir, files, opts.nowDate);
  const storeTables = scanStoreTableColumns(rootDir, files);
  const shouldScanReviewDelta = opts.reviewBase !== false && opts.reviewBase !== "none" && (opts.reviewBase !== undefined || !opts.files);
  const semanticReviewDelta = shouldScanReviewDelta
    ? scanSemanticReviewDelta(rootDir, {
        baseRef: typeof opts.reviewBase === "string" ? opts.reviewBase : "",
        env: opts.env,
        workspaceFiles: files,
        parseStoreTables: extractSqliteTableNames,
      })
    : null;

  return {
    summary: {
      complexity, surface, routes, branches, goBranches, webBranches, depEdges, goDepEdges, webDepEdges,
      wFileLoc, longFuncs, goLongFuncs, webLongFuncs, bigFiles,
      couplingEdges: couplingGraph.coupling, totalCouplingEdges: couplingGraph.totalEdges, maxChainDepth: couplingGraph.maxDepth,
      webCouplingEdges: webCouplingGraph.coupling, webTotalCouplingEdges: webCouplingGraph.totalEdges,
      webCycleNodes: webCouplingGraph.cycleNodes, webFoundationViolations: webFoundationViolations.length,
      totalNetCouplingEdges, bootKB, agentsKB, debtMarkers, codeDebtMarkers, testSkips,
      goHardPerfIssues, goLoopStringConcat, goSerialTests: goSerialTests.length,
      docLinkIssues: docLinkIssues.length,
      compatSunsetExpired: compatSunsets.filter((m) => m.status === "expired").length,
      compatSunsetInvalid: compatSunsets.filter((m) => m.status === "invalid").length,
      compatSunsetSoon: compatSunsets.filter((m) => m.status === "soon").length,
      maxTableCols: storeTables[0]?.cols ?? 0,
      maxTableName: storeTables[0]?.table ?? "",
      wideTableWarnings: storeTables.filter((t) => t.cols >= WIDE_TABLE_WARN_COLS).length,
      sqliteTables: sqliteTableKeys.size,
      bizFileCount: bizFiles.size, bizLoc: locSum,
      dupRate: dupSummary.dupRate, dupLines: dupSummary.dupLines,
      healthSelfLoc,
    },
    bizFiles, goFuncs, webFuncs, goPerfIssues, goSerialTests, docLinkIssues, compatSunsets, storeTables,
    healthSelfFiles,
    semanticReviewDelta,
    semanticReviewStatus: !shouldScanReviewDelta ? "disabled" : semanticReviewDelta ? "compared" : "unavailable",
    webComponents, edgeSet, netCouplingEdges: couplingGraph.netEdges, longestChain: couplingGraph.longestChain,
    webEdgeSet, webNetCouplingEdges: webCouplingGraph.netEdges, webCycles: webCouplingGraph.cycles,
    webMutualPairs: webCouplingGraph.mutualPairs, webFoundationViolations,
    pkgHubs: computeHubs(edgeSet), webPkgHubs: computeHubs(webEdgeSet),
    debtByFile, dupTracker,
    ...(opts.includeSymbols ? { topology: buildModuleTopology({ goEdgeSet: edgeSet, webEdgeSet, bizFiles, goMap: go, webImportsByFile, webRuntimeImportsByFile, knownWebFiles }) } : {}),
  };
}

export function buildInitialRatchet(scan, limits = DEFAULT_LIMITS) {
  const pickMap = (entries, pred) => {
    const out = {};
    for (const [k, v] of entries.sort((a, b) => a[0].localeCompare(b[0]))) if (pred(v)) out[k] = v;
    return out;
  };
  const s = scan.summary;
  return {
    version: 1,
    limits: {
      ...limits,
      maxCouplingEdges: s.couplingEdges,
      maxChainDepth: s.maxChainDepth,
      maxWebCouplingEdges: s.webCouplingEdges ?? 0,
      maxWebCycleNodes: 0,
      maxDupLines: s.dupLines ?? 0,
      maxDebtMarkers: s.debtMarkers,
      maxCodeDebtMarkers: s.codeDebtMarkers ?? 0,
      maxGoLoopStringConcat: s.goLoopStringConcat ?? 0,
      maxGoSerialTests: s.goSerialTests ?? 0,
      ...(s.healthSelfLoc > 0
        ? {
            maxHealthSelfLoc: s.healthSelfLoc,
            healthSelfMaxFileLoc: limits.healthSelfMaxFileLoc ?? DEFAULT_HEALTH_SELF_MAX_FILE_LOC,
          }
        : {}),
    },
    files: pickMap([...scan.bizFiles.values()].map((f) => [f.path, f.loc]), (v) => v > limits.newFileMaxLoc),
    fileBytesKB: pickMap([...scan.bizFiles.values()].map((f) => [f.path, fileSizeKB(f.bytes)]), (v) => v > limits.newFileMaxKB),
    goFuncs: pickMap([...scan.goFuncs.values()].map((fn) => [fn.key, fn.loc]), (v) => v >= limits.newFuncMaxLoc),
    webFuncs: pickMap([...(scan.webFuncs?.values() || [])].map((fn) => [fn.key, fn.loc]), (v) => v >= limits.newFuncMaxLoc),
    webStates: pickMap([...scan.webComponents.values()].map((c) => [c.path, c.states + (c.refs || 0)]), (v) => v >= limits.newComponentMaxStates),
  };
}

const SCALAR_RATCHET_SPECS = [
  {
    limitKey: "maxCouplingEdges", sumKey: "couplingEdges", rule: "coupling-edges", target: () => "internal/*",
    violMsg: (v, lim, scan) => `internal/* 净跨包耦合边增至 ${v} 条（水位上限 ${lim} 条，总边 ${scan.summary.totalCouplingEdges}），请勿引入新的横向或反向耦合`,
    impMsg: (v, lim, scan) => `净跨包耦合边减少 ${lim} -> ${v}（总边 ${scan.summary.totalCouplingEdges}）`,
  },
  {
    limitKey: "maxChainDepth", sumKey: "maxChainDepth", rule: "coupling-depth", target: () => "internal/*",
    violMsg: (v, lim, scan) => `internal/* 最长依赖链增至 ${v} 层（水位上限 ${lim} 层）：${(scan.longestChain || []).join(" -> ")}`,
    impMsg: (v, lim) => `最长依赖链缩短 ${lim} -> ${v} 层`,
  },
  {
    limitKey: "maxWebCouplingEdges", sumKey: "webCouplingEdges", rule: "web-coupling-edges", target: () => "web/src/*",
    violMsg: (v, lim, scan) => `web/src/* 净跨模块耦合边增至 ${v} 条（水位上限 ${lim} 条，总边 ${scan.summary.webTotalCouplingEdges}），请勿引入新的反向或跨子域耦合`,
    impMsg: (v, lim, scan) => `前端净跨模块耦合边减少 ${lim} -> ${v}（总边 ${scan.summary.webTotalCouplingEdges}）`,
  },
  {
    limitKey: "maxDupLines", sumKey: "dupLines", rule: "dup-lines", target: () => "internal/, cmd/, web/src/",
    violMsg: (v, lim, scan) => {
      const topPairs = scan.dupTracker?.getTopPairs({ top: 3 }).map((d) => `${d.fileA}:${d.sampleLineA} <-> ${d.fileB}:${d.sampleLineB} (${d.dupLines}行)`).join("; ") || "";
      return `跨文件归一化重复代码增至 ${v} 行（水位上限 ${lim} 行，重复率 ${(scan.summary.dupRate ?? 0).toFixed(2)}%）；请抽取共享辅助模块${topPairs ? `：${topPairs}` : ""}`;
    },
    impMsg: (v, lim, scan) => `跨文件重复代码减少 ${lim} -> ${v} 行（${(scan.summary.dupRate ?? 0).toFixed(2)}%）`,
  },
  {
    limitKey: "maxCodeDebtMarkers", sumKey: "codeDebtMarkers", rule: "code-debt-markers", target: () => "internal/, cmd/, web/src/",
    violMsg: (v, lim) => `业务债务标记（TODO/FIXME/HACK/@ts-ignore/@ts-expect-error/eslint-disable/oxlint-disable）增至 ${v} 处（水位上限 ${lim} 处）`,
    impMsg: (v, lim) => `业务债务标记减少 ${lim} -> ${v}`,
  },
  {
    limitKey: "maxDebtMarkers", sumKey: "debtMarkers", rule: "debt-markers", target: () => "internal/, cmd/, web/src/",
    violMsg: (v, lim) => `放水/债务标记（TODO/FIXME/HACK/@ts-ignore/eslint-disable/oxlint-disable/t.Skip）增至 ${v} 处（水位上限 ${lim} 处）`,
    impMsg: (v, lim) => `放水/债务标记减少 ${lim} -> ${v}`,
  },
  {
    limitKey: "maxGoLoopStringConcat", sumKey: "goLoopStringConcat", rule: "go-perf:loop-string-concat",
    target: (scan) => (scan.goPerfIssues || []).filter((i) => i.rule === "loop-string-concat").slice(0, 5).map((i) => `${i.path}:${i.line}`).join(", ") || "internal/, cmd/",
    violMsg: (v, lim, _s, target) => `Go 循环内 string += 拼接增至 ${v} 处（水位上限 ${lim} 处；请改用 strings.Builder）：${target}`,
    impMsg: (v, lim) => `Go 循环内 string += 拼接减少 ${lim} -> ${v}`,
  },
  {
    limitKey: "maxGoSerialTests", sumKey: "goSerialTests", rule: "go-serial-tests", optional: true,
    target: (scan) => (scan.goSerialTests || []).slice(0, 5).map((t) => `${t.path}:${t.line} ${t.name}`).join(", ") || "internal/, cmd/",
    violMsg: (v, lim, _s, target) => `Go 可并行串行测试增至 ${v} 条（水位上限 ${lim} 条；请补 t.Parallel() 或注明 // serial: <原因>）：${target}`,
    impMsg: (v, lim) => `Go 可并行串行测试减少 ${lim} -> ${v} 条`,
  },
  {
    limitKey: "maxHealthSelfLoc", sumKey: "healthSelfLoc", rule: "health-self-bloat", optional: true,
    target: () => "scripts/health/*",
    violMsg: (v, lim) => `看门狗自身 scripts/health/* 膨胀至 ${v} 行（水位上限 ${lim} 行）；禁止豁免自身膨胀，请做减法瘦身`,
    impMsg: (v, lim) => `scripts/health/* 看门狗自身瘦身 ${lim} -> ${v} 行`,
  },
];

function evalMapRatchet({ items, baseMap, newMax, inclusive, buffer, minDrop, legacyRule, newRule, violations, improvements, meta }) {
  const seen = new Set();
  for (const item of items) {
    const { key, val, file, target, legacyMsg, newMsg, gradMsg, slimMsg } = meta(item);
    seen.add(key);
    if (Object.prototype.hasOwnProperty.call(baseMap, key)) {
      const base = baseMap[key];
      const maxAllowed = base + buffer;
      if (val > maxAllowed) {
        violations.push({ rule: legacyRule, file, target, actual: val, limit: maxAllowed, baseline: base, message: legacyMsg(base, maxAllowed) });
      } else if (inclusive ? val <= newMax : val < newMax) {
        improvements.push(gradMsg);
      } else if (val <= base - minDrop) {
        improvements.push(slimMsg(base));
      }
    } else if (inclusive ? val > newMax : val >= newMax) {
      violations.push({ rule: newRule, file, target, actual: val, limit: inclusive ? newMax : newMax - 1, message: newMsg });
    }
  }
  return seen;
}

export function evaluateRatchet(scan, ratchet) {
  const lim = { ...DEFAULT_LIMITS, ...(ratchet.limits || {}) };
  const violations = [], improvements = [], warnings = [];

  // 1-3. Per-item map ratchets (files, goFuncs, webFuncs, webStates)
  const seenFiles = evalMapRatchet({
    items: scan.bizFiles.values(), baseMap: ratchet.files || {}, newMax: lim.newFileMaxLoc, inclusive: true,
    buffer: lim.fileBuffer, minDrop: 50, legacyRule: "legacy-file-growth", newRule: "new-file-size", violations, improvements,
    meta: (f) => ({
      key: f.path, val: f.loc, file: f.path, target: f.path,
      legacyMsg: (b, m) => `${f.path} 膨胀至 ${f.loc} 行，超过存量水位 ${b}（+${lim.fileBuffer} 缓冲 = ${m}）；请拆分后再合入`,
      newMsg: `新增业务文件 ${f.path} 达 ${f.loc} 行，超过新文件上限 ${lim.newFileMaxLoc} 行；请按职责拆模块`,
      gradMsg: `文件 ${f.path} 已瘦身至 ${f.loc} 行（可从存量豁免移除）`,
      slimMsg: (b) => `文件 ${f.path} 已瘦身 ${b} -> ${f.loc} 行`,
    }),
  });
  for (const oldPath of Object.keys(ratchet.files || {})) {
    if (!seenFiles.has(oldPath)) improvements.push(`存量巨石 ${oldPath} 已删除或拆分（可移除水位）`);
  }
  if (typeof lim.newFileMaxKB === "number") {
    const kbBuf = lim.fileKBBuffer ?? 2;
    const seenKB = evalMapRatchet({
      items: scan.bizFiles.values(), baseMap: ratchet.fileBytesKB || {}, newMax: lim.newFileMaxKB, inclusive: true,
      buffer: kbBuf, minDrop: 4, legacyRule: "legacy-file-bytes-growth", newRule: "new-file-bytes", violations, improvements,
      meta: (f) => {
        const kb = fileSizeKB(f.bytes);
        return {
          key: f.path, val: kb, file: f.path, target: f.path,
          legacyMsg: (b, m) => `${f.path} 体积增至 ${kb} KB，超过存量水位 ${b} KB（+${kbBuf} 缓冲 = ${m} KB）；请按领域拆分`,
          newMsg: `业务文件 ${f.path} 达 ${kb} KB，超过单文件字节上限 ${lim.newFileMaxKB} KB（防长行文案绕过行数门禁）；请按领域拆分`,
          gradMsg: `文件 ${f.path} 体积已降至 ${kb} KB（可移除字节豁免）`,
          slimMsg: (b) => `文件 ${f.path} 体积已瘦身 ${b} -> ${kb} KB`,
        };
      },
    });
    for (const oldPath of Object.keys(ratchet.fileBytesKB || {})) {
      if (!seenKB.has(oldPath)) improvements.push(`存量高字节文件 ${oldPath} 已删除或拆分（可移除字节水位）`);
    }
  }

  for (const cfg of [
    { items: scan.goFuncs.values(), baseMap: ratchet.goFuncs || {}, legacyRule: "legacy-func-growth", newRule: "new-long-func", label: "函数", newLabel: "Go 函数" },
    { items: scan.webFuncs?.values() || [], baseMap: ratchet.webFuncs || {}, legacyRule: "legacy-web-func-growth", newRule: "new-web-long-func", label: "前端函数", newLabel: "前端函数" },
  ]) {
    const seen = evalMapRatchet({
      items: cfg.items, baseMap: cfg.baseMap, newMax: lim.newFuncMaxLoc, inclusive: false,
      buffer: lim.funcBuffer, minDrop: 30, legacyRule: cfg.legacyRule, newRule: cfg.newRule, violations, improvements,
      meta: (fn) => ({
        key: fn.key, val: fn.loc, file: fn.path, target: `${fn.path}:${fn.line}`,
        legacyMsg: (b, m) => `${fn.path}:${fn.line} ${fn.displayName}() 膨胀至 ${fn.loc} 行，超过水位 ${b}（+${lim.funcBuffer} 缓冲 = ${m}）`,
        newMsg: `新增超长${cfg.newLabel} ${fn.path}:${fn.line} ${fn.displayName}() 达 ${fn.loc} 行（上限 < ${lim.newFuncMaxLoc} 行）`,
        gradMsg: `${cfg.label} ${fn.displayName}() 已拆至 ${fn.loc} 行（可移除豁免）`,
        slimMsg: (b) => `${cfg.label} ${fn.displayName}() 已瘦身 ${b} -> ${fn.loc} 行`,
      }),
    });
    for (const oldKey of Object.keys(cfg.baseMap)) {
      if (!seen.has(oldKey)) improvements.push(`存量${cfg.label === "函数" ? "长函数" : "前端长函数"} ${oldKey} 已拆解或移除（可收紧水位）`);
    }
  }

  evalMapRatchet({
    items: scan.webComponents.values(), baseMap: ratchet.webStates || {}, newMax: lim.newComponentMaxStates, inclusive: false,
    buffer: lim.stateBuffer, minDrop: 4, legacyRule: "legacy-web-state-growth", newRule: "new-web-state-overload", violations, improvements,
    meta: (c) => {
      const refs = c.refs || 0, total = c.states + refs;
      return {
        key: c.path, val: total, file: c.path, target: c.path,
        legacyMsg: (b, m) => `${c.path} 状态数增至 ${total} 个（${c.states} useState + ${refs} useRef），超过水位 ${b}（+${lim.stateBuffer} 缓冲 = ${m}）；请抽自定义 hook 或子组件`,
        newMsg: `新增高状态组件 ${c.path} 含 ${total} 个状态钩子（${c.states} useState + ${refs} useRef，上限 < ${lim.newComponentMaxStates} 个）`,
        gradMsg: `组件 ${c.path} 状态已降至 ${total} 个（${c.states} useState + ${refs} useRef，可移除豁免）`,
        slimMsg: (b) => `组件 ${c.path} 状态已缩减 ${b} -> ${total}`,
      };
    },
  });

  // 4. Scalar structural ratchets + hard gates
  for (const spec of SCALAR_RATCHET_SPECS) {
    const cap = lim[spec.limitKey];
    if (typeof cap !== "number") continue;
    const val = scan.summary[spec.sumKey] ?? 0;
    if (val > cap) {
      const target = spec.target(scan);
      violations.push({ rule: spec.rule, target, actual: val, limit: cap, message: spec.violMsg(val, cap, scan, target) });
    } else if (val < cap) {
      improvements.push(spec.impMsg(val, cap, scan));
    }
  }

  const pushV = (rule, target, actual, limit, message, file) =>
    violations.push({ rule, ...(file ? { file } : {}), target, actual, limit, message });

  if (typeof lim.healthSelfMaxFileLoc === "number" && scan.healthSelfFiles) {
    for (const [file, loc] of [...scan.healthSelfFiles.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (loc > lim.healthSelfMaxFileLoc) {
        pushV("health-self-file-size", file, loc, lim.healthSelfMaxFileLoc, `看门狗文件 ${file} 达 ${loc} 行，超过单文件上限 ${lim.healthSelfMaxFileLoc} 行；请拆分或精简`, file);
      }
    }
  }

  if ((scan.summary.webCycleNodes ?? 0) > 0) {
    const cycleDesc = (scan.webCycles || []).slice(0, 3).map((c) => c.join(" <-> ")).join(" | ");
    pushV("web-coupling-cycles", "web/src/*", scan.summary.webCycleNodes, 0, `web/src/* 检测到 ${scan.summary.webCycleNodes} 个模块存在循环依赖（硬红线 = 0，不允许放水）：${cycleDesc || "请运行 make health-hotspots 查看环详情"}`);
  }
  for (const fv of scan.webFoundationViolations || []) {
    pushV("web-foundation-reverse-dep", fv.fromFile, 1, 0, `基础层 ${fv.srcMod} 禁止反向依赖上层模块 ${fv.dstMod}（${fv.fromFile} -> ${fv.toFile}）；请将共享逻辑/类型下沉至 web/src/lib 或通过 props/回调注入`, fv.fromFile);
  }
  if (typeof lim.agentsMdMaxKB === "number" && scan.summary.agentsKB > lim.agentsMdMaxKB) {
    pushV("agents-md-size", "AGENTS.md", scan.summary.agentsKB, lim.agentsMdMaxKB, `AGENTS.md 膨胀至 ${scan.summary.agentsKB} KB（上限 ${lim.agentsMdMaxKB} KB）；请删旧写新控制开机规则税`, "AGENTS.md");
  }
  if (typeof lim.bootDocsMaxKB === "number" && scan.summary.bootKB > lim.bootDocsMaxKB) {
    pushV("boot-docs-size", "AGENTS.md + DESIGN.md + CONTRIBUTING.md", scan.summary.bootKB, lim.bootDocsMaxKB, `开机规则文档总计膨胀至 ${scan.summary.bootKB} KB（上限 ${lim.bootDocsMaxKB} KB）；请精简热启动文档或将低频/子系统细则下沉至 docs/`);
  }

  // 5-6. Go hard perf, doc links, compat sunsets
  for (const issue of scan.goPerfIssues || []) {
    if (!HARD_GO_PERF_RULES.has(issue.rule)) continue;
    pushV(`go-perf:${issue.rule}`, `${issue.path}:${issue.line}`, 1, 0, `${issue.path}:${issue.line} 命中性能红线 [${issue.rule}]：${issue.detail}`, issue.path);
  }
  for (const issue of scan.docLinkIssues || []) {
    pushV("doc-broken-link", `${issue.file}:${issue.line}`, 1, 0, `${issue.file}:${issue.line} 引用了不存在的仓内路径 ${issue.target}`, issue.file);
  }
  for (const m of scan.compatSunsets || []) {
    const loc = `${m.file}:${m.line}`;
    if (m.status === "invalid") {
      pushV("compat-sunset-invalid", loc, 1, 0, `${loc} 的 compat(sunset: ${m.sunset}) 日期格式无效，请使用合法的 YYYY-MM-DD 自然日`, m.file);
    } else if (m.status === "expired") {
      pushV("compat-sunset-expired", loc, Math.abs(m.daysLeft ?? 0), 0, `${loc} 历史兼容代码已过退役日 ${m.sunset}（当前 ${m.today}，已超期 ${Math.abs(m.daysLeft ?? 0)} 天），请清理历史包袱`, m.file);
    } else if (m.status === "soon") {
      warnings.push({
        rule: "compat-sunset-soon", target: loc, actual: m.daysLeft ?? 0, limit: COMPAT_SUNSET_WARN_DAYS,
        message: `${loc} 历史兼容代码将于 ${m.sunset} 退役（剩余 ${m.daysLeft ?? 0} 天），请提前安排清理`,
      });
    }
  }

  // 7-8. Non-blocking SQLite wide-table & conserved semantic review advisory warnings
  for (const tbl of scan.storeTables || []) {
    if (tbl.cols >= WIDE_TABLE_WARN_COLS) {
      warnings.push({
        rule: "wide-table-warn", target: `${tbl.file || STORE_SCHEMA_FILE}::${tbl.table}`, actual: tbl.cols, limit: WIDE_TABLE_WARN_COLS,
        message: `SQLite 表 ${tbl.table}（${tbl.file || STORE_SCHEMA_FILE}）已达 ${tbl.cols} 列（预警阈值 ≥${WIDE_TABLE_WARN_COLS} 列，非阻塞）；请评估是否清理僵尸列、收拢低频稀疏附挂，或为独立子系统拆分小表`,
      });
    }
  }
  if (scan.semanticReviewStatus === "unavailable") {
    warnings.push({
      rule: "semantic-review-unavailable", target: "git-base", actual: 0, limit: 0,
      message: "未能执行语义审校比较（缺少可用 Git 比较基线）；请传 --base <ref> 或在完整历史仓库中执行",
    });
  }
  const semanticReviewWarn = evaluateSemanticReviewWarning(scan.semanticReviewDelta);
  if (semanticReviewWarn) warnings.push(semanticReviewWarn);

  return { passed: violations.length === 0, violations, improvements, warnings };
}

export function computeRatcheted(scan, ratchet) {
  const lim = { ...DEFAULT_LIMITS, ...(ratchet.limits || {}) };
  const nextLimits = { ...lim, maxWebCycleNodes: 0 };
  delete nextLimits.wideTableWarnCols;
  let tightened = 0;

  if (typeof lim.maxWebCycleNodes === "number" && 0 < lim.maxWebCycleNodes) tightened++;
  for (const { limitKey, sumKey, optional } of SCALAR_RATCHET_SPECS) {
    const cur = scan.summary[sumKey];
    const prev = lim[limitKey];
    if (optional && typeof prev !== "number" && !(typeof cur === "number" && (limitKey !== "maxHealthSelfLoc" || cur > 0))) continue;
    const val = cur ?? 0;
    const nextVal = typeof prev === "number" ? Math.min(prev, val) : val;
    nextLimits[limitKey] = nextVal;
    if (typeof prev === "number" && nextVal < prev) tightened++;
  }

  const tightenMap = (baseObj, lookup, graduatePred) => {
    const out = {};
    for (const [k, base] of Object.entries(baseObj || {}).sort((a, b) => a[0].localeCompare(b[0]))) {
      const cur = lookup(k);
      if (cur === null || graduatePred(cur)) { tightened++; continue; }
      const nv = Math.min(base, cur);
      if (nv < base) tightened++;
      out[k] = nv;
    }
    return out;
  };

  const next = {
    version: ratchet.version || 1,
    limits: nextLimits,
    files: tightenMap(ratchet.files, (p) => scan.bizFiles.get(p)?.loc ?? null, (v) => v <= lim.newFileMaxLoc),
    fileBytesKB: tightenMap(ratchet.fileBytesKB, (p) => (scan.bizFiles.has(p) ? fileSizeKB(scan.bizFiles.get(p).bytes) : null), (v) => v <= lim.newFileMaxKB),
    goFuncs: tightenMap(ratchet.goFuncs, (k) => scan.goFuncs.get(k)?.loc ?? null, (v) => v < lim.newFuncMaxLoc),
    webFuncs: tightenMap(ratchet.webFuncs, (k) => scan.webFuncs?.get(k)?.loc ?? null, (v) => v < lim.newFuncMaxLoc),
    webStates: tightenMap(ratchet.webStates, (p) => { const c = scan.webComponents.get(p); return c ? c.states + (c.refs || 0) : null; }, (v) => v < lim.newComponentMaxStates),
  };
  return { next, tightened };
}

export function buildHotspotReport(scan, { top = 15, dir = "" } = {}) {
  const prefix = dir ? dir.replace(/^\.\/+/, "").replace(/\/+$/, "") : "";
  const matchDir = (p) => !prefix || p === prefix || p.startsWith(prefix + "/");
  const hotspots = [];
  for (const [kind, map] of [["go-func", scan.goFuncs], ["web-func", scan.webFuncs]]) {
    for (const fn of map?.values() || []) {
      if (!matchDir(fn.path)) continue;
      hotspots.push({
        kind, location: `${fn.path}:${fn.line}-${fn.endLine}`, path: fn.path, line: fn.line, endLine: fn.endLine,
        symbol: `${fn.displayName}()`, loc: fn.loc, branches: fn.branches,
        metric: `${fn.loc} 行 · ${fn.branches} 分支`, score: fn.loc + fn.branches * 4,
      });
    }
  }
  for (const c of scan.webComponents.values()) {
    if (!matchDir(c.path)) continue;
    const refs = c.refs || 0, total = c.states + refs;
    if (total + c.effects < 12) continue;
    hotspots.push({
      kind: "web-state", location: `${c.path}:1`, path: c.path, line: 1, symbol: path.basename(c.path),
      states: c.states, refs, totalStates: total, effects: c.effects, loc: c.loc,
      metric: `${c.states} state · ${refs} ref · ${c.effects} effect (${c.loc} 行)`, score: total * 14 + c.effects * 10,
    });
  }
  hotspots.sort((a, b) => b.score - a.score);
  const filterEdges = (edges) => (edges || []).filter((e) => { const [s, d] = e.split("->"); return matchDir(s) || matchDir(d); });
  return {
    summary: scan.summary,
    filterDir: prefix || null,
    hotspots: hotspots.slice(0, top),
    monoliths: [...scan.bizFiles.values()].filter((f) => matchDir(f.path)).sort((a, b) => b.loc - a.loc).slice(0, top),
    pkgHubs: scan.pkgHubs.filter((h) => matchDir(h.pkg)).slice(0, Math.min(top, 10)),
    webPkgHubs: (scan.webPkgHubs || []).filter((h) => matchDir(h.pkg)).slice(0, Math.min(top, 10)),
    netCouplingEdges: filterEdges(scan.netCouplingEdges),
    longestChain: scan.longestChain || [],
    webNetCouplingEdges: filterEdges(scan.webNetCouplingEdges),
    webCycles: scan.webCycles || [],
    webMutualPairs: scan.webMutualPairs || [],
    duplicates: scan.dupTracker ? scan.dupTracker.getTopPairs({ top: Math.min(top, 15), filterFn: matchDir }) : [],
  };
}

const displaySummary = (s) => ({ ...s, agentsKB: s.agentsKB.toFixed(1), bootKB: s.bootKB.toFixed(1) });

function formatGithubSummary(scan, result, ratchet) {
  const s = displaySummary(scan.summary), lim = ratchet.limits || DEFAULT_LIMITS;
  const lines = [
    "## Anti-Rot & AI Complexity Gate", "",
    `- Gate status: **${result.passed ? "PASS" : "FAIL"}**`,
    `- System complexity: \`${s.complexity.toFixed(3)}x\` (surface \`${s.surface ?? 0}\` [routes \`${s.routes ?? 0}\` + tables \`${s.sqliteTables ?? 0}\`], branches \`${s.branches ?? 0}\` [Go \`${s.goBranches ?? 0}\` + Web \`${s.webBranches ?? 0}\`], dep edges \`${s.depEdges ?? 0}\` [Go \`${s.goDepEdges ?? 0}\` + Web \`${s.webDepEdges ?? 0}\`], weighted file \`${s.wFileLoc} LOC\`, ≥${LONG_FUNC_MIN_LOC}-line funcs \`${s.longFuncs}\` [Go \`${s.goLongFuncs ?? 0}\` + Web \`${s.webLongFuncs ?? 0}\`], Go net coupling \`${s.couplingEdges}/${lim.maxCouplingEdges}\` [total \`${s.totalCouplingEdges}\`, depth \`${s.maxChainDepth}/${lim.maxChainDepth ?? s.maxChainDepth}\`], Web net coupling \`${s.webCouplingEdges ?? 0}/${lim.maxWebCouplingEdges ?? s.webCouplingEdges ?? 0}\` [total \`${s.webTotalCouplingEdges ?? 0}\`, cycle modules \`${s.webCycleNodes ?? 0}/0\`, foundation reverse \`${s.webFoundationViolations ?? 0}/0\`], \`AGENTS.md\` \`${s.agentsKB}/${lim.agentsMdMaxKB} KB\`, boot docs \`${s.bootKB}/${lim.bootDocsMaxKB ?? DEFAULT_LIMITS.bootDocsMaxKB} KB\`)`,
    `- Monolith files (≥1,000 LOC): \`${s.bigFiles}\` · Cross-file duplication: \`${(s.dupRate ?? 0).toFixed(1)}%\` (\`${s.dupLines ?? 0}/${lim.maxDupLines ?? "-"}\` norm lines) · Debt markers: \`${s.debtMarkers}/${lim.maxDebtMarkers}\` · Go perf: hard \`${s.goHardPerfIssues ?? 0}/0\`, loop-concat \`${s.goLoopStringConcat ?? 0}/${lim.maxGoLoopStringConcat ?? s.goLoopStringConcat ?? 0}\` · Go serial tests: \`${s.goSerialTests ?? 0}/${lim.maxGoSerialTests ?? s.goSerialTests ?? 0}\``,
  ];
  const pushSec = (title, items, fmt) => { if (items?.length) lines.push("", `### ${title}`, "", ...items.map(fmt)); };
  pushSec("Violations", result.violations, (v) => `- [${v.rule}] ${v.message}`);
  pushSec("Warnings (non-blocking)", result.warnings, (w) => `- [${w.rule}] ${w.message}`);
  pushSec("Improvements (run `make health-ratchet` to lock lower baseline)", result.improvements.slice(0, 10), (i) => `- ${i}`);
  return lines.join("\n") + "\n";
}

function parseCliArgs(argv) {
  const opts = { mode: "check", top: 15, dir: "", base: "", json: false, githubSummary: false, ratchetPath: DEFAULT_RATCHET_PATH };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i], next = argv[i + 1];
    if (a === "--hotspots") { opts.mode = "hotspots"; if (next && /^\d+$/.test(next)) opts.top = parseInt(argv[++i], 10); }
    else if (a === "--ratchet" || a === "--init-ratchet") opts.mode = a.slice(2);
    else if (a === "--dir" && next) opts.dir = argv[++i];
    else if (a === "--base" && next) opts.base = argv[++i];
    else if (a === "--top" && next) opts.top = parseInt(argv[++i], 10) || 15;
    else if (a === "--json") opts.json = true;
    else if (a === "--github-summary") opts.githubSummary = true;
    else if (a === "--ratchet-file" && next) opts.ratchetPath = path.resolve(argv[++i]);
  }
  return opts;
}

async function runCli() {
  if (process.argv.slice(2).includes("--rsi-probe")) {
    try {
      const { runProbe } = await import("./rsi_probe.mjs");
      process.exitCode = runProbe(DEFAULT_ROOT, DEFAULT_RATCHET_PATH, process.argv.slice(2));
    } catch (err) {
      console.error("[rsi-probe]", err.message.split("\n")[0]);
      process.exitCode = 2;
    }
    return;
  }
  const t0 = Date.now(), opts = parseCliArgs(process.argv);
  const scan = scanWorkspace(DEFAULT_ROOT, opts.base ? { reviewBase: opts.base } : {});

  if (opts.mode === "init-ratchet") {
    const b = buildInitialRatchet(scan, DEFAULT_LIMITS);
    fs.writeFileSync(opts.ratchetPath, JSON.stringify(b, null, 2) + "\n", "utf8");
    console.log(`[health-guard] Initialized ${path.relative(DEFAULT_ROOT, opts.ratchetPath)} (files=${Object.keys(b.files).length}, goFuncs=${Object.keys(b.goFuncs).length}, webFuncs=${Object.keys(b.webFuncs).length}, webStates=${Object.keys(b.webStates).length}, goEdges=${b.limits.maxCouplingEdges}, webEdges=${b.limits.maxWebCouplingEdges}, webCycles=${b.limits.maxWebCycleNodes}, debt=${b.limits.maxDebtMarkers})`);
    return;
  }

  if (opts.mode === "hotspots") {
    const r = buildHotspotReport(scan, { top: opts.top, dir: opts.dir });
    if (opts.json) { console.log(JSON.stringify(r, null, 2)); return; }
    const s = displaySummary(r.summary);
    const printSec = (title, items, fmt) => {
      if (!items?.length) return;
      console.log(`\n${title}:`);
      items.forEach((x, idx) => console.log(`  ${String(idx + 1).padStart(2, " ")}. ${fmt(x)}`));
    };
    console.log(
      `Clowder-L Complexity Radar${r.filterDir ? ` [${r.filterDir}]` : ""} (${Date.now() - t0}ms)\n` +
      `  系统复杂度 ${s.complexity.toFixed(3)}x (表面积 ${s.surface ?? 0} · 分支 ${s.branches ?? 0} · 细依赖 ${s.depEdges ?? 0}) | 加权文件长 ${s.wFileLoc} 行 | 长函数 ${s.longFuncs} (Go ${s.goLongFuncs ?? 0} + Web ${s.webLongFuncs ?? 0}) | Go净耦合 ${s.couplingEdges} 边 (总${s.totalCouplingEdges}·深${s.maxChainDepth}层) | Web净耦合 ${s.webCouplingEdges ?? 0} 边 (总${s.webTotalCouplingEdges ?? 0}·环${s.webCycleNodes ?? 0}模块) | 相似重复 ${(s.dupRate ?? 0).toFixed(1)}% (${s.dupLines ?? 0}行) | AGENTS.md ${s.agentsKB} KB / 开机文档 ${s.bootKB} KB | 放水标记 ${s.debtMarkers}`
    );
    printSec(`Top ${r.hotspots.length} 复杂度病灶（推荐优先拆分）`, r.hotspots, (h) => `[${h.kind.padEnd(9)}] ${h.location}  ${h.symbol}  ->  ${h.metric}`);
    printSec(`Top ${Math.min(10, r.monoliths.length)} 巨石文件`, r.monoliths.slice(0, 10), (f) => `[${f.kind.padEnd(3)}] ${f.path}  (${f.loc} 行)`);
    printSec(`净跨包耦合边（排除 server 总装与共享底座，共 ${r.netCouplingEdges.length} 条；最长链 ${r.longestChain.length} 层）`, r.netCouplingEdges, (e) => e);
    printSec(`Top ${r.pkgHubs.length} 跨包耦合枢纽（internal/*）`, r.pkgHubs, (h) => `${h.pkg.padEnd(24)} 被依赖(fan-in)=${String(h.fanIn).padStart(2)}  依赖外部(fan-out)=${String(h.fanOut).padStart(2)}`);
    printSec(`前端净跨模块耦合边（排除入口总装与共享底座，共 ${r.webNetCouplingEdges.length} 条；循环依赖涉及 ${r.summary.webCycleNodes ?? 0} 个模块）`, r.webNetCouplingEdges.slice(0, 20), (e) => e);
    if (r.webNetCouplingEdges.length > 20) console.log(`  ... 其余 ${r.webNetCouplingEdges.length - 20} 条（使用 --json 查看全部）`);
    printSec(`Top ${r.webPkgHubs.length} 前端模块耦合枢纽（web/src/*）`, r.webPkgHubs, (h) => `${h.pkg.padEnd(32)} 被依赖(fan-in)=${String(h.fanIn).padStart(2)}  依赖外部(fan-out)=${String(h.fanOut).padStart(2)}`);
    printSec(`Top ${r.duplicates.length} 相似结构文件对（归一化 12 行滑窗）`, r.duplicates, (d) => `[${d.kind.padEnd(3)}] ${d.dupLines} 行 (${d.similarity}% · ${d.blocks} 块)  ${d.fileA}:${d.sampleLineA}-${d.sampleEndA}  <->  ${d.fileB}:${d.sampleLineB}-${d.sampleEndB}`);
    return;
  }

  if (!fs.existsSync(opts.ratchetPath)) { console.error(`[health-guard] Missing ratchet file: ${opts.ratchetPath}`); process.exit(1); }
  const ratchet = JSON.parse(fs.readFileSync(opts.ratchetPath, "utf8"));

  if (opts.mode === "ratchet") {
    const evalRes = evaluateRatchet(scan, ratchet);
    const { next, tightened } = computeRatcheted(scan, ratchet);
    if (tightened === 0) console.log(`[health-guard] 水位已是最新，无需收紧 (${Date.now() - t0}ms).`);
    else {
      fs.writeFileSync(opts.ratchetPath, JSON.stringify(next, null, 2) + "\n", "utf8");
      console.log(`[health-guard] 已单向收紧 ${tightened} 项水位并写入 ${path.relative(DEFAULT_ROOT, opts.ratchetPath)} (${Date.now() - t0}ms).`);
    }
    if (!evalRes.passed) {
      console.error(`[health-guard] 注意：当前仍有 ${evalRes.violations.length} 项超标（棘轮绝不自动抬高水位）：`);
      for (const v of evalRes.violations) console.error(`  ✗ ${v.message}`);
      process.exit(1);
    }
    return;
  }

  const result = evaluateRatchet(scan, ratchet), s = displaySummary(scan.summary), lim = ratchet.limits || DEFAULT_LIMITS;
  if (opts.githubSummary && process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatGithubSummary(scan, result, ratchet), "utf8");
  }
  if (opts.json) {
    console.log(JSON.stringify({ summary: scan.summary, ...result }, null, 2));
    if (!result.passed) process.exit(1);
    return;
  }

  const ms = Date.now() - t0;
  if (result.passed) {
    const selfPart = typeof lim.maxHealthSelfLoc === "number" ? ` | 自检 ${s.healthSelfLoc}/${lim.maxHealthSelfLoc}行` : "";
    console.log(
      `[health-guard] PASS (${ms}ms) · 复杂度 ${s.complexity.toFixed(3)}x (表面积 ${s.surface ?? 0}·分支 ${s.branches ?? 0}·细依赖 ${s.depEdges ?? 0}) | 加权文件 ${s.wFileLoc} 行 | 长函数 ${s.longFuncs}(Go ${s.goLongFuncs ?? 0}+Web ${s.webLongFuncs ?? 0}) | 巨石 ${s.bigFiles} | Go耦合 ${s.couplingEdges}/${lim.maxCouplingEdges}(深${s.maxChainDepth}/${lim.maxChainDepth ?? s.maxChainDepth}) | Web耦合 ${s.webCouplingEdges ?? 0}/${lim.maxWebCouplingEdges ?? s.webCouplingEdges ?? 0}(环${s.webCycleNodes ?? 0}/0·底座反引${s.webFoundationViolations ?? 0}/0) | 重复 ${(s.dupRate ?? 0).toFixed(1)}%(${s.dupLines ?? 0}/${lim.maxDupLines ?? "-"}行) | AGENTS.md ${s.agentsKB}/${lim.agentsMdMaxKB}KB | 开机文档 ${s.bootKB}/${lim.bootDocsMaxKB ?? DEFAULT_LIMITS.bootDocsMaxKB}KB | 债务标记 ${s.debtMarkers}/${lim.maxDebtMarkers} | Go性能红线 ${s.goHardPerfIssues ?? 0}/0(循环拼接 ${s.goLoopStringConcat ?? 0}/${lim.maxGoLoopStringConcat ?? s.goLoopStringConcat ?? 0}) | 串行测试 ${s.goSerialTests ?? 0}/${lim.maxGoSerialTests ?? s.goSerialTests ?? 0}${selfPart}`
    );
    if (result.improvements.length > 0) {
      console.log(`[health-guard] 检测到 ${result.improvements.length} 项瘦身进展，可运行 \`make health-ratchet\` 单向锁死新水位：`);
      for (const imp of result.improvements.slice(0, 5)) console.log(`  ↓ ${imp}`);
    }
    if (result.warnings.length > 0) {
      console.log(`[health-guard] 检测到 ${result.warnings.length} 项非阻塞结构预警：`);
      for (const w of result.warnings) console.log(`  ⚠ [${w.rule}] ${w.message}`);
    }
    return;
  }

  console.error(`[health-guard] FAIL (${ms}ms) · 发现 ${result.violations.length} 项防腐化门禁违例：`);
  for (const v of result.violations) console.error(`  ✗ [${v.rule}] ${v.message}`);
  for (const w of result.warnings) console.error(`  ⚠ [${w.rule}] ${w.message}`);
  console.error("提示：运行 `make health-hotspots` 或 `node scripts/health/check.mjs --hotspots --dir <模块>` 定位具体拆分点。");
  process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
