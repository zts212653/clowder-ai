import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeTsSource } from "./ts_scan.mjs";

/**
 * Shared static anti-rot & AI system-complexity analyzer (single source of truth).
 * Used by `collect.mjs`, `check.mjs`, `review_warn.mjs`, and `rsi_probe.mjs`.
 */

export const BOOT_DOCS = new Set(["AGENTS.md", "DESIGN.md", "CONTRIBUTING.md"]);
export const ADR_RULE_DOCS = new Set(["AGENTS.md", "docs/ADR.md"]);

const NON_SOURCE_EXT_RE = /\.(?:md|mdx|txt|json|jsonc|jsonl|lock|yaml|yml|toml|ini|cfg|env|svg|png|jpe?g|gif|webp|ico|icns|bmp|woff2?|ttf|eot|otf|wasm|map|pdf|zip|tar|gz|tgz|dmg|exe|bin|db|sqlite|sqlite3|patch|diff)$/i;
const TEST_PATH_RE = /(?:_test\.go$|(?:^|\/)(?:tests?|__tests__|testdata|fixtures)\/|\.(?:test|spec)\.[^/]+$)/i;
const GENERATED_PATH_RE = /(?:^|\/)(?:dist|webdist|node_modules|vendor|build|out|\.git)\//;
const HTTP_ROUTE_RE = /"(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/[^"\r\n]*)"/g;
const INNER_FIX_LINE_RE = /^\s*\*\s*(?:fix|hotfix|bugfix)(?:\(|:|\s)/i;
const SQL_CONSTRAINT_PREFIX_RE = /^(?:PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK|CONSTRAINT)\b/i;

export const isInternalBizGo = (p) => p.startsWith("internal/") && p.endsWith(".go") && !p.endsWith("_test.go");
export const isServerBizGo = (p) => p.startsWith("internal/server/") && p.endsWith(".go") && !p.endsWith("_test.go");

export function execGit(cwd, args, opts = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "encoding" in opts ? opts.encoding : "utf8",
    input: opts.input,
    windowsHide: true,
    maxBuffer: opts.maxBuffer ?? 128 * 1024 * 1024,
    stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
  });
}

export function tryExecGit(cwd, args, opts = {}) {
  try { return execGit(cwd, args, opts); } catch { return null; }
}

/**
 * Batch-read git blobs via a single `git cat-file --batch -Z` invocation.
 * Returns Map<spec, Buffer | null> where spec is `<commit>:<path>` or `<blobSha>`.
 */
export function batchReadGitBlobs(cwd, specs, { strict = true } = {}) {
  const result = new Map();
  if (!specs || specs.length === 0) return result;
  const unique = [...new Set(specs)];
  const proc = spawnSync("git", ["cat-file", "--batch", "-Z"], {
    cwd,
    input: unique.join("\0") + "\0",
    windowsHide: true,
    maxBuffer: 512 * 1024 * 1024,
  });
  if (proc.error || proc.status !== 0) {
    if (strict) throw proc.error || new Error(proc.stderr?.toString() || "git cat-file failed");
    return result;
  }
  const buf = proc.stdout;
  let offset = 0, idx = 0;
  while (offset < buf.length && idx < unique.length) {
    const nl = buf.indexOf(0, offset);
    if (nl === -1) break;
    const header = buf.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    const spec = unique[idx++];
    if (header.endsWith(" missing")) { result.set(spec, null); continue; }
    const size = parseInt(header.split(" ")[2], 10);
    if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) {
      result.set(spec, null);
      continue;
    }
    result.set(spec, buf.subarray(offset, offset + size));
    offset += size + 1;
  }
  if (strict && result.size !== unique.length) throw new Error("Incomplete git cat-file batch");
  return result;
}

export function readFileIfFile(abs, encoding = "utf8") {
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile()) return null;
    return encoding === null ? { stat, content: fs.readFileSync(abs) } : fs.readFileSync(abs, encoding);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

export function readJsonFile(filePath, fallback = null) {
  if (!filePath || !fs.existsSync(filePath)) return fallback;
  try { return JSON.parse(fs.readFileSync(filePath, "utf8")); } catch { return fallback; }
}

export function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function computeHubs(edgeSet) {
  const fanIn = new Map(), fanOut = new Map();
  for (const edge of edgeSet) {
    const [src, dst] = edge.split("->");
    fanOut.set(src, (fanOut.get(src) || 0) + 1);
    fanIn.set(dst, (fanIn.get(dst) || 0) + 1);
  }
  return [...new Set([...fanIn.keys(), ...fanOut.keys()])]
    .map((pkg) => {
      const fi = fanIn.get(pkg) || 0, fo = fanOut.get(pkg) || 0;
      return { pkg, fanIn: fi, fanOut: fo, total: fi + fo };
    })
    .sort((a, b) => b.fanIn - a.fanIn || b.total - a.total);
}

export function extractGoStringLiterals(src) {
  const literals = [];
  for (let i = 0, n = src.length; i < n;) {
    const ch = src[i], next = src[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
    } else if (ch === "`") {
      const start = ++i;
      while (i < n && src[i] !== "`") i++;
      literals.push(src.slice(start, i++));
    } else if (ch === '"') {
      let out = "";
      i++;
      while (i < n && src[i] !== '"') {
        if (src[i] === "\\" && i + 1 < n) { out += src[i + 1]; i += 2; }
        else out += src[i++];
      }
      literals.push(out);
      i++;
    } else {
      i++;
    }
  }
  return literals;
}

export function stripSqlComments(sql) {
  let out = "";
  for (let i = 0, n = sql.length; i < n;) {
    const ch = sql[i], next = sql[i + 1];
    if (ch === "'") {
      out += sql[i++];
      while (i < n) {
        out += sql[i];
        if (sql[i++] === "'") {
          if (sql[i] === "'") { out += sql[i++]; continue; }
          break;
        }
      }
    } else if (ch === "-" && next === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i++;
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      out += " ";
    } else {
      out += sql[i++];
    }
  }
  return out;
}

function unquoteSqlIdent(raw) {
  const s = raw.trim();
  const wrapped = (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("`") && s.endsWith("`")) || (s.startsWith("[") && s.endsWith("]"));
  return (wrapped ? s.slice(1, -1) : s).toLowerCase();
}

function splitTopLevelSqlItems(body) {
  const items = [];
  let cur = "", depth = 0, inQ = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (inQ) {
      cur += ch;
      if (ch === "'") {
        if (body[i + 1] === "'") cur += body[++i];
        else inQ = false;
      }
    } else if (ch === "'") { inQ = true; cur += ch; }
    else if (ch === "(") { depth++; cur += ch; }
    else if (ch === ")") { depth = Math.max(0, depth - 1); cur += ch; }
    else if (ch === "," && depth === 0) { items.push(cur); cur = ""; }
    else cur += ch;
  }
  if (cur.trim()) items.push(cur);
  return items;
}

/**
 * Parse SQLite CREATE [TEMP|TEMPORARY] TABLE and (optionally) CREATE VIRTUAL TABLE statements.
 * Anchored at statement boundaries so inline prose mentions are ignored without path hardcoding.
 */
export function parseCreateTableStatements(sql, tables, { includeVirtual = false } = {}) {
  const clean = stripSqlComments(sql);
  const re = /(?:^|[\n;])[ \t]*CREATE\s+(?:(TEMP|TEMPORARY|VIRTUAL)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"\[]?[A-Za-z_][A-Za-z0-9_]*[`"\]]?)\s*(?:(USING\s+[A-Za-z_][A-Za-z0-9_]*)\s*)?(\(|;|$)/gi;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const isVirtual = (m[1] || "").toUpperCase() === "VIRTUAL";
    if (isVirtual && !includeVirtual) continue;
    const tableName = unquoteSqlIdent(m[2]);
    const cols = tables.get(tableName) || new Set();
    if (m[4] === "(") {
      let idx = re.lastIndex, depth = 1, inQ = false;
      while (idx < clean.length && depth > 0) {
        const ch = clean[idx++];
        if (inQ) {
          if (ch === "'") {
            if (clean[idx] === "'") idx++;
            else inQ = false;
          }
        } else if (ch === "'") inQ = true;
        else if (ch === "(") depth++;
        else if (ch === ")") depth--;
      }
      if (!isVirtual) {
        for (const rawItem of splitTopLevelSqlItems(clean.slice(re.lastIndex, idx - 1))) {
          const item = rawItem.trim();
          if (!item || SQL_CONSTRAINT_PREFIX_RE.test(item)) continue;
          const colMatch = item.match(/^([`"\[]?[A-Za-z_][A-Za-z0-9_]*[`"\]]?)/);
          if (colMatch) cols.add(unquoteSqlIdent(colMatch[1]));
        }
      }
      tables.set(tableName, cols);
      re.lastIndex = idx;
    } else if (isVirtual) {
      tables.set(tableName, cols);
    }
  }
}

export function applyAlterTableStatements(sql, tables) {
  const clean = stripSqlComments(sql);
  const stmtRe = /\bALTER\s+TABLE\s+([`"\[]?[A-Za-z_][A-Za-z0-9_]*[`"\]]?)\s+(ADD|DROP|RENAME)\s+(?:COLUMN\s+)?([`"\[]?[A-Za-z_][A-Za-z0-9_]*[`"\]]?)(?:\s+TO\s+([`"\[]?[A-Za-z_][A-Za-z0-9_]*[`"\]]?))?/gi;
  let m;
  while ((m = stmtRe.exec(clean)) !== null) {
    const tableName = unquoteSqlIdent(m[1]);
    const op = m[2].toUpperCase();
    const colA = unquoteSqlIdent(m[3]);
    const colB = m[4] ? unquoteSqlIdent(m[4]) : "";
    let cols = tables.get(tableName);
    if (!cols) { cols = new Set(); tables.set(tableName, cols); }
    if (op === "ADD") cols.add(colA);
    else if (op === "DROP") cols.delete(colA);
    else if (op === "RENAME" && colB) { cols.delete(colA); cols.add(colB); }
  }
}

export function extractSqliteTableNames(goSrc, { includeVirtual = true } = {}) {
  const tables = new Map();
  if (goSrc) {
    for (const lit of extractGoStringLiterals(goSrc)) {
      parseCreateTableStatements(lit, tables, { includeVirtual });
    }
  }
  return [...tables.keys()].sort();
}

export const isAdrOrRulesDoc = (filePath) => ADR_RULE_DOCS.has(filePath);

export function isNonTestSource(filePath) {
  if (!filePath || GENERATED_PATH_RE.test(filePath) || TEST_PATH_RE.test(filePath) || NON_SOURCE_EXT_RE.test(filePath)) return false;
  return /^(?:internal|cmd|web\/src|scripts)\//.test(filePath) || (!filePath.includes("/") && filePath.endsWith(".go"));
}

export const isTestSource = (p) => !!p && !GENERATED_PATH_RE.test(p) && !NON_SOURCE_EXT_RE.test(p) && TEST_PATH_RE.test(p);

export function subsystemOf(filePath) {
  const parts = filePath.split("/");
  if (parts[0] === "web" && parts[1] === "src") {
    if (parts[2] === "components" && parts.length > 4) return `web/src/components/${parts[3]}`;
    return parts.length > 3 ? `web/src/${parts[2]}` : "web/src";
  }
  if ((parts[0] === "internal" || parts[0] === "cmd" || parts[0] === "scripts") && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0] || "root";
}

export function extractHttpRoutes(text) {
  if (!text) return [];
  const routes = new Set();
  for (const rawLine of text.split("\n")) {
    const trimmed = rawLine.trimStart();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) continue;
    const code = rawLine.replace(/\/\/.*$/, "");
    HTTP_ROUTE_RE.lastIndex = 0;
    let m;
    while ((m = HTTP_ROUTE_RE.exec(code)) !== null) routes.add(`${m[1]} ${m[2]}`);
  }
  return [...routes].sort();
}

export function countInnerFixCommits(body) {
  if (!body) return 0;
  let n = 0;
  for (const line of String(body).split("\n")) if (INNER_FIX_LINE_RE.test(line)) n++;
  return n;
}

export const LONG_FUNC_MIN_LOC = 200;
export const COMPLEXITY_BASE = { wFileLoc: 600, longFuncs: 80, coupling: 16, bootKB: 24 };
export const ASSEMBLY_PKGS = new Set(["internal/server"]);
export const LEAF_INFRA_PKGS = new Set([
  "internal/procutil", "internal/applog", "internal/netproxy", "internal/i18n", "internal/opener",
]);
export const FOUNDATION_PKGS = new Set([
  ...LEAF_INFRA_PKGS, "internal/mcpstdio", "internal/handoff", "internal/runtime", "internal/store",
]);

function buildAdj(allEdges) {
  const adj = new Map(), nodes = new Set();
  for (const e of allEdges) {
    const [src, dst] = e.split("->");
    if (!src || !dst) continue;
    nodes.add(src);
    nodes.add(dst);
    if (!adj.has(src)) adj.set(src, []);
    adj.get(src).push(dst);
  }
  return { adj, nodes };
}

export function isHealthyStructuralEdge(edge) {
  const [src, dst] = String(edge).split("->");
  if (!src || !dst) return false;
  if (ASSEMBLY_PKGS.has(src)) return true;
  if (src === "internal/localserver" && dst === "internal/server") return true;
  if (!FOUNDATION_PKGS.has(src) && FOUNDATION_PKGS.has(dst)) return true;
  return FOUNDATION_PKGS.has(src) && LEAF_INFRA_PKGS.has(dst);
}

export function analyzeCouplingGraph(edgeSet) {
  const allEdges = [...edgeSet].sort();
  const netEdges = allEdges.filter((e) => !isHealthyStructuralEdge(e));
  const { adj, nodes } = buildAdj(allEdges);
  const memo = new Map(), visiting = new Set();
  function dfs(u) {
    if (memo.has(u)) return memo.get(u);
    if (visiting.has(u)) return [u];
    visiting.add(u);
    let best = [u];
    for (const v of adj.get(u) || []) {
      const cand = [u, ...dfs(v)];
      if (cand.length > best.length) best = cand;
    }
    visiting.delete(u);
    memo.set(u, best);
    return best;
  }
  let longestChain = [];
  for (const n of [...nodes].sort()) {
    const chain = dfs(n);
    if (chain.length > longestChain.length) longestChain = chain;
  }
  return { totalEdges: allEdges.length, netEdges, coupling: netEdges.length, maxDepth: longestChain.length, longestChain };
}

export const WEB_ASSEMBLY_PKGS = new Set(["web/src", "web/src/components/app"]);
export const WEB_FOUNDATION_PKGS = new Set(["web/src/lib", "web/src/ui", "web/src/components/ui"]);
const NON_CODE_ASSET_RE = /\.(css|scss|less|svg|png|jpg|jpeg|gif|webp|ico|json|woff2?|ttf|eot|wasm|md|txt)$/i;
const JS_TO_TS_EXTS = {
  ".js": [".ts", ".tsx", ".js", ".jsx"],
  ".jsx": [".tsx", ".jsx", ".ts"],
  ".mjs": [".mts", ".mjs", ".ts"],
  ".cjs": [".cts", ".cjs", ".ts"],
};

export function webModule(filePath) {
  const parts = filePath.split("/");
  if (parts[0] !== "web" || parts[1] !== "src") return topModule(filePath);
  if (parts.length <= 3) return "web/src";
  if (parts[2] === "components") return parts.length > 4 ? `web/src/components/${parts[3]}` : "web/src/components";
  return `web/src/${parts[2]}`;
}

export function resolveWebImport(fromFile, spec, knownFiles = null) {
  if (!spec || (!spec.startsWith(".") && !spec.startsWith("@/")) || NON_CODE_ASSET_RE.test(spec)) return null;
  const base = spec.startsWith("@/")
    ? path.posix.normalize("web/src/" + spec.slice(2))
    : path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  if (!base.startsWith("web/src")) return null;
  const extMatch = /\.(m?js|cjs|jsx)$/i.exec(base);
  if (knownFiles) {
    const candidates = [base];
    if (extMatch) {
      const stem = base.slice(0, -extMatch[0].length);
      for (const ext of JS_TO_TS_EXTS[extMatch[0].toLowerCase()] || []) candidates.push(`${stem}${ext}`);
    } else {
      for (const suf of [".ts", ".tsx", ".mts", ".cts", "/index.ts", "/index.tsx"]) candidates.push(`${base}${suf}`);
    }
    return candidates.find((c) => knownFiles.has(c)) || null;
  }
  if (extMatch) {
    return `${base.slice(0, -extMatch[0].length)}${JS_TO_TS_EXTS[extMatch[0].toLowerCase()]?.[0] || ".ts"}`;
  }
  return /\.(ts|tsx|mts|cts)$/.test(base) ? base : `${base}.ts`;
}

export function isHealthyWebStructuralEdge(edge) {
  const [src, dst] = String(edge).split("->");
  if (!src || !dst) return false;
  if (WEB_ASSEMBLY_PKGS.has(src)) return true;
  if (!WEB_FOUNDATION_PKGS.has(src) && WEB_FOUNDATION_PKGS.has(dst)) return true;
  return (src === "web/src/ui" || src === "web/src/components/ui") && dst === "web/src/lib";
}

export function findWebFoundationViolations(webImportsByFile, knownWebFiles) {
  const violations = [], seen = new Set();
  for (const [filePath, specs] of webImportsByFile.entries()) {
    if (!specs?.length) continue;
    const srcMod = webModule(filePath);
    if (!WEB_FOUNDATION_PKGS.has(srcMod)) continue;
    for (const spec of specs) {
      const resolved = resolveWebImport(filePath, spec, knownWebFiles);
      if (!resolved) continue;
      const dstMod = webModule(resolved);
      if (dstMod === srcMod || ((srcMod === "web/src/ui" || srcMod === "web/src/components/ui") && dstMod === "web/src/lib")) continue;
      const key = `${filePath}->${resolved}`;
      if (seen.has(key)) continue;
      seen.add(key);
      violations.push({ srcMod, dstMod, fromFile: filePath, toFile: resolved, spec });
    }
  }
  return violations.sort((a, b) => a.fromFile.localeCompare(b.fromFile) || a.toFile.localeCompare(b.toFile));
}

export function analyzeWebCouplingGraph(edgeSet) {
  const allEdges = [...edgeSet].sort();
  const netEdges = allEdges.filter((e) => !isHealthyWebStructuralEdge(e));
  const { adj, nodes } = buildAdj(allEdges);

  let nextIdx = 0;
  const stack = [], onStack = new Set(), indices = new Map(), lowlink = new Map(), sccs = [], nodeToScc = new Map();
  function strongconnect(v) {
    indices.set(v, nextIdx);
    lowlink.set(v, nextIdx++);
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) || []) {
      if (!indices.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const comp = [], sccId = sccs.length;
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        nodeToScc.set(w, sccId);
        comp.push(w);
        if (w === v) break;
      }
      sccs.push(comp.sort());
    }
  }
  for (const n of [...nodes].sort()) if (!indices.has(n)) strongconnect(n);

  const cycles = sccs.filter((c) => c.length > 1);
  const cycleNodes = cycles.reduce((sum, c) => sum + c.length, 0);
  const mutualPairs = [];
  for (const e of allEdges) {
    const [a, b] = e.split("->");
    if (a < b && edgeSet.has(`${b}->${a}`)) mutualPairs.push(`${a} <-> ${b}`);
  }

  const dagAdj = Array.from({ length: sccs.length }, () => new Set());
  for (const e of allEdges) {
    const [src, dst] = e.split("->");
    const u = nodeToScc.get(src), v = nodeToScc.get(dst);
    if (u !== undefined && v !== undefined && u !== v) dagAdj[u].add(v);
  }
  const depthMemo = new Int32Array(sccs.length);
  function dagDepth(u) {
    if (depthMemo[u]) return depthMemo[u];
    let best = 1;
    for (const v of dagAdj[u]) best = Math.max(best, 1 + dagDepth(v));
    return (depthMemo[u] = best);
  }
  let maxDepth = 0;
  for (let u = 0; u < sccs.length; u++) maxDepth = Math.max(maxDepth, dagDepth(u));
  return { totalEdges: allEdges.length, netEdges, coupling: netEdges.length, cycles, cycleNodes, mutualPairs, maxDepth };
}

export function buildWebModuleEdgeSet(webImportsByFile, knownWebFiles) {
  const edgeSet = new Set();
  for (const [filePath, specs] of webImportsByFile.entries()) {
    if (!specs?.length) continue;
    const srcMod = webModule(filePath);
    for (const spec of specs) {
      const resolved = resolveWebImport(filePath, spec, knownWebFiles);
      if (!resolved) continue;
      const dstMod = webModule(resolved);
      if (dstMod !== srcMod) edgeSet.add(`${srcMod}->${dstMod}`);
    }
  }
  return edgeSet;
}

export function analyzeGoSources(buffers, { historical = false } = {}) {
  const keys = [...buffers.keys()].filter((k) => k.endsWith(".go") && buffers.get(k));
  if (!keys.length) return new Map();
  const script = fileURLToPath(new URL("./scan.go", import.meta.url));
  const output = execFileSync("go", ["run", script], {
    input: keys.map((k) => JSON.stringify(buffers.get(k).toString("utf8"))).join("\n"),
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
  }).trimEnd().split("\n");
  if (output.length !== keys.length) throw new Error("Incomplete Go analysis");
  return new Map(keys.map((key, i) => {
    const result = JSON.parse(output[i]);
    if (result.ParseError && !historical) throw new Error(`${key}: ${result.ParseError}`);
    return [key, result];
  }));
}

export const CODE_DEBT_RE = /\b(?:TODO|FIXME|HACK)\b|@ts-ignore|@ts-expect-error|eslint-disable|oxlint-disable/g;
export const TEST_SKIP_RE = /\bt\.Skip(?:f|Now)?\s*\(/g;
export const DEBT_MARKER_RE = /\b(?:TODO|FIXME|HACK)\b|@ts-ignore|@ts-expect-error|eslint-disable|oxlint-disable|\bt\.Skip(?:f|Now)?\s*\(/g;
export const DUP_WINDOW = 12;
export const DUP_MIN_WINDOW_CHARS = 220;
export const DUP_MAX_IDIOM_FILES = 8;

const TRIVIAL_NORM_LINE_RE = /^(?:[{}\[\](),;:]+|(?:package|import)\b.*|\}\s*else\s*\{|if\s+err\s*!=\s*nil\s*\{|return(?:\s+(?:nil|err|null|false|true))?;?)$/;

export function normalizeCodeLine(line) {
  const trimmed = line.trim();
  if (!trimmed || /^(?:\/\/|\/\*|\*)/.test(trimmed)) return "";
  const s = trimmed
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, "STR")
    .replace(/\/\/.*$/, "")
    .replace(/\b\d+(?:\.\d+)?\b/g, "NUM")
    .replace(/\s+/g, " ")
    .trim();
  return !s || TRIVIAL_NORM_LINE_RE.test(s) ? "" : s;
}

function hashWindow64(text) {
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ ((c + i) & 0xffff), 0x85ebca6b);
  }
  return `${((h1 ^ (h1 >>> 16)) >>> 0).toString(36)}_${((h2 ^ (h2 >>> 13)) >>> 0).toString(36)}`;
}

export function extractDupShingles(lines) {
  const norm = [];
  for (let i = 0; i < lines.length; i++) {
    const n = normalizeCodeLine(lines[i]);
    if (n) norm.push({ n, ln: i + 1 });
  }
  const normCount = norm.length;
  const winCount = Math.max(0, normCount - DUP_WINDOW + 1);
  const hashes = new Array(winCount);
  const starts = new Int32Array(winCount);
  const ends = new Int32Array(winCount);
  for (let i = 0; i < winCount; i++) {
    let joined = norm[i].n;
    for (let j = 1; j < DUP_WINDOW; j++) joined += "\n" + norm[i + j].n;
    starts[i] = norm[i].ln;
    ends[i] = norm[i + DUP_WINDOW - 1].ln;
    hashes[i] = joined.length >= DUP_MIN_WINDOW_CHARS ? hashWindow64(joined) : null;
  }
  return { normCount, hashes, starts, ends };
}

function mergeLineIntervals(intervals) {
  if (!intervals.length) return [];
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [intervals[0].slice()];
  for (let i = 1; i < intervals.length; i++) {
    const cur = intervals[i], last = merged[merged.length - 1];
    if (cur[0] <= last[1] + 2) last[1] = Math.max(last[1], cur[1]);
    else merged.push(cur.slice());
  }
  return merged;
}

export class DuplicationTracker {
  constructor() {
    this.files = new Map();
    this.hashIndex = new Map();
    this.fileDupCount = new Map();
    this.totalNormLines = 0;
    this.totalDupLines = 0;
  }

  updateFile(filePath, dupInfo) {
    const dirty = new Set();
    const prev = this.files.get(filePath);
    if (prev) {
      this.totalNormLines -= prev.normCount;
      this.totalDupLines -= this.fileDupCount.get(filePath) || 0;
      this.fileDupCount.delete(filePath);
      this.files.delete(filePath);
      for (const h of prev.uniqueHashes) {
        const set = this.hashIndex.get(h);
        if (!set) continue;
        const wasTracked = set.size <= DUP_MAX_IDIOM_FILES + 1;
        set.delete(filePath);
        if (set.size === 0) this.hashIndex.delete(h);
        else if (wasTracked || set.size <= DUP_MAX_IDIOM_FILES) for (const o of set) dirty.add(o);
      }
    }
    if (dupInfo && dupInfo.normCount > 0) {
      const uniqueHashes = new Set(dupInfo.hashes.filter(Boolean));
      this.files.set(filePath, { ...dupInfo, uniqueHashes });
      this.totalNormLines += dupInfo.normCount;
      dirty.add(filePath);
      for (const h of uniqueHashes) {
        let set = this.hashIndex.get(h);
        if (!set) { set = new Set(); this.hashIndex.set(h, set); }
        set.add(filePath);
        if (set.size >= 2 && set.size <= DUP_MAX_IDIOM_FILES + 1) for (const o of set) dirty.add(o);
      }
    }
    for (const p of dirty) this._recalcFile(p);
  }

  _recalcFile(filePath) {
    const info = this.files.get(filePath);
    if (!info) return;
    const oldDup = this.fileDupCount.get(filePath) || 0;
    let newDup = 0, covered = null;
    for (let i = 0; i < info.hashes.length; i++) {
      const h = info.hashes[i];
      const set = h && this.hashIndex.get(h);
      if (set && set.size >= 2 && set.size <= DUP_MAX_IDIOM_FILES) {
        if (!covered) covered = new Uint8Array(info.normCount);
        for (let j = i; j < i + DUP_WINDOW; j++) if (!covered[j]) { covered[j] = 1; newDup++; }
      }
    }
    if (newDup !== oldDup) {
      this.totalDupLines += newDup - oldDup;
      this.fileDupCount.set(filePath, newDup);
    }
  }

  getSummary() {
    const dupRate = this.totalNormLines > 0 ? Number(((this.totalDupLines / this.totalNormLines) * 100).toFixed(2)) : 0;
    return { dupLines: this.totalDupLines, normLines: this.totalNormLines, dupRate };
  }

  getTopPairs({ top = 15, filterFn = null } = {}) {
    const pairHashes = new Map();
    for (const [h, fileSet] of this.hashIndex.entries()) {
      if (fileSet.size < 2 || fileSet.size > DUP_MAX_IDIOM_FILES) continue;
      const arr = [...fileSet].sort();
      for (let i = 0; i < arr.length; i++) {
        for (let j = i + 1; j < arr.length; j++) {
          const a = arr[i], b = arr[j];
          if (filterFn && !filterFn(a) && !filterFn(b)) continue;
          const key = `${a}\0${b}`;
          let hs = pairHashes.get(key);
          if (!hs) { hs = new Set(); pairHashes.set(key, hs); }
          hs.add(h);
        }
      }
    }
    const cover = (info, shared) => {
      const cov = new Uint8Array(info.normCount), spans = [];
      let count = 0;
      for (let i = 0; i < info.hashes.length; i++) {
        if (!info.hashes[i] || !shared.has(info.hashes[i])) continue;
        spans.push([info.starts[i], info.ends[i]]);
        for (let j = i; j < i + DUP_WINDOW; j++) if (!cov[j]) { cov[j] = 1; count++; }
      }
      const merged = mergeLineIntervals(spans);
      const best = merged.reduce((b, c) => (c[1] - c[0] > b[1] - b[0] ? c : b), merged[0]);
      return { count, merged, best };
    };
    const pairs = [];
    for (const [key, shared] of pairHashes.entries()) {
      const [fileA, fileB] = key.split("\0");
      const infoA = this.files.get(fileA), infoB = this.files.get(fileB);
      if (!infoA || !infoB) continue;
      const a = cover(infoA, shared), b = cover(infoB, shared);
      const dupLines = Math.min(a.count, b.count);
      if (dupLines < DUP_WINDOW) continue;
      const minNorm = Math.max(1, Math.min(infoA.normCount, infoB.normCount));
      pairs.push({
        fileA, fileB,
        kind: fileA.endsWith(".go") && fileB.endsWith(".go") ? "Go" : "Web",
        dupLines,
        windows: shared.size,
        blocks: Math.min(a.merged.length, b.merged.length),
        similarity: Math.min(100, Math.round((dupLines / minNorm) * 100)),
        sampleLineA: a.best[0], sampleEndA: a.best[1],
        sampleLineB: b.best[0], sampleEndB: b.best[1],
      });
    }
    return pairs.sort((a, b) => b.dupLines - a.dupLines || b.similarity - a.similarity || a.fileA.localeCompare(b.fileA)).slice(0, top);
  }
}

const TS_SOURCE = /\.(?:tsx?|[mc]ts)$/;

export function classifyFile(filePath) {
  if (filePath.endsWith("_test.go")) return { cat: "go_test", isCode: true };
  if (filePath.endsWith(".go")) return { cat: "go_biz", isCode: true };
  if (filePath.startsWith("web/")) {
    if (/(\.test\.|\.spec\.|\/tests\/)/.test(filePath) && (TS_SOURCE.test(filePath) || /\.jsx?$/.test(filePath))) {
      return { cat: "web_test", isCode: true };
    }
    if (filePath.startsWith("web/src/") && (TS_SOURCE.test(filePath) || filePath.endsWith(".css"))) {
      return { cat: "web_biz", isCode: true };
    }
  }
  return { cat: "other", isCode: false };
}

export const isBizNonCss = (p) => { const { cat } = classifyFile(p); return cat === "go_biz" || (cat === "web_biz" && !p.endsWith(".css")); };
export const isComplexityTracked = (p) => BOOT_DOCS.has(p) || isBizNonCss(p);
export const isDebtTracked = (p) => /^(?:internal|cmd|web\/src)\//.test(p);

export function topModule(filePath) {
  const parts = filePath.split("/");
  return parts.length >= 2 && (parts[0] === "internal" || parts[0] === "cmd" || parts[0] === "web")
    ? `${parts[0]}/${parts[1]}`
    : parts[0];
}

export function countLines(text) {
  if (!text) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return text.charCodeAt(text.length - 1) === 10 ? n - 1 : n;
}

export const isTestFile = (p) => { const { cat } = classifyFile(p); return cat === "go_test" || cat === "web_test"; };
export const countCodeDebtMarkers = (text) => (text ? (text.match(CODE_DEBT_RE)?.length || 0) : 0);
export const countTestSkips = (text) => (text ? (text.match(TEST_SKIP_RE)?.length || 0) : 0);
export const countDebtMarkers = (text, filePath = null) =>
  !text ? 0 : countCodeDebtMarkers(text) + (filePath === null || isTestFile(filePath) ? countTestSkips(text) : 0);

function pushUniqueFuncs(target, filePath, items) {
  const seen = new Map();
  for (const fn of items) {
    const n = (seen.get(fn.displayName) ?? 0) + 1;
    seen.set(fn.displayName, n);
    target.push({ key: `${filePath}::${fn.displayName}${n > 1 ? "#" + n : ""}`, ...fn });
  }
}

export function analyzeSourceBuffer(filePath, buf, go) {
  if (!buf) return null;
  const base = {
    bytes: buf.length, loc: 0, longFuncs: 0, goLongFuncs: 0, webLongFuncs: 0,
    edges: [], webImports: [], states: 0, refs: 0, effects: 0,
    codeDebtCount: 0, testSkipCount: 0, debtCount: 0,
    goFuncDetails: [], webFuncDetails: [], goPerfIssues: [], httpRoutes: [], sqliteTables: [], dup: null,
  };
  if (BOOT_DOCS.has(filePath)) return base;

  const text = buf.toString("utf8");
  const lines = text.split("\n");
  base.loc = text.endsWith("\n") ? lines.length - 1 : lines.length;
  if (isServerBizGo(filePath)) base.httpRoutes = extractHttpRoutes(text);
  if (isInternalBizGo(filePath)) base.sqliteTables = extractSqliteTableNames(text, { includeVirtual: true });
  if (isDebtTracked(filePath)) {
    base.codeDebtCount = countCodeDebtMarkers(text);
    base.testSkipCount = isTestFile(filePath) ? countTestSkips(text) : 0;
    base.debtCount = base.codeDebtCount + base.testSkipCount;
  }

  if (filePath.endsWith(".go") && !filePath.endsWith("_test.go")) {
    pushUniqueFuncs(base.goFuncDetails, filePath, (go.Functions ?? []).map((fn) => ({
      name: fn.Name, displayName: fn.DisplayName, line: fn.Line, endLine: fn.EndLine,
      loc: fn.EndLine - fn.Line + 1, branches: fn.Branches,
    })));
    base.goLongFuncs = base.goFuncDetails.length;
    for (const issue of go.PerfIssues ?? []) base.goPerfIssues.push({ path: filePath, ...issue });
    if (filePath.startsWith("internal/")) {
      const src = topModule(filePath);
      for (const dst of new Set(go.Imports)) if (dst !== src) base.edges.push(`${src}->${dst}`);
    }
  } else if (TS_SOURCE.test(filePath)) {
    const tsInfo = analyzeTsSource(filePath, text, { minFuncLines: LONG_FUNC_MIN_LOC });
    base.states = tsInfo.states;
    base.refs = tsInfo.refs || 0;
    base.effects = tsInfo.effects;
    base.webImports = tsInfo.imports.filter((s) => s.startsWith(".") || s.startsWith("@/"));
    pushUniqueFuncs(base.webFuncDetails, filePath, tsInfo.functions);
    base.webLongFuncs = base.webFuncDetails.length;
  }

  base.longFuncs = base.goLongFuncs + base.webLongFuncs;
  base.dup = extractDupShingles(lines);
  return base;
}

export function computeComplexityIndex({ wFileLoc, longFuncs, coupling, bootKB }) {
  const r = (v, b) => Math.max(0.2, v / b);
  return Number(Math.pow(
    r(wFileLoc, COMPLEXITY_BASE.wFileLoc) *
    r(Math.max(1, longFuncs), COMPLEXITY_BASE.longFuncs) *
    r(Math.max(1, coupling), COMPLEXITY_BASE.coupling) *
    r(Math.max(1, bootKB), COMPLEXITY_BASE.bootKB),
    0.25,
  ).toFixed(2));
}
