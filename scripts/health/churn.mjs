/**
 * Shared pure helpers for rolling churn/rework & conserved-window metrics.
 * No IO, no git, no new tables: collect.mjs, review_warn.mjs, and rsi_probe.mjs
 * replay the same commit stream through the same parser so definitions stay aligned.
 */

export const MIN_REWORK_TOUCH_LINES = 10;
export const MIN_REWRITE_DEL_LINES = 20;

export const isFixCommitSubject = (subject) =>
  /^(fix|hotfix|bugfix)(\(|:|\s)/i.test(subject) || subject.includes("修复");

export const isBulkSyncCommitSubject = (subject) =>
  /^chore\((?:release|sync)\):/i.test(String(subject || "").trim());

export const churnLogArgs = [
  "log", "--first-parent", "-100", "--raw", "--numstat", "-M", "-z", "--format=%x00%x01%H %s",
];

/**
 * Parse `git log --first-parent --raw --numstat -M -z --format=%x00%x01%H %s`
 * (or `--numstat -M -z` without `--raw`). Each tuple is [oldPath, newPathOrNull, added, deleted].
 */
export function parseChurnLog(log) {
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

export function recentBusinessChurn(logOrCommits, classifyFile) {
  const commits = Array.isArray(logOrCommits) ? logOrCommits : parseChurnLog(logOrCommits).reverse();
  const summary = summarizeRecentChurn(commits);
  for (const [file, entry] of summary) {
    if ((!entry.fixCount && !entry.reworkCount) || !classifyFile(file).cat.endsWith("_biz")) summary.delete(file);
  }
  return summary;
}

// Replay oldest first. Filters tiny assembly-wiring touches (<10 lines) and counts
// title-free short-term rewrites (deleted >= 20 lines within reworkWindowSize commits).
export function summarizeRecentChurn(commits, { windowSize = 100, reworkWindowSize = 20 } = {}) {
  const files = new Map(), lastTouch = new Map();
  for (const [index, commit] of commits.slice(-windowSize).entries()) {
    const fix = isFixCommitSubject(commit.subject), touched = new Map();
    for (const [oldPath, newPath, added, deleted] of commit.files) {
      if (newPath === null) { files.delete(oldPath); lastTouch.delete(oldPath); continue; }
      if (oldPath && oldPath !== newPath && files.has(oldPath)) {
        files.set(newPath, files.get(oldPath)); lastTouch.set(newPath, lastTouch.get(oldPath));
        files.delete(oldPath); lastTouch.delete(oldPath);
      }
      const prev = touched.get(newPath), hasStats = typeof added === "number" && typeof deleted === "number";
      touched.set(newPath, hasStats
        ? { added: (prev?.added || 0) + added, deleted: (prev?.deleted || 0) + deleted, hasStats: true }
        : (prev || { added: 0, deleted: 0, hasStats: false }));
    }
    for (const [file, stats] of touched) {
      const entry = files.get(file) || { fixCount: 0, totalCount: 0, reworkCount: 0 };
      entry.totalCount++;
      if (!stats.hasStats || (stats.added + stats.deleted) >= MIN_REWORK_TOUCH_LINES) {
        const prevIdx = lastTouch.get(file);
        const withinRework = prevIdx !== undefined && index - prevIdx <= reworkWindowSize;
        if (fix) {
          entry.fixCount++;
          if (commit.sha) entry.lastFixSha = commit.sha;
          else delete entry.lastFixSha;
          if (withinRework) entry.reworkCount++;
        } else if (withinRework && stats.hasStats && stats.deleted >= MIN_REWRITE_DEL_LINES) {
          entry.reworkCount++;
        }
        lastTouch.set(file, index);
      }
      files.set(file, entry);
    }
  }
  return files;
}

// Replay oldest first with the same mass20 & 15-commit short-term churnRate definitions as collect.mjs.
export function summarizeConservedWindow(commits, isBizFile, { windowSize = 20, churnLookback = 15 } = {}) {
  const lastTouch = new Map(), win = [];
  for (const [index, commit] of commits.entries()) {
    let bizAdd = 0, bizDel = 0, shortDel = 0;
    const touched = new Set();
    for (const [oldPath, newPath, added, deleted] of commit.files) {
      const target = newPath ?? oldPath;
      if (oldPath && newPath && oldPath !== newPath && lastTouch.has(oldPath)) {
        lastTouch.set(newPath, lastTouch.get(oldPath)); lastTouch.delete(oldPath);
      }
      if (!target || !isBizFile(target) || typeof added !== "number" || typeof deleted !== "number") continue;
      bizAdd += added; bizDel += deleted;
      const prev = lastTouch.get(target);
      if (prev !== undefined && index - prev <= churnLookback && deleted > 0) shortDel += deleted;
      if (newPath === null) lastTouch.delete(oldPath); else touched.add(newPath);
    }
    for (const f of touched) lastTouch.set(f, index);
    win.push({ bizAdd, bizNet: bizAdd - bizDel, shortDel });
    if (win.length > windowSize) win.shift();
  }
  const winBizAdd = win.reduce((s, x) => s + x.bizAdd, 0);
  const winShortDel = win.reduce((s, x) => s + x.shortDel, 0);
  return {
    commitCount: win.length, mass20: win.reduce((s, x) => s + x.bizNet, 0), winBizAdd, winShortDel,
    churnRate: winBizAdd > 0 ? Number(Math.min(100, (winShortDel / winBizAdd) * 100).toFixed(1)) : 0,
  };
}
