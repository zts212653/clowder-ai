import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import {
  batchReadGitBlobs,
  countLines,
  extractHttpRoutes,
  extractSqliteTableNames,
  isAdrOrRulesDoc,
  isInternalBizGo,
  isNonTestSource,
  isServerBizGo,
  isTestSource,
  readFileIfFile,
  subsystemOf,
  topModule,
  tryExecGit,
} from "./analyzer.mjs";
import { parseChurnLog } from "./churn.mjs";

export const SEMANTIC_REVIEW_THRESHOLDS = Object.freeze({
  netBizLoc: 800,
  newHttpRoutes: 2,
  newStoreTables: 1,
  adrDocsChanged: 1,
  testNetLoc: 250,
  testToBizRatio: 3,
  nearCapBizLoc: 600,
  nearCapWindow: 10,
  nearCapMinRecent: 2,
});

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

  const candidates = [];
  if (typeof baseRef === "string" && baseRef.trim()) {
    candidates.push(baseRef.trim());
  } else {
    const ghBase = (env?.GITHUB_BASE_REF || "").trim();
    if (ghBase) candidates.push(`origin/${ghBase}`, ghBase);
    candidates.push("main", "origin/main", "master", "origin/master");
  }

  for (const cand of new Set(candidates.filter(Boolean))) {
    const resolved = tryExecGit(rootDir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${cand}^{commit}`])?.trim();
    const mb = resolved && tryExecGit(rootDir, ["merge-base", resolved, head])?.trim();
    if (mb) return { ref: cand, commit: mb, targetCommit: resolved, ...(headRef != null && { headCommit: head }) };
  }
  return null;
}

function collectItems(rootDir, { commit, subdir, filter, workspaceFiles, extract }) {
  const out = new Set();
  if (commit) {
    const listed = tryExecGit(rootDir, ["ls-tree", "-r", "-z", "--name-only", commit, "--", subdir]);
    if (!listed) return out;
    const rels = listed.split("\0").filter((p) => p && filter(p));
    const specs = rels.map((p) => `${commit}:${p}`);
    const blobs = batchReadGitBlobs(rootDir, specs, { strict: false });
    for (let i = 0; i < rels.length; i++) {
      const buf = blobs.get(specs[i]);
      if (buf) extract(rels[i], buf.toString("utf8"), out);
    }
    return out;
  }
  const rels = workspaceFiles
    ? workspaceFiles.map((p) => p.replace(/\\/g, "/")).filter(filter)
    : (tryExecGit(rootDir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", subdir]) || "")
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
    const extract = (rel, txt, out) => {
      const pkg = topModule(rel);
      for (const t of parseStoreTables(txt)) out.add(`${pkg}::${t}`);
    };
    const baseTables = collectItems(rootDir, { commit: base.commit, subdir: "internal", filter: isInternalBizGo, extract });
    const curTables = collectItems(rootDir, { commit: base.headCommit, subdir: "internal", filter: isInternalBizGo, workspaceFiles, extract });
    const baseBare = new Set([...baseTables].map((k) => k.split("::")[1]));
    const addedEntries = [...curTables].filter((k) => !baseTables.has(k));
    const bareCounts = new Map();
    for (const k of addedEntries) {
      const bare = k.split("::")[1];
      bareCounts.set(bare, (bareCounts.get(bare) || 0) + 1);
    }
    addedTables = addedEntries
      .map((k) => {
        const [pkg, bare] = k.split("::");
        return baseBare.has(bare) || (bareCounts.get(bare) || 0) > 1 ? `${pkg}/${bare}` : bare;
      })
      .sort();
  }

  const netBizLoc = addedBizLoc - deletedBizLoc;
  const topSubsystems = topByNet(subsystems, "name");
  let recentNearCap = [];
  if (netBizLoc >= SEMANTIC_REVIEW_THRESHOLDS.nearCapBizLoc && netBizLoc <= SEMANTIC_REVIEW_THRESHOLDS.netBizLoc) {
    recentNearCap = scanRecentNearCapCommits(rootDir, base.targetCommit || base.commit);
    if (recentNearCap === null) return null;
  }

  return {
    baseRef: base.ref,
    baseCommit: base.commit,
    ...(base.headCommit && { headCommit: base.headCommit }),
    changedFileCount: changedFiles.size,
    addedBizLoc,
    deletedBizLoc,
    netBizLoc,
    testAdd,
    testNetLoc,
    addedRoutes,
    addedTables,
    adrDocs,
    topSubsystems,
    topTestFiles: topByNet(testFiles, "file"),
    recentNearCap,
  };
}

export function evaluateSemanticReviewWarning(delta, thresholds = SEMANTIC_REVIEW_THRESHOLDS) {
  if (!delta) return null;
  const reasons = [], hardBlocks = [];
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
  const bizFloor = ratio * Math.max(1, delta.netBizLoc || 0);
  if ((delta.testNetLoc || 0) >= minTestNet && (delta.testAdd || 0) > bizFloor) {
    const top = (delta.topTestFiles || []).map((f) => `${f.file} +${f.net}`).join(", ");
    if ((delta.testNetLoc || 0) > bizFloor) hardBlocks.push("test-bloat");
    reasons.push(
      `测试代码膨胀（净增 +${delta.testNetLoc} / 新增 +${delta.testAdd}，> 业务净增 ${ratio}×${top ? `；Top：${top}` : ""}；请优先复用表驱动/共享夹具，检查是否复制粘贴了脚手架）`,
    );
  }
  const nearCapMin = thresholds.nearCapBizLoc ?? SEMANTIC_REVIEW_THRESHOLDS.nearCapBizLoc;
  const nearCapMax = thresholds.netBizLoc ?? SEMANTIC_REVIEW_THRESHOLDS.netBizLoc;
  const nearCapMinRecent = thresholds.nearCapMinRecent ?? SEMANTIC_REVIEW_THRESHOLDS.nearCapMinRecent;
  const recentNearCap = (delta.recentNearCap || []).filter((c) => c.netBizLoc >= nearCapMin && c.netBizLoc <= nearCapMax);
  const topSub = delta.topSubsystems?.[0]?.name || "";
  const sameSubNearCap = topSub ? recentNearCap.filter((c) => c.topSubsystem === topSub) : [];
  if (delta.netBizLoc >= nearCapMin && delta.netBizLoc <= nearCapMax && (recentNearCap.length >= nearCapMinRecent || sameSubNearCap.length >= 1)) {
    hardBlocks.push("near-cap-split");
    const peers = (sameSubNearCap.length ? sameSubNearCap : recentNearCap).slice(0, 3).map((c) => `${c.hash}(+${c.netBizLoc})`).join(", ");
    const kind = sameSubNearCap.length ? `同子系统 ${topSub} 连续贴线` : `近 ${thresholds.nearCapWindow ?? SEMANTIC_REVIEW_THRESHOLDS.nearCapWindow} 笔已有 ${recentNearCap.length} 笔贴线`;
    reasons.push(`疑似短期连续贴线拆分（本次 +${delta.netBizLoc}，${kind}：${peers}；请合并复审或取得 rfc-approved 标签）`);
  }
  if (!reasons.length) return null;

  const subNote = delta.topSubsystems.length > 0
    ? `；主要增长：${delta.topSubsystems.map((s) => `${s.name} +${s.net}`).join(", ")}`
    : "";
  return {
    rule: "semantic-review-warn",
    target: `${delta.baseRef}...${delta.headCommit ?? "WORKTREE"}`,
    actual: delta.netBizLoc,
    limit: thresholds.netBizLoc,
    reasons,
    details: {
      baseRef: delta.baseRef, baseCommit: delta.baseCommit,
      netBizLoc: delta.netBizLoc, addedBizLoc: delta.addedBizLoc, deletedBizLoc: delta.deletedBizLoc,
      testAdd: delta.testAdd || 0, testNetLoc: delta.testNetLoc || 0,
      addedRoutes: delta.addedRoutes, addedTables: delta.addedTables, adrDocs: delta.adrDocs,
      topSubsystems: delta.topSubsystems, topTestFiles: delta.topTestFiles || [],
      recentNearCap, hardBlocks,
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
