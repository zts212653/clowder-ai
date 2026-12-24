import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import {
  countLines,
  extractHttpRoutes,
  extractSqliteTableNames,
  isAdrOrRulesDoc,
  isInternalBizGo,
  isNonTestSource,
  isTestSource,
  subsystemOf,
  topModule,
} from "./analyzer.mjs";

/**
 * Fixed conserved-quantity thresholds for advisory semantic review warnings.
 * Intentionally never persisted into ratchet.json or overridden by ratchet limits.
 */
export const SEMANTIC_REVIEW_THRESHOLDS = Object.freeze({
  netBizLoc: 800,
  newHttpRoutes: 2,
  newStoreTables: 1,
  adrDocsChanged: 1,
  testNetLoc: 250,
  testToBizRatio: 3,
});

function tryGit(rootDir, args, opts = {}) {
  try {
    return execFileSync("git", args, {
      cwd: rootDir,
      encoding: "encoding" in opts ? opts.encoding : "utf8",
      input: opts.input,
      maxBuffer: 64 * 1024 * 1024,
      stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

function isServerBizGo(rel) {
  return rel.startsWith("internal/server/") && rel.endsWith(".go") && !rel.endsWith("_test.go");
}

/**
 * Resolve the comparison base commit via git merge-base against the requested commit or HEAD.
 * Returns { ref, commit } or null when not in a git repo or no base ref is available.
 */
export function resolveReviewBase(rootDir, { baseRef = "", headRef, env = process.env } = {}) {
  if (baseRef === false || baseRef === "none") return null;
  const head = tryGit(rootDir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${headRef ?? "HEAD"}^{commit}`]);
  if (!head || !head.trim()) return null;

  const candidates = [];
  if (typeof baseRef === "string" && baseRef.trim()) {
    candidates.push(baseRef.trim());
  } else {
    const ghBase = (env?.GITHUB_BASE_REF || "").trim();
    if (ghBase) {
      candidates.push(`origin/${ghBase}`, ghBase);
    }
    candidates.push("main", "origin/main", "master", "origin/master");
  }

  const seen = new Set();
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    const resolved = tryGit(rootDir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${cand}^{commit}`]);
    if (!resolved || !resolved.trim()) continue;
    const mb = tryGit(rootDir, ["merge-base", resolved.trim(), head.trim()]);
    if (mb && mb.trim()) {
      return { ref: cand, commit: mb.trim(), ...(headRef != null && { headCommit: head.trim() }) };
    }
  }
  return null;
}

/**
 * Batch-read git blob contents at <commit>:<path> in a single git cat-file invocation.
 */
function readGitBlobsAtCommit(rootDir, commit, relPaths) {
  const out = new Map();
  if (!relPaths || relPaths.length === 0) return out;
  const input = relPaths.map((p) => `${commit}:${p}`).join("\n") + "\n";
  const buf = tryGit(rootDir, ["cat-file", "--batch"], { encoding: null, input });
  if (!buf || buf.length === 0) return out;

  let pos = 0;
  let idx = 0;
  while (pos < buf.length && idx < relPaths.length) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) break;
    const header = buf.subarray(pos, nl).toString("utf8").trim();
    pos = nl + 1;
    const rel = relPaths[idx++];
    if (header.endsWith(" missing")) continue;
    const parts = header.split(" ");
    const size = parseInt(parts[parts.length - 1], 10);
    if (!Number.isFinite(size) || size < 0 || pos + size > buf.length) break;
    out.set(rel, buf.subarray(pos, pos + size).toString("utf8"));
    pos += size + 1; // skip trailing LF
  }
  return out;
}

function collectHttpRoutesAtBase(rootDir, baseCommit) {
  const listed = tryGit(rootDir, ["ls-tree", "-r", "-z", "--name-only", baseCommit, "--", "internal/server"]);
  if (!listed) return new Set();
  const rels = listed.split("\0").filter((p) => p && isServerBizGo(p));
  const blobs = readGitBlobsAtCommit(rootDir, baseCommit, rels);
  const routes = new Set();
  for (const txt of blobs.values()) {
    for (const r of extractHttpRoutes(txt)) routes.add(r);
  }
  return routes;
}

function collectSqliteTablesAtBase(rootDir, baseCommit, parseStoreTables) {
  const listed = tryGit(rootDir, ["ls-tree", "-r", "-z", "--name-only", baseCommit, "--", "internal"]);
  if (!listed) return new Set();
  const rels = listed.split("\0").filter((p) => p && isInternalBizGo(p));
  const blobs = readGitBlobsAtCommit(rootDir, baseCommit, rels);
  const tables = new Set();
  for (const [rel, txt] of blobs.entries()) {
    const pkg = topModule(rel);
    for (const t of parseStoreTables(txt)) tables.add(`${pkg}::${t}`);
  }
  return tables;
}

function collectSqliteTablesInWorkspace(rootDir, workspaceFiles, parseStoreTables) {
  const rels = workspaceFiles
    ? workspaceFiles.filter((p) => isInternalBizGo(p.replace(/\\/g, "/")))
    : (tryGit(rootDir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "internal"]) || "")
        .split("\0")
        .filter((p) => p && isInternalBizGo(p));
  const tables = new Set();
  for (const rel of rels) {
    const abs = path.join(rootDir, rel);
    try {
      if (!fs.statSync(abs).isFile()) continue;
      const txt = fs.readFileSync(abs, "utf8");
      const pkg = topModule(rel.replace(/\\/g, "/"));
      for (const t of parseStoreTables(txt)) tables.add(`${pkg}::${t}`);
    } catch {
      // Ignore deleted or unreadable files.
    }
  }
  return tables;
}

function collectHttpRoutesInWorkspace(rootDir, workspaceFiles) {
  const rels = workspaceFiles
    ? workspaceFiles.filter((p) => isServerBizGo(p.replace(/\\/g, "/")))
    : (tryGit(rootDir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "internal/server"]) || "")
        .split("\0")
        .filter((p) => p && isServerBizGo(p));
  const routes = new Set();
  for (const rel of rels) {
    const abs = path.join(rootDir, rel);
    try {
      if (!fs.statSync(abs).isFile()) continue;
      const txt = fs.readFileSync(abs, "utf8");
      for (const r of extractHttpRoutes(txt)) routes.add(r);
    } catch {
      // Ignore deleted or unreadable files.
    }
  }
  return routes;
}

/**
 * Scan conserved-quantity delta between resolved git merge-base and a specified commit or current workspace
 * (including committed branch changes, staged, unstaged, and untracked files).
 */
export function scanSemanticReviewDelta(
  rootDir,
  { baseRef = "", headRef, env = process.env, workspaceFiles = null, parseStoreTables = extractSqliteTableNames } = {},
) {
  const base = resolveReviewBase(rootDir, { baseRef, headRef, env });
  if (!base) return null;

  const diff = (...flags) => tryGit(rootDir, ["diff", ...flags, "-z", base.commit, ...(base.headCommit ? [base.headCommit] : []), "--"]);
  const numstatRaw = diff("--no-renames", "--numstat");
  if (numstatRaw === null) return null;

  const changedFiles = new Set();
  const subsystems = new Map();
  const testFiles = new Map();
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
    if (addStr === "-" || delStr === "-") continue;
    tally(rel, parseInt(addStr, 10) || 0, parseInt(delStr, 10) || 0);
  }

  // Keep cross-category moves in the totals, but exclude unchanged test-to-test moves from additions.
  const moves = testAdd > testNetLoc && diff("-M100%", "--diff-filter=R", "--name-status")?.split("\0");
  for (let i = 0; moves && i + 2 < moves.length; i += 3) {
    const from = moves[i + 1], to = moves[i + 2];
    if (isTestSource(from) && testFiles.has(to)) {
      testAdd -= testFiles.get(to);
      testFiles.delete(to);
    }
  }
  const untrackedRaw = !base.headCommit && tryGit(rootDir, ["ls-files", "-z", "--others", "--exclude-standard"]);
  if (untrackedRaw) {
    for (const rawRel of untrackedRaw.split("\0")) {
      if (!rawRel) continue;
      const rel = rawRel.replace(/\\/g, "/");
      if (changedFiles.has(rel)) continue;
      changedFiles.add(rel);
      if (!isNonTestSource(rel) && !isTestSource(rel)) continue;
      const abs = path.join(rootDir, rel);
      try {
        const stat = fs.lstatSync(abs);
        if (stat.isSymbolicLink()) { tally(rel, 1, 0); continue; }
        if (!stat.isFile()) continue;
        const buf = fs.readFileSync(abs);
        if (buf.includes(0)) continue; // skip binary files
        const loc = countLines(buf.toString("utf8"));
        if (loc > 0) tally(rel, loc, 0);
      } catch {
        // Ignore vanished untracked files.
      }
    }
  }

  const adrDocs = [...changedFiles].filter((p) => isAdrOrRulesDoc(p)).sort();

  let addedRoutes = [];
  const serverTouched = [...changedFiles].some((p) => isServerBizGo(p));
  if (serverTouched) {
    const baseRoutes = collectHttpRoutesAtBase(rootDir, base.commit);
    const curRoutes = base.headCommit
      ? collectHttpRoutesAtBase(rootDir, base.headCommit)
      : collectHttpRoutesInWorkspace(rootDir, workspaceFiles);
    addedRoutes = [...curRoutes].filter((r) => !baseRoutes.has(r)).sort();
  }

  let addedTables = [];
  const internalGoTouched = [...changedFiles].some((p) => isInternalBizGo(p));
  if (internalGoTouched && typeof parseStoreTables === "function") {
    const baseTables = collectSqliteTablesAtBase(rootDir, base.commit, parseStoreTables);
    const curTables = base.headCommit
      ? collectSqliteTablesAtBase(rootDir, base.headCommit, parseStoreTables)
      : collectSqliteTablesInWorkspace(rootDir, workspaceFiles, parseStoreTables);
    const baseBareNames = new Set([...baseTables].map((k) => k.split("::")[1]));
    const addedEntries = [...curTables].filter((k) => !baseTables.has(k));
    const addedBareCounts = new Map();
    for (const k of addedEntries) {
      const bare = k.split("::")[1];
      addedBareCounts.set(bare, (addedBareCounts.get(bare) || 0) + 1);
    }
    addedTables = addedEntries
      .map((k) => {
        const [pkg, bare] = k.split("::");
        return baseBareNames.has(bare) || (addedBareCounts.get(bare) || 0) > 1 ? `${pkg}/${bare}` : bare;
      })
      .sort();
  }

  const topByNet = (map, key) =>
    [...map.entries()]
      .filter(([, net]) => net > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map(([k, net]) => ({ [key]: k, net }));

  return {
    baseRef: base.ref,
    baseCommit: base.commit,
    ...(base.headCommit && { headCommit: base.headCommit }),
    changedFileCount: changedFiles.size,
    addedBizLoc,
    deletedBizLoc,
    netBizLoc: addedBizLoc - deletedBizLoc,
    testAdd,
    testNetLoc,
    addedRoutes,
    addedTables,
    adrDocs,
    topSubsystems: topByNet(subsystems, "name"),
    topTestFiles: topByNet(testFiles, "file"),
  };
}

/**
 * Evaluate a conserved-quantity delta against fixed semantic review thresholds.
 * Always advisory (non-blocking) and decoupled from how any external system reacts.
 */
export function evaluateSemanticReviewWarning(delta, thresholds = SEMANTIC_REVIEW_THRESHOLDS) {
  if (!delta) return null;
  const reasons = [];

  if (delta.netBizLoc >= thresholds.netBizLoc) {
    reasons.push(`非测试源码净增 +${delta.netBizLoc.toLocaleString("en-US")} 行（≥${thresholds.netBizLoc}）`);
  }
  if (delta.addedRoutes.length >= thresholds.newHttpRoutes) {
    const preview = delta.addedRoutes.slice(0, 4).join(", ");
    const suffix = delta.addedRoutes.length > 4 ? ` 等 ${delta.addedRoutes.length} 条` : "";
    reasons.push(`新增 HTTP 路由 ${delta.addedRoutes.length} 条（≥${thresholds.newHttpRoutes}：${preview}${suffix}）`);
  }
  if (delta.addedTables.length >= thresholds.newStoreTables) {
    reasons.push(`新增 SQLite 表 ${delta.addedTables.length} 张（${delta.addedTables.join(", ")}）`);
  }
  if (delta.adrDocs.length >= thresholds.adrDocsChanged) {
    reasons.push(`改动红线/ADR 文档（${delta.adrDocs.join(", ")}）`);
  }
  const minTestNet = thresholds.testNetLoc ?? SEMANTIC_REVIEW_THRESHOLDS.testNetLoc;
  const ratio = thresholds.testToBizRatio ?? SEMANTIC_REVIEW_THRESHOLDS.testToBizRatio;
  if ((delta.testNetLoc || 0) >= minTestNet && (delta.testAdd || 0) > ratio * Math.max(1, delta.netBizLoc || 0)) {
    const top = (delta.topTestFiles || []).map((f) => `${f.file} +${f.net}`).join(", ");
    reasons.push(
      `测试代码膨胀（净增 +${delta.testNetLoc} / 新增 +${delta.testAdd}，> 业务净增 ${ratio}×${top ? `；Top：${top}` : ""}；请优先复用表驱动/共享夹具，检查是否复制粘贴了脚手架）`,
    );
  }

  if (reasons.length === 0) return null;

  const subNote =
    delta.topSubsystems.length > 0
      ? `；主要增长：${delta.topSubsystems.map((s) => `${s.name} +${s.net}`).join(", ")}`
      : "";

  return {
    rule: "semantic-review-warn",
    target: `${delta.baseRef}...${delta.headCommit ?? "WORKTREE"}`,
    actual: delta.netBizLoc,
    limit: thresholds.netBizLoc,
    reasons,
    details: {
      baseRef: delta.baseRef,
      baseCommit: delta.baseCommit,
      netBizLoc: delta.netBizLoc,
      addedBizLoc: delta.addedBizLoc,
      deletedBizLoc: delta.deletedBizLoc,
      testAdd: delta.testAdd || 0,
      testNetLoc: delta.testNetLoc || 0,
      addedRoutes: delta.addedRoutes,
      addedTables: delta.addedTables,
      adrDocs: delta.adrDocs,
      topSubsystems: delta.topSubsystems,
      topTestFiles: delta.topTestFiles || [],
    },
    message: `相对 ${delta.baseRef} 触达语义审校阈值（${reasons.join("；")}${subNote}），建议做独立语义审校（核查补丁链、常驻复杂度与 ADR/安全边界）`,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const ref = (flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] ?? "" : undefined;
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
      try {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### 语义审校提醒\n\n${message}\n\n`);
      } catch (err) {
        console.error(err.message);
      }
    }
  }
}
