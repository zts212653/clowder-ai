import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";

const ADR_RULE_DOCS = new Set(["AGENTS.md", "docs/ADR.md"]);
const NON_SOURCE_EXT_RE = /\.(?:md|mdx|txt|json|jsonc|jsonl|lock|yaml|yml|toml|ini|cfg|env|svg|png|jpe?g|gif|webp|ico|icns|bmp|woff2?|ttf|eot|otf|wasm|map|pdf|zip|tar|gz|tgz|dmg|exe|bin|db|sqlite|sqlite3|patch|diff)$/i;
const TEST_PATH_RE = /(?:_test\.[^/]+$|(?:^|\/)(?:tests?|androidTest|iosTest|ohosTest|__tests__|testdata|fixtures)\/|\.(?:test|spec)\.[^/]+$)/i;
const GENERATED_PATH_RE = /(?:^|\/)(?:dist|webdist|node_modules|oh_modules|vendor|build|out|\.git|\.gradle|\.hvigor|DerivedData)\//;
const NATIVE_SOURCE_EXT_RE = /\.(?:kt|java|ets|m|mm|c|cc|cpp|h|hpp|swift)$/i;
const HTTP_ROUTE_RE = /"(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/[^"\r\n]*)"/g;

const isInternalBizGo = (p) => p.startsWith("internal/") && p.endsWith(".go") && !p.endsWith("_test.go");
const isServerBizGo = (p) => p.startsWith("internal/server/") && p.endsWith(".go") && !p.endsWith("_test.go");
const isAdrOrRulesDoc = (filePath) => ADR_RULE_DOCS.has(filePath);
const isTestSource = (p) => !!p && !GENERATED_PATH_RE.test(p) && !NON_SOURCE_EXT_RE.test(p) && TEST_PATH_RE.test(p);

export function isNonTestSource(filePath) {
  if (!filePath || GENERATED_PATH_RE.test(filePath) || TEST_PATH_RE.test(filePath) || NON_SOURCE_EXT_RE.test(filePath)) return false;
  return /^(?:internal|cmd|web\/src|scripts|android\/app\/src\/main\/(?:java|kotlin|res\/xml)|harmonyos\/entry\/src\/main\/(?:ets|cpp))\//.test(filePath)
    || /^harmonyos\/entry\/src\/main\/resources\/rawfile\/(?!web\/)/.test(filePath)
    || filePath === "android/app/src/main/AndroidManifest.xml"
    || filePath === "harmonyos/entry/src/main/module.json5"
    || (!filePath.includes("/") && filePath.endsWith(".go"));
}

const isProdNativeSource = (p) =>
  !!p && NATIVE_SOURCE_EXT_RE.test(p) && !GENERATED_PATH_RE.test(p) && !TEST_PATH_RE.test(p);

function topModule(filePath) {
  const parts = filePath.split("/");
  return parts.length >= 2 && (parts[0] === "internal" || parts[0] === "cmd" || parts[0] === "web")
    ? `${parts[0]}/${parts[1]}`
    : parts[0];
}

function subsystemOf(filePath) {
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

function countLines(text) {
  if (!text) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return text.charCodeAt(text.length - 1) === 10 ? n - 1 : n;
}

function tryExecGit(cwd, args) {
  try {
    return execFileSync("git", args, {
      cwd, encoding: "utf8", windowsHide: true, maxBuffer: 128 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

function batchReadGitBlobs(cwd, specs) {
  const result = new Map();
  if (!specs || specs.length === 0) return result;
  const unique = [...new Set(specs)];
  const proc = spawnSync("git", ["cat-file", "--batch", "-Z"], {
    cwd, input: unique.join("\0") + "\0", windowsHide: true, maxBuffer: 512 * 1024 * 1024,
  });
  if (proc.error || proc.status !== 0) return result;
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
    if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) { result.set(spec, null); continue; }
    result.set(spec, buf.subarray(offset, offset + size));
    offset += size + 1;
  }
  return result;
}

function readFileIfFile(abs) {
  try {
    const stat = fs.statSync(abs);
    return stat.isFile() ? fs.readFileSync(abs, "utf8") : null;
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

function extractHttpRoutes(text) {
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

function extractGoStringLiterals(src) {
  const literals = [];
  for (let i = 0, n = src.length; i < n;) {
    const ch = src[i], next = src[i + 1];
    if (ch === "/" && next === "/") { i += 2; while (i < n && src[i] !== "\n") i++; }
    else if (ch === "/" && next === "*") { i += 2; while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++; i += 2; }
    else if (ch === "`") { const start = ++i; while (i < n && src[i] !== "`") i++; literals.push(src.slice(start, i++)); }
    else if (ch === '"') {
      let out = "";
      i++;
      while (i < n && src[i] !== '"') {
        if (src[i] === "\\" && i + 1 < n) { out += src[i + 1]; i += 2; }
        else out += src[i++];
      }
      literals.push(out);
      i++;
    } else i++;
  }
  return literals;
}

function stripSqlComments(sql) {
  let out = "";
  for (let i = 0, n = sql.length; i < n;) {
    const ch = sql[i], next = sql[i + 1];
    if (ch === "'") {
      out += sql[i++];
      while (i < n) {
        out += sql[i];
        if (sql[i++] === "'") { if (sql[i] === "'") { out += sql[i++]; continue; } break; }
      }
    } else if (ch === "-" && next === "-") { i += 2; while (i < n && sql[i] !== "\n") i++; }
    else if (ch === "/" && next === "*") { i += 2; while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i++; i += 2; out += " "; }
    else out += sql[i++];
  }
  return out;
}

function extractSqliteTableNames(goSrc) {
  const tables = new Set();
  if (!goSrc) return [];
  const re = /(?:^|[\n;])[ \t]*CREATE\s+(?:(?:TEMP|TEMPORARY|VIRTUAL)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"\[]?[A-Za-z_][A-Za-z0-9_]*[`"\]]?)\s*(?:USING\s+[A-Za-z_][A-Za-z0-9_]*\s*)?(?:\(|;|$)/gi;
  for (const lit of extractGoStringLiterals(goSrc)) {
    const clean = stripSqlComments(lit);
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(clean)) !== null) {
      const s = m[1].trim();
      const wrapped = (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("`") && s.endsWith("`")) || (s.startsWith("[") && s.endsWith("]"));
      tables.add((wrapped ? s.slice(1, -1) : s).toLowerCase());
    }
  }
  return [...tables].sort();
}

function parseChurnLog(log) {
  return log.split("\0\x01").slice(1).map((commit) => {
    const [header, ...fields] = commit.split("\0");
    const sha = header.match(/^([a-f0-9]{40}) /)?.[1];
    const subject = sha ? header.slice(41) : header;
    const deletedPaths = new Set(), files = [];
    for (let i = 0; i < fields.length;) {
      const f = fields[i++];
      if (!f) continue;
      const trimmed = f.trimStart();
      if (trimmed.startsWith(":")) {
        const status = trimmed.split(" ").pop() || "", oldPath = fields[i++];
        if (status.startsWith("R") || status.startsWith("C")) i++;
        else if (status === "D" && oldPath) deletedPaths.add(oldPath);
        continue;
      }
      const num = f.match(/^\n?([\d-]+)\t([\d-]+)\t([\s\S]*)$/);
      if (!num) continue;
      const added = num[1] === "-" ? 0 : (parseInt(num[1], 10) || 0);
      const deleted = num[2] === "-" ? 0 : (parseInt(num[2], 10) || 0);
      const oldPath = num[3] || fields[i++], rawNew = num[3] || fields[i++];
      files.push([oldPath, deletedPaths.has(rawNew) ? null : rawNew, added, deleted]);
    }
    return sha ? { subject, files, sha } : { subject, files };
  });
}

export const SEMANTIC_REVIEW_THRESHOLDS = Object.freeze({
  netBizLoc: 800, newHttpRoutes: 2, newStoreTables: 1, adrDocsChanged: 1,
  testNetLoc: 250, testToBizRatio: 3, nearCapBizLoc: 600, nearCapWindow: 10, nearCapMinRecent: 2,
  sensitiveBoundaryNetLoc: 150, nativeFileMaxLoc: 800, nativeFileMaxKB: 32,
});

function readNativeFileLimits(rootDir, { maxLoc, maxKB, ratchetFile } = {}) {
  let loc = maxLoc;
  let kb = maxKB;
  if (loc == null || kb == null) {
    try {
      const target = ratchetFile ? path.resolve(rootDir, ratchetFile) : path.join(rootDir, ".catscoop.ratchet.json");
      const raw = fs.readFileSync(target, "utf8");
      const limits = JSON.parse(raw)?.limits;
      if (loc == null && Number.isFinite(limits?.newFileMaxLoc)) loc = limits.newFileMaxLoc;
      if (kb == null && Number.isFinite(limits?.newFileMaxKB)) kb = limits.newFileMaxKB;
    } catch { /* fallback to defaults */ }
  }
  return {
    maxLoc: loc ?? SEMANTIC_REVIEW_THRESHOLDS.nativeFileMaxLoc,
    maxKB: kb ?? SEMANTIC_REVIEW_THRESHOLDS.nativeFileMaxKB,
  };
}

export function scanOversizedNativeFiles(rootDir, { commit = null, maxLoc, maxKB, ratchetFile, workspaceFiles = null } = {}) {
  const limits = readNativeFileLimits(rootDir, { maxLoc, maxKB, ratchetFile });
  const maxBytes = limits.maxKB * 1024;
  const violations = [];
  collectItems(rootDir, {
    commit,
    filter: isProdNativeSource,
    workspaceFiles,
    extract: (rel, txt) => {
      const bytes = Buffer.byteLength(txt, "utf8");
      const loc = countLines(txt);
      if (loc > limits.maxLoc || bytes > maxBytes) {
        violations.push({
          file: rel, loc, maxLoc: limits.maxLoc, bytes,
          kb: Number((bytes / 1024).toFixed(1)), maxKB: limits.maxKB,
        });
      }
    },
  });
  return violations.sort((a, b) => a.file.localeCompare(b.file));
}

export function formatOversizedNativeFindings(violations) {
  if (!violations || violations.length === 0) return "";
  const items = violations.map((v) => `${v.file} (${v.loc}/${v.maxLoc} LOC, ${v.kb.toFixed(1)}/${v.maxKB} KB)`);
  return `原生生产源码文件超过单文件红线：${items.join("; ")}`;
}
export const SENSITIVE_BOUNDARY_SUBSYSTEMS = new Set([
  "internal/relay", "internal/friends", "internal/accounts", "internal/handoff", "internal/plugins",
  "android", "harmonyos", "cmd/clowder-desktop",
]);

const topByNet = (map, key, limit = 3) =>
  [...map.entries()]
    .filter(([, net]) => net > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([k, net]) => ({ [key]: k, net }));

function scanRecentNearCapCommits(rootDir, targetCommit, { window = SEMANTIC_REVIEW_THRESHOLDS.nearCapWindow, minBizLoc = SEMANTIC_REVIEW_THRESHOLDS.nearCapBizLoc, maxBizLoc = SEMANTIC_REVIEW_THRESHOLDS.netBizLoc } = {}) {
  const raw = tryExecGit(rootDir, ["log", "--first-parent", `-${window}`, "--numstat", "-M", "-z", "--format=%x00%x01%h", targetCommit]);
  if (raw === null) return null;
  const out = [];
  for (const commit of parseChurnLog(raw)) {
    let netBizLoc = 0;
    const subs = new Map();
    for (const [oldPath, newPath, added, deleted] of commit.files) {
      const rel = (newPath ?? oldPath ?? "").replace(/\\/g, "/");
      if (!rel || !isNonTestSource(rel) || typeof added !== "number") continue;
      const net = added - deleted;
      netBizLoc += net;
      const sub = subsystemOf(rel);
      subs.set(sub, (subs.get(sub) || 0) + net);
    }
    if (netBizLoc < minBizLoc || netBizLoc > maxBizLoc) continue;
    out.push({ hash: commit.subject, netBizLoc, topSubsystem: topByNet(subs, "name", 1)[0]?.name || "" });
  }
  return out;
}

export function collectServerRoutes(rootDir, { commit = null, workspaceFiles = null } = {}) {
  const extract = (_rel, txt, out) => { for (const r of extractHttpRoutes(txt)) out.add(r); };
  return [...collectItems(rootDir, { commit, subdir: "internal/server", filter: isServerBizGo, workspaceFiles, extract })].sort();
}

export function resolveReviewBase(rootDir, { baseRef = "", headRef, env = process.env } = {}) {
  if (baseRef === false || baseRef === "none") return null;
  const head = tryExecGit(rootDir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${headRef ?? "HEAD"}^{commit}`])?.trim();
  if (!head) return null;
  const ghBase = (env?.GITHUB_BASE_REF || "").trim();
  const candidates = typeof baseRef === "string" && baseRef.trim()
    ? [baseRef.trim()]
    : [...(ghBase ? [`origin/${ghBase}`, ghBase] : []), "main", "origin/main", "master", "origin/master"];
  for (const cand of new Set(candidates.filter(Boolean))) {
    const resolved = tryExecGit(rootDir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${cand}^{commit}`])?.trim();
    const mb = resolved && tryExecGit(rootDir, ["merge-base", resolved, head])?.trim();
    if (mb) return { ref: cand, commit: mb, targetCommit: resolved, ...(headRef != null && { headCommit: head }) };
  }
  return null;
}

function collectItems(rootDir, { commit, subdir = null, filter, workspaceFiles, extract }) {
  const out = new Set();
  const pathArgs = subdir ? ["--", subdir] : [];
  if (commit) {
    const listed = tryExecGit(rootDir, ["ls-tree", "-r", "-z", "--name-only", commit, ...pathArgs]);
    if (!listed) return out;
    const rels = listed.split("\0").filter((p) => p && filter(p));
    const specs = rels.map((p) => `${commit}:${p}`);
    const blobs = batchReadGitBlobs(rootDir, specs);
    for (let i = 0; i < rels.length; i++) {
      const buf = blobs.get(specs[i]);
      if (buf) extract(rels[i], buf.toString("utf8"), out);
    }
    return out;
  }
  const rels = workspaceFiles
    ? workspaceFiles.map((p) => p.replace(/\\/g, "/")).filter(filter)
    : (tryExecGit(rootDir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", ...pathArgs]) || "")
        .split("\0")
        .filter((p) => p && filter(p));
  for (const rel of rels) {
    try {
      const txt = readFileIfFile(path.join(rootDir, rel));
      if (txt !== null) extract(rel, txt, out);
    } catch { /* ignore unreadable/vanished files */ }
  }
  return out;
}

export function scanSemanticReviewDelta(
  rootDir,
  { baseRef = "", headRef, env = process.env, workspaceFiles = null, parseStoreTables = extractSqliteTableNames } = {},
) {
  const base = resolveReviewBase(rootDir, { baseRef, headRef, env });
  if (!base) return null;

  const diff = (...flags) => tryExecGit(rootDir, ["diff", ...flags, "-z", base.commit, ...(base.headCommit ? [base.headCommit] : []), "--"]);
  const numstatRaw = diff("--no-renames", "--numstat");
  if (numstatRaw === null) return null;

  const changedFiles = new Set(), subsystems = new Map(), testFiles = new Map();
  let addedBizLoc = 0, deletedBizLoc = 0, testAdd = 0, testNetLoc = 0;

  const tally = (rel, added, deleted) => {
    const net = added - deleted;
    if (isNonTestSource(rel)) {
      addedBizLoc += added;
      deletedBizLoc += deleted;
      const sub = subsystemOf(rel);
      subsystems.set(sub, (subsystems.get(sub) || 0) + net);
    } else if (isTestSource(rel)) {
      testAdd += added;
      testNetLoc += net;
      testFiles.set(rel, (testFiles.get(rel) || 0) + net);
    }
  };

  for (const entry of numstatRaw.split("\0")) {
    if (!entry) continue;
    const [addStr, delStr, ...parts] = entry.split("\t");
    const rel = parts.join("\t").replace(/\\/g, "/");
    if (!rel) continue;
    changedFiles.add(rel);
    if (addStr !== "-" && delStr !== "-") tally(rel, parseInt(addStr, 10) || 0, parseInt(delStr, 10) || 0);
  }

  const moves = testAdd > testNetLoc && diff("-M100%", "--diff-filter=R", "--name-status")?.split("\0");
  for (let i = 0; moves && i + 2 < moves.length; i += 3) {
    if (isTestSource(moves[i + 1]) && testFiles.has(moves[i + 2])) {
      testAdd -= testFiles.get(moves[i + 2]);
      testFiles.delete(moves[i + 2]);
    }
  }

  const untrackedRaw = !base.headCommit && tryExecGit(rootDir, ["ls-files", "-z", "--others", "--exclude-standard"]);
  if (untrackedRaw) {
    for (const rawRel of untrackedRaw.split("\0")) {
      const rel = rawRel.replace(/\\/g, "/");
      if (!rel || changedFiles.has(rel)) continue;
      changedFiles.add(rel);
      if (!isNonTestSource(rel) && !isTestSource(rel)) continue;
      try {
        const abs = path.join(rootDir, rel);
        const stat = fs.lstatSync(abs);
        if (stat.isSymbolicLink()) { tally(rel, 1, 0); continue; }
        if (!stat.isFile()) continue;
        const buf = fs.readFileSync(abs);
        if (buf.includes(0)) continue;
        const loc = countLines(buf.toString("utf8"));
        if (loc > 0) tally(rel, loc, 0);
      } catch { /* ignore vanished untracked files */ }
    }
  }

  const adrDocs = [...changedFiles].filter(isAdrOrRulesDoc).sort();
  let addedRoutes = [];
  if ([...changedFiles].some(isServerBizGo)) {
    const baseRoutes = new Set(collectServerRoutes(rootDir, { commit: base.commit }));
    addedRoutes = collectServerRoutes(rootDir, { commit: base.headCommit, workspaceFiles }).filter((r) => !baseRoutes.has(r));
  }

  let addedTables = [];
  if ([...changedFiles].some(isInternalBizGo) && typeof parseStoreTables === "function") {
    const extract = (rel, txt, out) => { for (const t of parseStoreTables(txt)) out.add(`${topModule(rel)}::${t}`); };
    const baseTables = collectItems(rootDir, { commit: base.commit, subdir: "internal", filter: isInternalBizGo, extract });
    const curTables = collectItems(rootDir, { commit: base.headCommit, subdir: "internal", filter: isInternalBizGo, workspaceFiles, extract });
    const baseBare = new Set([...baseTables].map((k) => k.split("::")[1]));
    const addedEntries = [...curTables].filter((k) => !baseTables.has(k));
    const bareCounts = new Map();
    for (const k of addedEntries) { const b = k.split("::")[1]; bareCounts.set(b, (bareCounts.get(b) || 0) + 1); }
    addedTables = addedEntries
      .map((k) => { const [pkg, bare] = k.split("::"); return baseBare.has(bare) || bareCounts.get(bare) > 1 ? `${pkg}/${bare}` : bare; })
      .sort();
  }

  const netBizLoc = addedBizLoc - deletedBizLoc, topSubsystems = topByNet(subsystems, "name");
  const sensitiveSubsystems = topByNet(new Map([...subsystems].filter(([k]) => SENSITIVE_BOUNDARY_SUBSYSTEMS.has(k))), "name");
  let recentNearCap = [];
  if (netBizLoc >= SEMANTIC_REVIEW_THRESHOLDS.nearCapBizLoc && netBizLoc <= SEMANTIC_REVIEW_THRESHOLDS.netBizLoc) {
    recentNearCap = scanRecentNearCapCommits(rootDir, base.targetCommit || base.commit);
    if (recentNearCap === null) return null;
  }
  const oversizedNativeFiles = scanOversizedNativeFiles(rootDir, { commit: base.headCommit, workspaceFiles });
  return {
    baseRef: base.ref, baseCommit: base.commit, ...(base.headCommit && { headCommit: base.headCommit }),
    changedFileCount: changedFiles.size, addedBizLoc, deletedBizLoc, netBizLoc, testAdd, testNetLoc,
    addedRoutes, addedTables, adrDocs, topSubsystems, sensitiveSubsystems, topTestFiles: topByNet(testFiles, "file"),
    recentNearCap, oversizedNativeFiles,
  };
}

export function evaluateSemanticReviewWarning(delta, thresholds = SEMANTIC_REVIEW_THRESHOLDS) {
  if (!delta) return null;
  const t = { ...SEMANTIC_REVIEW_THRESHOLDS, ...thresholds }, reasons = [], hardBlocks = [];
  if (delta.netBizLoc >= t.netBizLoc) reasons.push(`非测试源码净增 +${delta.netBizLoc.toLocaleString("en-US")} 行（≥${t.netBizLoc}）`);
  if (delta.addedRoutes.length >= t.newHttpRoutes) {
    const suffix = delta.addedRoutes.length > 4 ? ` 等 ${delta.addedRoutes.length} 条` : "";
    reasons.push(`新增 HTTP 路由 ${delta.addedRoutes.length} 条（≥${t.newHttpRoutes}：${delta.addedRoutes.slice(0, 4).join(", ")}${suffix}）`);
  }
  if (delta.addedTables.length >= t.newStoreTables) reasons.push(`新增 SQLite 表 ${delta.addedTables.length} 张（${delta.addedTables.join(", ")}）`);
  if (delta.adrDocs.length >= t.adrDocsChanged) reasons.push(`改动红线/ADR 文档（${delta.adrDocs.join(", ")}）`);
  const sensitiveHits = (delta.sensitiveSubsystems || []).filter((s) => s.net >= t.sensitiveBoundaryNetLoc);
  if (sensitiveHits.length) {
    reasons.push(`触碰认证/隔离/热交接/原生壳边界（${sensitiveHits.map((s) => `${s.name} +${s.net}`).join(", ")}，≥${t.sensitiveBoundaryNetLoc}；建议异猫做安全与生命周期背靠背审校）`);
  }
  const bizFloor = t.testToBizRatio * Math.max(1, delta.netBizLoc || 0);
  if ((delta.testNetLoc || 0) >= t.testNetLoc && (delta.testAdd || 0) > bizFloor) {
    const top = (delta.topTestFiles || []).map((f) => `${f.file} +${f.net}`).join(", ");
    if ((delta.testNetLoc || 0) > bizFloor) hardBlocks.push("test-bloat");
    reasons.push(`测试代码膨胀（净增 +${delta.testNetLoc} / 新增 +${delta.testAdd}，> 业务净增 ${t.testToBizRatio}×${top ? `；Top：${top}` : ""}；请优先复用表驱动/共享夹具，检查是否复制粘贴了脚手架）`);
  }
  const recentNearCap = (delta.recentNearCap || []).filter((c) => c.netBizLoc >= t.nearCapBizLoc && c.netBizLoc <= t.netBizLoc);
  const topSub = delta.topSubsystems?.[0]?.name || "";
  const sameSubNearCap = topSub ? recentNearCap.filter((c) => c.topSubsystem === topSub) : [];
  if (delta.netBizLoc >= t.nearCapBizLoc && delta.netBizLoc <= t.netBizLoc && (recentNearCap.length >= t.nearCapMinRecent || sameSubNearCap.length >= 1)) {
    hardBlocks.push("near-cap-split");
    const peers = (sameSubNearCap.length ? sameSubNearCap : recentNearCap).slice(0, 3).map((c) => `${c.hash}(+${c.netBizLoc})`).join(", ");
    const kind = sameSubNearCap.length ? `同子系统 ${topSub} 连续贴线` : `近 ${t.nearCapWindow} 笔已有 ${recentNearCap.length} 笔贴线`;
    reasons.push(`疑似短期连续贴线拆分（本次 +${delta.netBizLoc}，${kind}：${peers}；请合并复审或取得 rfc-approved 标签）`);
  }
  const oversizedNative = delta.oversizedNativeFiles || [];
  if (oversizedNative.length) {
    reasons.push(formatOversizedNativeFindings(oversizedNative));
  }
  if (!reasons.length) return null;

  const subNote = delta.topSubsystems.length ? `；主要增长：${delta.topSubsystems.map((s) => `${s.name} +${s.net}`).join(", ")}` : "";
  return {
    rule: "semantic-review-warn", target: `${delta.baseRef}...${delta.headCommit ?? "WORKTREE"}`, actual: delta.netBizLoc, limit: t.netBizLoc, reasons,
    details: {
      baseRef: delta.baseRef, baseCommit: delta.baseCommit, netBizLoc: delta.netBizLoc, addedBizLoc: delta.addedBizLoc, deletedBizLoc: delta.deletedBizLoc,
      testAdd: delta.testAdd || 0, testNetLoc: delta.testNetLoc || 0, addedRoutes: delta.addedRoutes, addedTables: delta.addedTables, adrDocs: delta.adrDocs,
      topSubsystems: delta.topSubsystems, sensitiveSubsystems: sensitiveHits, topTestFiles: delta.topTestFiles || [], recentNearCap,
      oversizedNativeFiles: oversizedNative, hardBlocks,
    },
    message: `相对 ${delta.baseRef} 触达语义审校阈值（${reasons.join("；")}${subNote}），建议做独立语义审校（核查补丁链、常驻复杂度与 ADR/安全边界）`,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const ref = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] ?? "" : undefined);
  const delta = scanSemanticReviewDelta(process.cwd(), { baseRef: ref("--base"), headRef: ref("--head") });
  const warning = evaluateSemanticReviewWarning(delta);
  const result = delta
    ? { status: warning ? "warning" : "clean", warning }
    : { status: "unavailable", warning: null, reason: "未能比较（缺少可用 Git 比较基线）" };
  const message = warning?.message ?? result.reason ?? "status: clean（已比较无预警）";
  const json = args.includes("--json");
  console.log(json ? JSON.stringify(result) : message);
  if (args.includes("--github-summary") || process.env.GITHUB_ACTIONS === "true") {
    if (result.status !== "clean") {
      const escaped = message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
      (json ? console.error : console.log)(`::warning title=语义审校提醒::${escaped}`);
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### 语义审校提醒\n\n${message}\n\n`); }
      catch (err) { console.error(err.message); }
    }
  }
}
